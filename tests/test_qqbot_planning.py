"""Planning reminders: real SQLite receipts, tool loop, authority and invalidation."""
import asyncio
import copy
import json
import tempfile
import unittest
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import Mock, patch

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_model import QQModel
from gateway.qqbot_planning import due_events, instant, schedule_hash
from gateway.qqbot_planning_state import PlanningPreferences
from gateway.qqbot_stickers import StickerCatalog
from tests.test_qqbot import Clock, Transport, event


def occurrence(now):
    return dict(id=1, task_id=10, round_key='cycle:2026-10-21', content='阅读', task_content='阅读',
        status='pending', task_is_active=True, superseded_at=None, actual_start=None,
        est_start=datetime.fromtimestamp(now).astimezone().isoformat(),
        est_end=datetime.fromtimestamp(now + 1800).astimezone().isoformat(),
        note='先读第三章，再整理笔记', sort_order=0, is_parked=False,
        user_est_start_at=None, user_est_end_at=None, window_start_at=None, window_end_at=None,
        updated_at='2026-10-21T11:00:00+08:00', estimated_minutes=30)


class EventTests(unittest.TestCase):
    def setUp(self):
        self.now = Clock()()
        self.row = occurrence(self.now)
        self.preference = dict(start=True, end=True, version=1, updated=self.now - 3600)

    def test_automatic_estimate_has_no_advance_and_is_not_a_deadline(self):
        self.assertEqual(due_events(self.row,self.preference,self.now-300), [])
        events = due_events(self.row,self.preference,self.now)
        self.assertEqual(len(events),1)
        self.assertFalse(events[0]['hard'])
        self.assertEqual(due_events(self.row,self.preference,self.now+61), [])

    def test_manual_start_does_not_promote_derived_end(self):
        self.row['user_est_start_at'] = self.row['est_start']
        self.assertTrue(due_events(self.row,self.preference,self.now-300)[0]['hard'])
        self.assertEqual(due_events(self.row,self.preference,self.now+1500), [])
        self.assertFalse(due_events(self.row,self.preference,self.now+1800)[0]['hard'])

    def test_window_start_is_not_must_start_but_deadline_is_strong(self):
        self.row.update(window_start_at=self.row['est_start'], window_end_at=self.row['est_end'])
        self.assertEqual(due_events(self.row,self.preference,self.now-300), [])
        self.assertTrue(due_events(self.row,self.preference,self.now+1500)[0]['hard'])
        self.row['status'] = 'timeout'
        self.assertEqual(len(due_events(self.row,self.preference,self.now+1800)),1)

    def test_closed_superseded_and_started_events_are_filtered(self):
        for changes in ({'status':'completed'},{'superseded_at':'x'},{'task_is_active':False},{'actual_start':'x'}):
            self.assertEqual(due_events({**self.row,**changes},self.preference,self.now), [])

    def test_no_backfill_from_opt_in_and_per_endpoint_provenance_must_match(self):
        self.preference['updated'] = self.now + 1
        self.assertEqual(due_events(self.row,self.preference,self.now+2), [])
        self.preference['updated'] = 0
        self.row['user_est_start_at'] = self.row['est_end']
        self.assertEqual(due_events(self.row,self.preference,self.now-300), [])

    def test_end_and_later_deadline_each_keep_their_own_reminders(self):
        end, deadline = self.now+1800, self.now+7200
        self.row['window_end_at'] = datetime.fromtimestamp(deadline).astimezone().isoformat()
        for manual in (False, True):
            self.row['user_est_end_at'] = self.row['est_end'] if manual else None
            for target, advances, hard in ((end, (300,0) if manual else (0,), manual),
                                           (deadline, (300,0), True)):
                for advance in advances:
                    with self.subTest(manual=manual,target=target,advance=advance):
                        events = due_events(self.row,self.preference,target-advance)
                        self.assertEqual([(e['at'],e['advance'],e['hard']) for e in events],
                                         [(target,advance,hard)])
                        self.assertEqual(events[0]['deadline'],target == deadline)

    def test_coincident_end_and_deadline_merge_at_the_higher_priority(self):
        self.row['window_end_at'] = self.row['est_end']
        for manual in (False, True):
            self.row['user_est_end_at'] = self.row['est_end'] if manual else None
            for advance in (300,0):
                with self.subTest(manual=manual,advance=advance):
                    events = due_events(self.row,self.preference,self.now+1800-advance)
                    self.assertEqual(len(events),1)
                    self.assertTrue(events[0]['hard'])
                    self.assertTrue(events[0]['deadline'])

    def test_deadline_respects_end_opt_in_and_hollow_stage(self):
        self.row['window_end_at'] = datetime.fromtimestamp(self.now+7200).astimezone().isoformat()
        self.row['phase'] = 'start'
        self.assertFalse(due_events(self.row,self.preference,self.now+7200))
        self.assertEqual(len(due_events(self.row,self.preference,self.now+1800)),1)
        self.row['phase'] = 'end'
        self.assertEqual(len(due_events(self.row,self.preference,self.now+7200)),1)
        self.preference['end'] = False
        self.assertFalse(due_events(self.row,self.preference,self.now+7200))

    def test_schedule_witness_compares_instants_and_ignores_unrelated_edits(self):
        from datetime import timezone
        same = {**self.row, 'note':'新备注', 'updated_at':'later', 'sort_order':123}
        same['est_start'] = datetime.fromtimestamp(self.now,timezone.utc).isoformat()
        self.assertEqual(schedule_hash(same),schedule_hash(self.row))
        self.assertNotEqual(schedule_hash({**same,'estimated_minutes':45}),schedule_hash(self.row))


class PreferenceTests(unittest.TestCase):
    def test_persistence_compare_and_swap_and_scope_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory)/'preferences.db')
            first = PlanningPreferences(path,'owner-a')
            try:
                self.assertFalse(first.get(10)['start'])
                saved = first.save(10,dict(start=True,end=False,version=0),100)
                self.assertEqual(saved['version'],1)
                self.assertEqual(first.save(10,dict(start=True,end=False,version=1),200),saved)
                with self.assertRaises(ValueError): first.save(10,dict(start=False,end=True,version=0),201)
            finally: first.close()
            reopened = PlanningPreferences(path,'owner-a')
            try: self.assertEqual(reopened.get(10),saved)
            finally: reopened.close()
            with self.assertRaises(ValueError): PlanningPreferences(path,'owner-b')


class Model:
    def __init__(self): self.calls=[]
    async def generate(self,history,query,**kwargs):
        self.calls.append(query)
        return dict(send=True,text='阅读时间到了，进展怎么样？',sticker_ids=[])


class RuntimePlanningTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.clock, self.transport, self.model = Clock(), Transport(), Model()
        config = QQConfig(enabled=True,account_id='12345',owner_id='67890',assistant_id='role',
            store_path=str(Path(self.directory.name)/'qq.db'),planning_enabled=True)
        self.runtime = QQRuntime(config,model=self.model,transport=self.transport,now=self.clock)
        self.runtime.activate()
        self.addCleanup(self.runtime.store.close)
        self.row = occurrence(self.clock())
        self.board = dict(progress=[self.row], attention=[], done=[])
        for target, value in [('gateway.qqbot_planning.planning.today_board',lambda **kwargs: copy.deepcopy(self.board)),
                              ('gateway.qqbot_planning.planning.get_occurrence',lambda oid: copy.deepcopy(self.row))]:
            mocker = patch(target,side_effect=value)
            mocker.start(); self.addCleanup(mocker.stop)
        self.preferences = self.runtime.planning.preferences
        self.preferences.save(10,dict(start=True,end=True,version=0),self.clock()-3600)

    def advance(self, seconds):
        self.clock.advance(seconds)
        self.runtime.store.acquire(self.runtime.owner,self.clock())

    async def read_turn(self,query='',identity='turn',background=False):
        turn = self.runtime.planning.turn(query,identity,background=background)
        result = await turn.call('planning_read',{})
        self.assertIn('第三章',json.dumps(result,ensure_ascii=False))
        return turn

    async def test_notes_reach_model_real_receipt_and_separate_chat_pause_count(self):
        self.runtime.store.control('pause',self.clock())
        await self.runtime.planning.scan()
        self.assertIn('第三章',self.model.calls[0])
        await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)
        self.assertEqual(self.runtime.store.state()['count'],0)
        self.assertEqual(self.runtime.planning.get('counter')['count'],1)
        self.assertEqual(self.runtime.planning.get('reference')['occurrence_id'],1)
        self.assertEqual(self.runtime.store.history()[0]['role'],'assistant')
        self.advance(10)
        await self.runtime.planning.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)

    async def test_planning_pause_is_independent_and_prevents_queued_send(self):
        await self.runtime.planning.scan()
        self.runtime.config = replace(self.runtime.config,planning_paused=True)
        await self.runtime.send_once()
        self.assertEqual(self.transport.sent,[])
        self.assertFalse(self.runtime.store.state()['paused'])

    async def test_a_busy_chat_cannot_block_a_due_reminder(self):
        async with self.runtime.generate_lock:
            await self.runtime.planning.scan()
        await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)
        self.assertIn('阅读',self.transport.sent[0][0]['data']['text'])
        self.assertEqual(self.model.calls,[])

    async def test_simultaneous_deadlines_are_all_queued_without_a_per_scan_drop(self):
        self.board['progress']=[{**self.row,'id':i,'task_id':i+9,'content':f'阅读{i}'} for i in range(1,21)]
        for row in self.board['progress'][1:]:
            self.preferences.save(row['task_id'],dict(start=True,end=False,version=0),self.clock()-3600)
        await self.runtime.planning.scan()
        self.assertEqual(self.runtime.store.counts(),{'queued':20})
        self.assertEqual(len(self.model.calls),1)
        self.assertIn('阅读20',self.model.calls[0])

    async def test_crash_recovery_conservatively_reserves_followup_budget_once(self):
        context=dict(key='interrupted',occurrence_id=1,task_id=10,kind='followup',incoming=0,
            hard=False,preference_version=1,generation=self.runtime.planning.generation())
        self.runtime.store.queue('planning:interrupted','planning',[{'type':'text','data':{'text':'进度提醒'}}],
            '进度提醒',self.clock(),self.clock()+60,planning_context=context)
        self.runtime.store.claim_send(self.clock(),owner=self.runtime.owner)
        self.runtime.store.recover(self.clock(),'2026-10-21')
        self.runtime.store.recover(self.clock(),'2026-10-21')
        self.assertEqual(self.runtime.planning.get('followup_budget:1')['count'],1)
        self.assertEqual(self.runtime.planning.get('counter')['count'],1)
        self.assertEqual(self.runtime.store.counts(),{'unknown':1})
        self.assertEqual(self.runtime.store.history(),[])

    async def test_completed_or_rescheduled_before_send_cancels_old_reminder(self):
        for changes in ({'status':'completed'},{'est_start':self.row['est_end']}):
            with self.subTest(changes=changes):
                await self.runtime.planning.scan()
                self.row.update(changes)
                await self.runtime.send_once()
                self.assertEqual(self.transport.sent,[])

    async def test_preference_version_change_rejects_queued_reminder(self):
        await self.runtime.planning.scan()
        self.preferences.save(10,dict(start=False,end=True,version=1),self.clock())
        await self.runtime.send_once()
        self.assertFalse(self.transport.sent)

    async def test_unknown_send_counts_once_never_becomes_history_or_retries(self):
        self.transport.result = ('unknown',None,'disconnected')
        await self.runtime.planning.scan(); await self.runtime.send_once(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)
        self.assertEqual(self.runtime.store.history(),[])
        self.assertEqual(self.runtime.planning.get('counter')['count'],1)

    async def test_followup_limit_can_only_reset_on_real_owner_feedback(self):
        for index in range(2):
            turn = await self.read_turn(background=True,identity=str(index))
            due = self.clock()+120
            result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
                at=datetime.fromtimestamp(due).astimezone().isoformat(),reason='询问进度'))
            self.assertTrue(result['saved'])
            self.advance(120)
            await self.runtime.planning.scan(); await self.runtime.send_once()
        turn = await self.read_turn(background=True)
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='再次询问'))
        self.assertFalse(result['ok'])
        await self.runtime.ingest(event(5,'我刚读完一半'))
        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
        turn = await self.read_turn(query='我刚读完一半',identity='reply')
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='根据真实反馈稍后问'))
        self.assertTrue(result['saved'])

    async def test_followup_invalidates_when_arrangement_changes_before_scan_or_send(self):
        original = copy.deepcopy(self.row)
        for queued in (False,True):
            for change in ('est_start','est_end','window_start_at','window_end_at',
                           'estimated_minutes','round_key','is_parked'):
                with self.subTest(queued=queued,change=change):
                    self.row.clear(); self.row.update(original)
                    # Keep ordinary start/end events outside this followup check.
                    self.row['est_start'] = datetime.fromtimestamp(self.clock()+3600).astimezone().isoformat()
                    self.row['est_end'] = datetime.fromtimestamp(self.clock()+5400).astimezone().isoformat()
                    turn = await self.read_turn(background=True)
                    result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
                        at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='稍后跟进'))
                    self.assertTrue(result['saved'])
                    self.advance(120)
                    if queued:
                        await self.runtime.planning.scan()
                        self.assertEqual(self.runtime.store.counts().get('queued'),1)
                    self.row[change] = (45 if change == 'estimated_minutes' else True if change == 'is_parked'
                        else 'new-round' if change == 'round_key'
                        else datetime.fromtimestamp(self.clock()+7200).astimezone().isoformat())
                    await self.runtime.planning.scan()
                    await self.runtime.send_once()
                    self.assertFalse(self.transport.sent)
                    # A second scan also removes a booking already rejected at send.
                    self.advance(10)
                    await self.runtime.planning.scan()
                    self.assertEqual(self.runtime.planning.get('followups'),{})
        self.assertEqual(self.runtime.planning.get('counter'),None)

    async def test_unchanged_arrangement_and_edited_note_keep_followup_with_fresh_context(self):
        turn = await self.read_turn(background=True)
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='询问进度'))
        self.assertTrue(result['saved'])
        self.row.update(note='只读第四章',updated_at='2026-10-21T11:01:00+08:00')
        self.advance(120)
        await self.runtime.planning.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)
        self.assertIn('第四章',self.model.calls[-1])

    async def test_legacy_followup_without_schedule_witness_is_discarded(self):
        turn = await self.read_turn(background=True)
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='旧预约'))
        self.assertTrue(result['saved'])
        followups = self.runtime.planning.get('followups')
        del followups['1']['schedule_hash']
        self.runtime.planning.put('followups',followups)
        self.advance(120)
        await self.runtime.planning.scan(); await self.runtime.send_once()
        self.assertFalse(self.transport.sent)
        self.assertEqual(self.runtime.planning.get('followups'),{})

    async def test_background_cannot_book_using_a_schedule_that_changed_during_generation(self):
        event = due_events(self.row,self.preferences.get(10),self.clock())[0]
        turn = self.runtime.planning.turn('',event['key'],background=True,event=event)
        await turn.call('planning_read',{})
        self.row['est_end'] = datetime.fromtimestamp(self.clock()+5400).astimezone().isoformat()
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='根据旧安排跟进'))
        self.assertFalse(result['ok'])
        self.assertIsNone(self.runtime.planning.get('followups'))

    async def test_same_task_simultaneous_end_and_deadline_bind_followup_to_current_event(self):
        self.row['window_end_at'] = datetime.fromtimestamp(self.clock()+2100).astimezone().isoformat()
        self.row['user_est_end_at'] = self.row['est_end']
        self.advance(1800)
        events = due_events(self.row,self.preferences.get(10),self.clock())
        self.assertEqual(len(events),2)
        async def generate(history,query,planning_turn):
            await planning_turn.call('planning_read',{})
            result = await planning_turn.call('planning_next_reminder',dict(occurrence_id=1,
                at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='再问进度'))
            self.assertTrue(result['saved'])
            return dict(send=True,text='当前结束提醒',sticker_ids=[])
        self.model.generate = generate
        await self.runtime.planning.scan()
        followup = self.runtime.planning.get('followups')['1']
        self.assertEqual(followup['parent_key'],'planning:'+events[0]['key'])
        await self.runtime.send_once(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),2)
        self.assertIn('最晚完成期限',self.transport.sent[1][0]['data']['text'])

    async def test_proactive_change_only_proposes_confirmation_checks_snapshot(self):
        turn = await self.read_turn(background=True)
        result = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction='开始阅读'))
        self.assertTrue(result['requires_confirmation'])
        self.row['status'] = 'partial'
        confirmed = await self.read_turn(query='按这个来',identity='confirmation')
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command') as command:
            result = await confirmed.call('planning_confirm',{})
            self.assertFalse(result['ok']); command.assert_not_called()

    async def test_direct_command_deduplicates_and_ambiguous_name_is_rejected(self):
        turn = await self.read_turn(query='开始阅读',identity='message-1')
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command',return_value={'id':1,'status':'in_progress'}) as command:
            first = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction='开始阅读'))
            second = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction='开始阅读'))
            self.assertTrue(first['saved']); self.assertEqual(first,second); command.assert_called_once()
        self.board['progress'].append({**self.row,'id':2})
        turn = await self.read_turn(query='开始阅读',identity='message-2')
        result = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction='开始阅读'))
        self.assertFalse(result['ok'])

    async def test_unavailable_validation_is_not_marked_as_sent_or_unknown(self):
        await self.runtime.planning.scan()
        with patch('gateway.qqbot_planning.planning.get_occurrence',side_effect=RuntimeError('offline')):
            await self.runtime.send_once()
        self.assertEqual(self.runtime.store.counts(),{'queued':1})
        self.assertFalse(self.transport.sent)

    async def test_new_note_cancels_unsent_text_and_refreshes_without_replaying_sent_event(self):
        await self.runtime.planning.scan()
        self.row['note']='改为先读第四章'
        await self.runtime.send_once()
        self.assertFalse(self.transport.sent)
        self.advance(10)
        await self.runtime.planning.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)
        self.assertIn('第四章',self.model.calls[-1])

    async def test_model_cannot_book_a_third_followup_before_second_receipt(self):
        self.runtime.planning.put('followup_budget:1',{'incoming':0,'count':1})
        turn=self.runtime.planning.turn('', 'second', background=True,
            event={'kind':'followup','key':'second','task_id':10,'occurrence_id':1,'incoming':0,
                   'preference_version':1,'schedule_hash':schedule_hash(self.row)})
        await turn.call('planning_read',{})
        result=await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='第三次跟进'))
        self.assertFalse(result['ok'])

    async def test_rebatched_same_input_reuses_the_original_action_receipt(self):
        first=self.runtime.planning.turn('开始阅读','batch-1',inputs=[{'id':11,'content':'开始阅读'}])
        second=self.runtime.planning.turn('开始阅读\n补充','batch-1-2',inputs=[{'id':11,'content':'开始阅读'},{'id':12,'content':'补充'}])
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command',return_value={'id':1}) as command:
            for turn in (first,second):
                await turn.call('planning_read',{})
                result=await turn.call('planning_change',{'action':'start','occurrence_id':1,'instruction':'开始阅读'})
                self.assertTrue(result['saved'])
            command.assert_called_once()

    async def test_quoted_fragment_cannot_bypass_a_negative_owner_instruction(self):
        turn=await self.read_turn(query='不要开始阅读',identity='negative')
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command') as command:
            result=await turn.call('planning_change',{'action':'start','occurrence_id':1,'instruction':'开始阅读'})
            self.assertFalse(result['ok']); command.assert_not_called()

    async def test_an_explicit_different_id_cannot_fall_back_to_a_stale_reference(self):
        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
        turn=await self.read_turn(query='开始#12',identity='different-id')
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command') as command:
            result=await turn.call('planning_change',{'action':'start','occurrence_id':1,'instruction':'开始#12'})
            self.assertFalse(result['ok']); command.assert_not_called()

    async def test_explicit_other_name_blocks_every_change_and_followup(self):
        other = {**self.row,'id':2,'task_id':20,'content':'跑步','task_content':'跑步'}
        self.board['progress'].append(other)
        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
        for action,query,extra in (
            ('start','开始跑步',{}),('finish','完成跑步',{}),
            ('duration','把跑步耗时改成45分钟',{'minutes':45}),
            ('reschedule','把跑步推迟一小时',{'start_at':self.row['est_end']}),
        ):
            with self.subTest(action=action):
                turn = await self.read_turn(query=query,identity=action)
                with patch.object(turn,'_execute') as execute:
                    result = await turn.call('planning_change',dict(action=action,occurrence_id=1,
                        instruction=query,**extra))
                    self.assertFalse(result['ok']); execute.assert_not_called()
        turn = await self.read_turn(query='跑步只完成了一半',identity='followup-other')
        result = await turn.call('planning_next_reminder',dict(occurrence_id=1,
            at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),reason='根据反馈稍后提醒'))
        self.assertFalse(result['ok'])
        self.assertIsNone(self.runtime.planning.get('followups'))

    async def test_reference_still_supports_anaphora_and_correct_explicit_name(self):
        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
        for query,action in (('开始了','start'),('做完了','finish'),('开始阅读','start')):
            with self.subTest(query=query):
                turn = await self.read_turn(query=query,identity=query)
                with patch('gateway.qqbot_planning.planning_commands.occurrence_command',return_value={'id':1}) as command:
                    result = await turn.call('planning_change',dict(action=action,occurrence_id=1,instruction=query))
                    self.assertTrue(result['saved']); command.assert_called_once()

    async def test_conflicting_explicit_ids_or_name_do_not_authorize_a_target(self):
        self.board['progress'].append({**self.row,'id':2,'task_id':20,'content':'跑步','task_content':'跑步'})
        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
        for query in ('开始#1和#2','开始跑步#1'):
            with self.subTest(query=query):
                turn = await self.read_turn(query=query,identity=query)
                with patch.object(turn,'_execute') as execute:
                    result = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction=query))
                    self.assertFalse(result['ok']); execute.assert_not_called()

    async def test_single_explicit_id_can_still_disambiguate_duplicate_names(self):
        self.board['progress'].append({**self.row,'id':2,'task_id':20})
        turn = await self.read_turn(query='开始阅读#1',identity='explicit-unique-id')
        with patch('gateway.qqbot_planning.planning_commands.occurrence_command',return_value={'id':1}) as command:
            result = await turn.call('planning_change',dict(action='start',occurrence_id=1,instruction='开始阅读#1'))
            self.assertTrue(result['saved']); command.assert_called_once()

    async def test_numbered_future_target_uses_its_real_title_for_each_change(self):
        for task_id in (self.row['task_id'],20):
            future = {**self.row,'id':2,'task_id':task_id,'round_key':'cycle:tomorrow'}
            with patch('gateway.qqbot_planning.planning.get_occurrence',
                       side_effect=lambda oid: copy.deepcopy(future if oid == 2 else self.row)), \
                 patch('gateway.qqbot_planning.planning.list_occurrences',return_value=[self.row,future]):
                for action,query,extra in (
                    ('start','开始明天阅读#2',{}),
                    ('finish','完成明天阅读#2',{}),
                    ('duration','把明天阅读#2的耗时改成45分钟',{'minutes':45,'scope':'current'}),
                    ('reschedule','把明天阅读#2推迟一小时',{'start_at':self.row['est_end']}),
                    ('duration','把#2的耗时改成45分钟',{'minutes':45,'scope':'current'}),
                ):
                    with self.subTest(task_id=task_id,action=action,query=query):
                        self.runtime.planning.put('reference',{'occurrence_id':1,'at':self.clock()})
                        turn = await self.read_turn(query=query,identity=query)
                        await turn.call('planning_read',{'scope':'all'})
                        with patch.object(turn,'_execute',return_value={'ok':True,'saved':True}) as execute:
                            result = await turn.call('planning_change',dict(action=action,
                                occurrence_id=2,instruction=query,**extra))
                            self.assertTrue(result['saved'],result)
                            execute.assert_called_once()

    async def test_numbered_future_target_still_rejects_other_title_or_number(self):
        future = {**self.row,'id':2,'round_key':'cycle:tomorrow'}
        other = {**self.row,'id':3,'task_id':30,'content':'跑步','task_content':'跑步'}
        with patch('gateway.qqbot_planning.planning.get_occurrence',
                   side_effect=lambda oid: copy.deepcopy(future if oid == 2 else self.row)), \
             patch('gateway.qqbot_planning.planning.list_occurrences',return_value=[self.row,future,other]):
            for visible in (True,False):
                self.board['progress'] = [self.row,other] if visible else [self.row]
                for query in ('把明天跑步#2耗时改成45分钟','把明天阅读#1耗时改成45分钟',
                              '把阅读#1和#2耗时改成45分钟'):
                    with self.subTest(visible=visible,query=query):
                        self.runtime.planning.put('reference',{'occurrence_id':2,'at':self.clock()})
                        turn = await self.read_turn(query=query,identity=query)
                        await turn.call('planning_read',{'scope':'all'})
                        with patch.object(turn,'_execute') as execute:
                            result = await turn.call('planning_change',dict(action='duration',
                                occurrence_id=2,minutes=45,scope='current',instruction=query))
                            self.assertFalse(result['ok'],result)
                            execute.assert_not_called()

    async def test_future_followup_resolves_numbered_target_and_rejects_title_conflict(self):
        future = {**self.row,'id':2,'round_key':'cycle:tomorrow'}
        other = {**self.row,'id':3,'task_id':30,'content':'跑步','task_content':'跑步'}
        with patch('gateway.qqbot_planning.planning.get_occurrence',return_value=copy.deepcopy(future)), \
             patch('gateway.qqbot_planning.planning.list_occurrences',return_value=[self.row,future,other]):
            query = '明天阅读#2只完成一半，过两分钟再提醒'
            turn = await self.read_turn(query=query,identity='future-followup')
            await turn.call('planning_read',{'scope':'all'})
            args = dict(occurrence_id=2,at=datetime.fromtimestamp(self.clock()+120).astimezone().isoformat(),
                        reason='根据真实反馈跟进')
            result = await turn.call('planning_next_reminder',args)
            self.assertTrue(result['saved'],result)
            saved = self.runtime.planning.get('followups')
            self.assertEqual(set(saved),{'2'})
            turn = await self.read_turn(query='明天跑步#2只完成一半',identity='wrong-future-followup')
            await turn.call('planning_read',{'scope':'all'})
            result = await turn.call('planning_next_reminder',args)
            self.assertFalse(result['ok'],result)
            self.assertEqual(self.runtime.planning.get('followups'),saved)


class PreferenceApiTests(unittest.TestCase):
    def test_auth_scope_persistence_cas_and_no_chat_ledger_when_qq_is_off(self):
        from starlette.applications import Starlette
        from starlette.testclient import TestClient
        from gateway.qqbot_settings import QQSettings
        from gateway.qqbot_planning_api import planning_qq_routes
        from gateway.config import cfg
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            app=Starlette(routes=planning_qq_routes)
            app.state.qqbot_settings=QQSettings(app,None,env={'QQBOT_ACCOUNT_ID':'12345','QQBOT_OWNER_ID':'67890',
                'QQBOT_ASSISTANT_ID':'role','QQBOT_TOKEN':'x'*32,'QQBOT_STORE_PATH':str(root/'qq.db')},path=root/'settings.json')
            with patch.object(cfg,'GATEWAY_TOKEN','test-local'), patch('gateway.qqbot_planning_api.planning.get_task',return_value={'id':10,'is_active':True}), TestClient(app) as client:
                path='/admin/api/planning/tasks/10/qq-reminders'
                self.assertEqual(client.get(path).status_code,401)
                self.assertFalse((root/'qq.db.planning').exists())
                headers={'Authorization':'Bearer test-local'}
                initial=client.get(path,headers=headers).json()
                self.assertFalse(initial['start'])
                payload={'start':True,'end':False,'version':0}
                saved=client.put(path,headers=headers,json=payload)
                self.assertEqual(saved.status_code,200)
                self.assertEqual(client.get(path,headers=headers).json()['version'],1)
                self.assertEqual(client.put(path,headers=headers,json=payload).status_code,409)
                self.assertEqual(client.put(path,headers=headers,json={**payload,'version':1.0}).status_code,400)
                self.assertFalse((root/'qq.db').exists())


class ToolLoopTests(unittest.IsolatedAsyncioTestCase):
    async def test_model_receives_real_tool_results_and_notes_before_reply(self):
        class Turn:
            background=False
            instructions='先读取待办，再答复'
            tools=[{'type':'function','function':{'name':'planning_read','parameters':{'type':'object','properties':{}}}}]
            async def call(self,name,arguments): return {'note':'先读第三章'}
        bodies=[]
        class Client:
            async def post(self,url,**kwargs):
                bodies.append(copy.deepcopy(kwargs['json']))
                message = ({'role':'assistant','content':None,'tool_calls':[{'id':'tool-1','type':'function',
                    'function':{'name':'planning_read','arguments':'{}'}}]} if len(bodies)==1 else
                    {'role':'assistant','content':'{"send":true,"text":"先读第三章","sticker_ids":[]}'})
                return type('Response',(),{'status_code':200,'json':lambda self:{'choices':[{'message':message}]}})()
        model=QQModel(Client(),QQConfig(),StickerCatalog(),context_builder=Mock(return_value=''))
        result=await model.generate([{'role':'user','content':'该做什么'}],'该做什么',planning_turn=Turn())
        self.assertIn('第三章',result['text'])
        self.assertEqual(bodies[0]['tool_choice'],'auto')
        tool=next(m for m in bodies[1]['messages'] if m['role']=='tool')
        self.assertEqual(tool['tool_call_id'],'tool-1')
        self.assertIn('第三章',tool['content'])
