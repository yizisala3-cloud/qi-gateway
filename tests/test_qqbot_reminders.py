"""Independent reminders against real temporary SQLite and the existing sender."""
import asyncio
import copy
import json
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway.config import cfg
from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_reminders import ReminderStore, next_after, iso, overview
from gateway.qqbot_reminder_api import reminder_routes
from gateway.qqbot_settings import QQSettings
from gateway.qqbot_model import QQModel
from gateway.qqbot_stickers import StickerCatalog
from tests.test_qqbot import Clock, Transport, event
from tests.test_qqbot_planning import occurrence


class ReminderTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.clock, self.transport = Clock(), Transport()
        self.clock.value = datetime(2026, 11, 1, 1, 0, tzinfo=ZoneInfo('Asia/Shanghai')).timestamp()
        self.config = QQConfig(enabled=True, account_id='12345', owner_id='67890', assistant_id='role',
            store_path=str(Path(self.directory.name) / 'qq.db'), planning_enabled=True)
        self.model = SimpleNamespace(generate=AsyncMock(return_value={
            'send': True, 'text': '该收衣服啦，记得去收一下。', 'sticker_ids': []}))
        self.runtime = QQRuntime(self.config, now=self.clock, model=self.model, transport=self.transport)
        self.runtime.activate()
        self.addCleanup(self.runtime.store.close)
        self.store = self.runtime.reminders.store
        self.planning_patch = patch('gateway.planning.list_occurrences', return_value=[])
        self.planning_patch.start(); self.addCleanup(self.planning_patch.stop)

    def save(self, offset=60, repeat='once', **extra):
        return self.store.save(dict(content='收衣服', at=iso(self.clock() + offset), repeat=repeat, **extra),
                               'web-operation-' + str(offset) + repeat, self.clock())['reminder']

    def advance(self, seconds):
        self.clock.advance(seconds)
        self.runtime.store.acquire(self.runtime.owner, self.clock())

    async def test_midnight_delivery_ignores_chat_window_pause_quota_and_deduplicates(self):
        self.save()
        self.runtime.store.control('pause', self.clock())
        self.advance(60)
        await self.runtime.reminders.scan()
        self.assertEqual(self.runtime.store.counts(), {'queued': 1})
        await self.runtime.send_once()
        await self.runtime.reminders.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent), 1)
        self.assertIn('收衣服', self.transport.sent[0][0]['data']['text'])
        self.assertEqual(self.store.plans()[0]['state'], 'completed')
        self.assertEqual(self.runtime.store.state()['count'], 0)
        self.assertEqual(self.runtime.planning.public_counter()['count'],1)
        self.assertEqual(self.store.history()[0]['status'], 'confirmed')

    async def test_due_reminder_generates_with_history_then_queues_and_records_model_text(self):
        self.save()
        self.runtime.store.accept(11, '今天晒了衣服', self.clock())
        await self.runtime.reminders.scan()
        self.model.generate.assert_not_awaited()
        self.advance(60)
        await self.runtime.reminders.scan()
        self.model.generate.assert_awaited_once()
        history, query = self.model.generate.call_args.args
        self.assertIn('今天晒了衣服', str(history))
        self.assertIn('收衣服', query)
        self.assertIn('2026-11-01T01:01:00+08:00', query)
        self.assertEqual(self.model.generate.call_args.kwargs, {'reminder': True})
        await self.runtime.reminders.scan()
        self.model.generate.assert_awaited_once()
        await self.runtime.send_once()
        self.assertEqual(self.transport.sent[0][0]['data']['text'], self.model.generate.return_value['text'])
        self.assertEqual(self.runtime.store.history()[-1]['content'], self.model.generate.return_value['text'])

    async def test_generation_failure_silence_and_missing_text_use_original_reminder(self):
        for index, result in enumerate((OSError('model unavailable'), TimeoutError('model timeout'),
                {'send': False, 'text': '不发', 'sticker_ids': []},
                {'send': True, 'text': '', 'sticker_ids': []},
                {'send': True, 'text': '   ', 'sticker_ids': []}, None)):
            with self.subTest(result=result):
                self.store.save(dict(content='原提醒事项', at=iso(self.clock()+60), repeat='once'),
                    'generation-fallback-' + str(index), self.clock())
                self.advance(60)
                self.model.generate.side_effect = result if isinstance(result, Exception) else None
                self.model.generate.return_value = result
                with self.assertLogs('gateway.qqbot.reminders', level='ERROR'):
                    await self.runtime.reminders.scan()
                await self.runtime.send_once()
                self.assertEqual(self.transport.sent[-1][0]['data']['text'], '提醒你：原提醒事项')

    async def test_generation_rechecks_edits_switches_connection_lease_and_expiry(self):
        for action in ('pause', 'cancel', 'save', 'off', 'qq_off', 'disconnect', 'lease', 'expired', 'stop', 'delete'):
            with self.subTest(action=action):
                row = self.store.save(dict(content=action, at=iso(self.clock()+60), repeat='once'),
                    'inflight-generation-' + action, self.clock())['reminder']
                self.advance(60)

                async def change_during_generation(*args, **kwargs):
                    if action in {'pause', 'cancel', 'save'}:
                        payload = dict(id=row['id'], version=row['version'], action=action)
                        if action == 'save':
                            payload.update(content='改后内容', at=row['at'], repeat='once')
                        self.store.save(payload, 'generation-edit-' + action, self.clock())
                    elif action == 'off':
                        self.runtime.config = replace(self.config, planning_enabled=False)
                    elif action == 'qq_off':
                        self.runtime.config = replace(self.config, enabled=False)
                    elif action == 'disconnect':
                        self.transport.ready = False
                    elif action == 'lease':
                        self.runtime.store.release(self.runtime.owner)
                    elif action == 'expired':
                        self.advance(60)
                    elif action == 'stop':
                        self.runtime.stopped = True
                    else:
                        with self.store.transaction():
                            self.store.conn.execute('DELETE FROM reminder_plans WHERE id=?', (row['id'],))
                    return dict(send=True, text='已失效的旧生成结果', sticker_ids=[])

                self.model.generate.side_effect = change_during_generation
                await self.runtime.reminders.scan()
                self.assertEqual(self.runtime.store.counts(), {})
                self.assertEqual(self.transport.sent, [])
                self.runtime.config = self.config
                self.transport.ready = True
                self.runtime.stopped = False
                self.advance(60)  # Expire this occurrence before the next subcase.

    async def test_generation_and_waiting_for_shared_lock_have_bounded_fallback(self):
        for busy in (False, True):
            with self.subTest(busy=busy):
                self.store.save(dict(content='有界等待', at=iso(self.clock()+60), repeat='once'),
                    'bounded-generation-' + str(busy), self.clock())
                self.advance(60)
                self.model.generate.reset_mock()
                cancelled = asyncio.Event()

                async def slow(*args, **kwargs):
                    try:
                        await asyncio.Event().wait()
                    finally:
                        cancelled.set()

                self.model.generate.side_effect = slow
                if busy:
                    await self.runtime.generate_lock.acquire()
                try:
                    with patch('gateway.qqbot_reminders.GENERATION_SECONDS', 0.1), \
                            self.assertLogs('gateway.qqbot.reminders', level='ERROR'):
                        await asyncio.wait_for(self.runtime.reminders.scan(), 1)
                finally:
                    if busy:
                        self.runtime.generate_lock.release()
                self.assertEqual(self.model.generate.await_count, 0 if busy else 1)
                self.assertEqual(cancelled.is_set(), not busy)
                await self.runtime.send_once()
                self.assertEqual(self.transport.sent[-1][0]['data']['text'], '提醒你：有界等待')

    async def test_overlapping_scans_do_not_generate_twice_and_cancellation_can_retry(self):
        self.save(); self.advance(60)
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow(*args, **kwargs):
            entered.set()
            await release.wait()
            return dict(send=True, text='提醒生成完成', sticker_ids=[])

        self.model.generate.side_effect = slow
        first = asyncio.create_task(self.runtime.reminders.scan())
        try:
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(self.runtime.reminders.scan(), 1)
            self.model.generate.assert_awaited_once()
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            self.assertEqual(self.runtime.store.counts(), {})
            self.assertFalse(self.runtime.generate_lock.locked())
            self.assertFalse(self.runtime.reminders.scan_lock.locked())
            release.set()
            await self.runtime.reminders.scan()
            await self.runtime.send_once()
            await self.runtime.reminders.scan()
            self.assertEqual(self.model.generate.await_count, 2)
            self.assertEqual(len(self.transport.sent), 1)
            self.assertEqual(self.transport.sent[0][0]['data']['text'], '提醒生成完成')
        finally:
            first.cancel()
            await asyncio.gather(first, return_exceptions=True)

    async def test_simultaneous_reminders_each_generate_and_one_failure_does_not_block_others(self):
        for subject in ('收衣服', '喝水', '散步'):
            self.store.save(dict(content=subject, at=iso(self.clock()+60), repeat='once'),
                'batch-generation-' + subject, self.clock())
        self.advance(60)
        active = 0

        async def generate(history, query, **kwargs):
            nonlocal active
            active += 1
            self.assertEqual(active, 1)
            try:
                await asyncio.sleep(0)
                if '喝水' in query:
                    raise OSError('one model request failed')
                return dict(send=True, text='模型提醒：' + ('收衣服' if '收衣服' in query else '散步'), sticker_ids=[])
            finally:
                active -= 1

        self.model.generate.side_effect = generate
        with self.assertLogs('gateway.qqbot.reminders', level='ERROR'):
            await self.runtime.reminders.scan()
        self.assertEqual(self.model.generate.await_count, 3)
        self.assertEqual(self.runtime.store.counts(), {'queued': 3})
        payloads = [json.loads(row[0])[0]['data']['text']
            for row in self.runtime.store.conn.execute('SELECT payload FROM outbox')]
        self.assertCountEqual(payloads, ['模型提醒：收衣服', '提醒你：喝水', '模型提醒：散步'])

    async def test_edit_pause_cancel_and_global_switch_invalidate_queued(self):
        for action in ('pause','cancel','save','off'):
            with self.subTest(action=action):
                row = self.store.save({'content':action,'at':iso(self.clock()+60),'repeat':'once'},
                    'operation-' + action, self.clock())['reminder']
                self.advance(60); await self.runtime.reminders.scan()
                if action == 'off':
                    self.runtime.config = replace(self.config, planning_enabled=False)
                else:
                    payload = {'id':row['id'],'version':row['version'],'action':action}
                    if action == 'save':
                        payload.update(content='改后内容',at=iso(self.clock()+600),repeat='once')
                    self.store.save(payload,'edit-operation-' + action,self.clock())
                await self.runtime.send_once()
                self.assertEqual(self.transport.sent, [])
                self.runtime.config = self.config

    async def test_unknown_receipt_and_restart_do_not_repeat(self):
        self.save(repeat='daily')
        self.transport.result = ('unknown', None, 'timeout')
        self.advance(60); await self.runtime.reminders.scan(); await self.runtime.send_once()
        await self.runtime.reminders.scan()
        self.assertEqual(self.store.history()[0]['status'], 'unknown')
        self.assertGreater(self.store.plans()[0]['next_at'], self.clock())
        self.runtime.reminders.close()
        await self.runtime.reminders.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)

    async def test_sent_history_survives_edit_pause_cancel_or_switch_off_before_reconcile(self):
        for action in ('save', 'pause', 'cancel', 'off'):
            with self.subTest(action=action):
                row = self.store.save(dict(content=action, at=iso(self.clock()+60), repeat='daily'),
                    'receipt-before-' + action, self.clock())['reminder']
                self.advance(60)
                await self.runtime.reminders.scan(); await self.runtime.send_once()
                if action == 'off':
                    self.runtime.config = replace(self.config, planning_enabled=False)
                else:
                    payload = dict(id=row['id'], version=row['version'], action=action)
                    if action == 'save':
                        payload.update(content='新的内容', at=iso(self.clock()+600), repeat='daily')
                    self.store.save(payload, 'receipt-after-' + action, self.clock())
                await self.runtime.reminders.scan()
                history = [event for event in self.store.history() if event['reminder_id'] == row['id'] and event['status'] == 'confirmed']
                self.assertEqual(len(history), 1)
                self.assertEqual(history[0]['status'], 'confirmed')
                self.assertEqual(history[0]['content'], action)
                self.assertEqual(self.store.plan(row['id'])['version'], 1 if action == 'off' else 2)
                self.runtime.config = self.config

    async def test_expired_queued_notification_is_missed_not_a_delivery_failure(self):
        self.save()
        self.advance(60); await self.runtime.reminders.scan()
        self.advance(60); await self.runtime.send_once(); await self.runtime.reminders.scan()
        self.assertEqual(self.transport.sent, [])
        self.assertEqual(self.store.history()[0]['status'], 'missed')
        self.assertEqual(self.store.plans()[0]['state'], 'completed')

    async def test_sidecar_settlement_failure_keeps_durable_receipt_for_retry_without_resending(self):
        self.save()
        self.advance(60); await self.runtime.reminders.scan(); await self.runtime.send_once()
        with patch.object(self.store, 'settle', side_effect=OSError('temporary sidecar outage')):
            with self.assertRaises(OSError):
                await self.runtime.reminders.scan()
        self.runtime.reminders.close()
        await self.runtime.reminders.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent), 1)
        self.assertEqual(self.runtime.reminders.store.history()[0]['status'], 'confirmed')
        with self.runtime.store.lock:
            pending = self.runtime.store.conn.execute(
                "SELECT count(*) FROM planning_meta WHERE key GLOB 'reminder_receipt:*'").fetchone()[0]
        self.assertEqual(pending, 0)

    async def test_offline_history_reads_pending_reconciliation_and_deduplicates_afterwards(self):
        row = self.save()
        self.advance(60); await self.runtime.reminders.scan(); await self.runtime.send_once()
        app = Starlette(routes=reminder_routes)
        app.state.qqbot_settings = SimpleNamespace(read_error=None, flags={'enabled': False}, runtime=None,
            config=lambda flags: self.config)
        with patch.object(cfg, 'GATEWAY_TOKEN', 'local-test'), \
                patch('gateway.qqbot_reminder_api.time', SimpleNamespace(time=self.clock)), TestClient(app) as client:
            headers = {'Authorization': 'Bearer local-test'}
            history = client.get('/admin/api/qqbot/reminders', headers=headers).json()['history']
            self.assertEqual([(event['reminder_id'], event['status']) for event in history], [(row['id'], 'confirmed')])
            await self.runtime.reminders.scan()
            result = client.get('/admin/api/qqbot/reminders', headers=headers).json()
            self.assertEqual(len(result['history']), 1)
            self.assertEqual(result['history'][0]['content'], '收衣服')

    async def test_overdue_repeat_skips_backlog_and_keeps_wall_clock(self):
        self.save(repeat='weekly')
        self.advance(15 * 86400)
        await self.runtime.reminders.scan()
        self.assertEqual(self.transport.sent, [])
        self.assertEqual(self.store.history(), [])  # The skipped occurrence is already older than 72h.
        self.assertEqual(iso(self.store.plans()[0]['next_at']), '2026-11-22T01:01:00+08:00')

    async def test_crash_inflight_is_unknown_and_never_replayed(self):
        self.save(); self.advance(60); await self.runtime.reminders.scan()
        self.runtime.store.claim_send(self.clock(), owner=self.runtime.owner)
        self.runtime.store.recover(self.clock(), '2026-11-01')
        await self.runtime.reminders.scan(); await self.runtime.send_once()
        self.assertEqual(self.transport.sent, [])
        self.assertEqual(self.store.history()[0]['status'], 'unknown')

    async def test_idempotency_conflict_and_version_are_enforced(self):
        payload = dict(content='喝水',at=iso(self.clock()+60),repeat='daily')
        first = self.store.save(payload,'operation-fixed',self.clock())
        self.assertEqual(first,self.store.save(payload,'operation-fixed',self.clock()+1))
        with self.assertRaises(ValueError):
            self.store.save({**payload,'content':'不同内容'},'operation-fixed',self.clock())
        row = first['reminder']
        self.store.save({'id':row['id'],'version':1,'action':'pause'},'operation-pause',self.clock())
        with self.assertRaises(ValueError):
            self.store.save({'id':row['id'],'version':1,'action':'resume'},'operation-resume',self.clock())
        with self.assertRaises(ValueError):
            ReminderStore(self.runtime.planning.preference_path, 'different-owner')

    async def test_tools_explicit_request_proposal_and_background_permissions(self):
        turn = self.runtime.planning.turn('一分钟后提醒我收衣服', 'input-1')
        args = dict(content='收衣服',at=iso(self.clock()+60),repeat='once',instruction=turn.query)
        self.assertTrue((await turn.call('reminder_save',args))['saved'])
        self.assertFalse((await self.runtime.planning.turn('不要一分钟后提醒我', 'negative').call('reminder_save',
            {**args,'instruction':'一分钟后提醒我'}))['saved'])
        wrong = self.runtime.planning.turn('一分钟后提醒我', 'wrong-time')
        self.assertFalse((await wrong.call('reminder_save',{**args,'at':iso(self.clock()+3600),'instruction':wrong.query}))['saved'])
        proposal_turn = self.runtime.planning.turn('', 'background', background=True)
        proposal = await proposal_turn.call('reminder_save',{k:v for k,v in args.items() if k != 'instruction'})
        self.assertTrue(proposal['requires_confirmation'])
        self.assertFalse((await proposal_turn.call('reminder_confirm',{}))['saved'])
        yes = self.runtime.planning.turn('按这个来', 'confirm-1')
        self.assertTrue((await yes.call('reminder_confirm',{}))['saved'])
        self.assertEqual(len(self.store.plans()),2)
        self.assertNotIn('create_todo',str(turn.tools))

    async def test_incoming_message_real_tool_loop_persists_and_later_delivers(self):
        query = '十分钟后提醒我收衣服'
        bodies, due = [], self.clock()+600
        class Client:
            async def post(self, url, **kwargs):
                bodies.append(copy.deepcopy(kwargs['json']))
                message = ({'role':'assistant','content':None,'tool_calls':[{'id':'save-1','type':'function',
                    'function':{'name':'reminder_save','arguments':json.dumps(dict(content='收衣服',at=iso(due),repeat='once',instruction=query))}}]}
                    if len(bodies)==1 else {'role':'assistant','content':json.dumps(dict(send=True,
                        text='已安排十分钟后提醒你收衣服' if len(bodies)==2 else '时间到了，去把衣服收回来吧。', sticker_ids=[]))})
                return type('Response',(),{'status_code':200,'json':lambda self:{'choices':[{'message':message}]}})()
        self.runtime.model = QQModel(Client(),self.config,StickerCatalog(),context_builder=lambda *a,**k:'')
        self.assertTrue(await self.runtime.ingest(event(text=query)))
        self.advance(4)
        await self.runtime.reply_once(); await self.runtime.send_once()
        self.assertEqual(len(self.store.plans()),1)
        tool_result = next(m for m in bodies[1]['messages'] if m['role']=='tool')
        self.assertTrue(json.loads(tool_result['content'])['saved'])
        self.advance(596)
        await self.runtime.reminders.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),2)
        self.assertEqual(self.transport.sent[-1][0]['data']['text'],'时间到了，去把衣服收回来吧。')
        self.assertEqual(len(bodies), 3)
        self.assertEqual(bodies[-1]['tools'], [])
        self.assertEqual(bodies[-1]['tool_choice'], 'none')
        self.assertIn('用户已确认的定时提醒到点', bodies[-1]['messages'][0]['content'])
        self.assertIn('QQBot人设', bodies[-1]['messages'][0]['content'])
        self.assertIn('收衣服', bodies[-1]['messages'][-1]['content'])
        self.assertNotIn('后台主动消息检查', bodies[-1]['messages'][0]['content'])

    async def test_daily_weekly_chinese_times_and_ambiguous_control(self):
        for text,repeat,offset in [('每天凌晨两点提醒我喝水','daily',3600),('每周日凌晨两点提醒我喝水','weekly',3600),
            ('每天凌晨两点十五分提醒我喝水','daily',4500),('每天凌晨两点一刻提醒我喝水','daily',4500)]:
            turn = self.runtime.planning.turn(text, text)
            self.assertTrue((await turn.call('reminder_save',dict(content='喝水',at=iso(self.clock()+offset),repeat=repeat,instruction=text)))['saved'])
        turn = self.runtime.planning.turn('取消喝水的提醒','ambiguous')
        self.assertIn('plans',await turn.call('reminders_read',{}))
        row = self.store.plans()[0]
        result = await turn.call('reminder_control',dict(id=row['id'],version=row['version'],action='cancel',instruction=turn.query))
        self.assertFalse(result['saved'])

    async def test_snooze_uses_confirmed_reference_without_changing_repeat_and_cancel_negative_intent(self):
        row = self.save(repeat='daily')
        self.runtime.planning.put('reminder_reference',{'id':row['id'],'at':self.clock()})
        turn = self.runtime.planning.turn('再过十分钟', 'snooze')
        await turn.call('reminders_read',{})
        saved = await turn.call('reminder_save',dict(content=row['content'],at=iso(self.clock()+600),repeat='once',instruction=turn.query))
        self.assertTrue(saved['saved'])
        self.assertEqual(self.store.plan(row['id'])['repeat'],'daily')
        target = saved['reminder']
        turn = self.runtime.planning.turn('不要再提醒我', 'cancel')
        await turn.call('reminders_read',{})
        result = await turn.call('reminder_control',dict(id=target['id'],version=target['version'],action='cancel',instruction=turn.query))
        self.assertTrue(result['saved'])

    async def test_editing_paused_repeat_keeps_pause_and_original_confirm_cannot_execute_other_proposal(self):
        row = self.save(repeat='daily')
        paused = self.store.save(dict(id=row['id'],version=1,action='pause'),'pause-then-edit',self.clock())['reminder']
        edited = self.store.save(dict(id=row['id'],version=paused['version'],content='改后',at=iso(self.clock()+600),repeat='daily'),
            'edit-paused-row',self.clock())['reminder']
        self.assertEqual(edited['state'],'paused')
        turn = self.runtime.planning.turn('', 'suggest',background=True)
        await turn.call('reminder_save',dict(content='建议',at=iso(self.clock()+600),repeat='once'))
        self.runtime.planning.put('latest_proposal_kind','planning')
        self.assertFalse((await self.runtime.planning.turn('好','yes').call('reminder_confirm',{}))['saved'])

    async def test_explicit_content_edit_preserves_confirmed_recurrence_without_reconfirming_time(self):
        row = self.save(repeat='daily')
        text = '把收衣服的提醒内容改成收被子'
        turn = self.runtime.planning.turn(text,'content-edit')
        await turn.call('reminders_read',{})
        result = await turn.call('reminder_save',dict(id=row['id'],version=row['version'],
            content='收被子',at=row['at'],repeat='daily',instruction=text))
        self.assertTrue(result['saved'])
        self.assertEqual(result['reminder']['repeat'],'daily')
        self.assertEqual(result['reminder']['at'],row['at'])

    async def test_snooze_appends_once_and_preserves_daily_weekly_plan_and_association(self):
        for repeat in ('daily', 'weekly'):
            with self.subTest(repeat=repeat):
                original = self.store.save(dict(content='收衣服', at=iso(self.clock()+60), repeat=repeat, task_id=10),
                    'snooze-seed-' + repeat, self.clock())['reminder']
                self.runtime.planning.put('reminder_reference', dict(id=original['id'], at=self.clock()))
                turn = self.runtime.planning.turn('十分钟后再提醒我', 'snooze-' + repeat)
                await turn.call('reminders_read', {})
                result = await turn.call('reminder_save', dict(content='收衣服', at=iso(self.clock()+600),
                    repeat='once', instruction=turn.query))
                self.assertTrue(result['saved'], result)
                self.assertNotEqual(result['reminder']['id'], original['id'])
                self.assertEqual(result['reminder']['repeat'], 'once')
                self.assertEqual(result['reminder']['task_id'], 10)
                self.assertEqual(self.store.plan(original['id']), original)

    async def test_snooze_resolves_named_subject_and_rejects_stale_or_ambiguous_reference(self):
        row = self.save(repeat='weekly')
        self.runtime.planning.put('reminder_reference', dict(id=row['id'], at=self.clock()-86401))
        turn = self.runtime.planning.turn('十分钟后再提醒我', 'stale-snooze')
        result = await turn.call('reminder_save', dict(content='收衣服', at=iso(self.clock()+600), repeat='once', instruction=turn.query))
        self.assertFalse(result['saved'], result)

        named = self.runtime.planning.turn('十分钟后再提醒我收衣服', 'named-snooze')
        result = await named.call('reminder_save', dict(content='收衣服', at=iso(self.clock()+600), repeat='once', instruction=named.query))
        self.assertTrue(result['saved'], result)
        ambiguous = self.runtime.planning.turn(named.query, 'ambiguous-snooze')
        result = await ambiguous.call('reminder_save', dict(content='收衣服', at=iso(self.clock()+600), repeat='once', instruction=ambiguous.query))
        self.assertFalse(result['saved'], result)

    async def test_snooze_explicit_id_precedes_duplicate_title_and_rejects_real_conflicts(self):
        chosen = self.save(repeat='daily', task_id=10)
        other = self.store.save(dict(content=chosen['content'],at=iso(self.clock()+120),repeat='weekly',task_id=20),
            'other-same-title',self.clock())['reminder']
        third = self.store.save(dict(content='浇花',at=iso(self.clock()+180),repeat='daily'),
            'other-different-title',self.clock())['reminder']
        examples = [
            (f"十分钟后再提醒我收衣服，对应提醒{chosen['id']}",10,True),
            (f"十分钟后再提醒我，对应提醒{chosen['id']}",10,True),
            (f"十分钟后再提醒我收衣服，对应提醒{chosen['id']}",20,False),
            (f"十分钟后再提醒我，对应提醒{chosen['id']}和{other['id']}",10,False),
            (f"十分钟后再提醒我浇花，对应提醒{chosen['id']}",10,False),
            ('十分钟后再提醒我收衣服，对应提醒'+'f'*32,10,False),
        ]
        with patch('gateway.planning.get_task',return_value={'is_active':True}):
            for index,(text,task_id,allowed) in enumerate(examples):
                with self.subTest(index=index):
                    turn = self.runtime.planning.turn(text,'explicit-snooze-' + str(index))
                    await turn.call('reminders_read',{})
                    result = await turn.call('reminder_save',dict(content=chosen['content'],task_id=task_id,
                        at=iso(self.clock()+600),repeat='once',instruction=text))
                    self.assertEqual(result['saved'],allowed,result)
        for original in (chosen,other,third):
            self.assertEqual(self.store.plan(original['id']),original)

    async def test_content_edits_after_multiple_deliveries_preserve_anchor_next_and_pause(self):
        for repeat in ('daily', 'weekly'):
            for paused in (False, True):
                with self.subTest(repeat=repeat, paused=paused):
                    label = repeat + str(paused)
                    row = self.store.save(dict(content=label, at=iso(self.clock()+60), repeat=repeat, task_id=10),
                        'content-seed-' + label, self.clock())['reminder']
                    for _ in range(2):
                        self.advance(self.store.plan(row['id'])['next_at'] - self.clock())
                        await self.runtime.reminders.scan(); await self.runtime.send_once(); await self.runtime.reminders.scan()
                    current = self.store.plan(row['id'])
                    if paused:
                        current = self.store.save(dict(id=row['id'], version=current['version'], action='pause'),
                            'content-pause-' + label, self.clock())['reminder']
                    text = f'把{label}的提醒内容改成{label}改后事项'
                    turn = self.runtime.planning.turn(text, 'edit-after-delivery-' + label)
                    await turn.call('reminders_read', {})
                    result = await turn.call('reminder_save', dict(id=row['id'], version=current['version'],
                        content=label + '改后事项', at=current['at'], repeat=repeat, instruction=text))
                    self.assertTrue(result['saved'], result)
                    for field in ('at', 'next_at', 'repeat', 'state', 'source', 'evidence', 'task_id'):
                        self.assertEqual(result['reminder'][field], current[field], field)
                    count = len(self.transport.sent)
                    await self.runtime.reminders.scan(); await self.runtime.send_once()
                    self.assertEqual(len(self.transport.sent), count)
                    # Keep earlier cases out of the later cases' simulated dates.
                    latest = self.store.plan(row['id'])
                    self.store.save(dict(id=row['id'], version=latest['version'], action='cancel'),
                        'content-cancel-' + label, self.clock())

    async def test_content_edit_before_receipt_sync_never_replays_confirmed_or_unknown_instant(self):
        for status in ('confirmed', 'unknown'):
            with self.subTest(status=status):
                row = self.store.save(dict(content=status, at=iso(self.clock()+60), repeat='daily'),
                    'content-receipt-' + status, self.clock())['reminder']
                self.advance(60); await self.runtime.reminders.scan()
                claimed = self.runtime.store.claim_send(self.clock(), owner=self.runtime.owner)
                edited = self.store.save(dict(id=row['id'], version=row['version'], content='新内容',
                    at=row['at'], repeat='daily'), 'edit-inflight-' + status, self.clock())['reminder']
                await self.runtime.reminders.scan()
                self.runtime.store.finish_send(claimed['id'], status, self.clock())
                await self.runtime.send_once()
                self.assertEqual(self.transport.sent, [])
                await self.runtime.reminders.scan()
                self.assertGreater(self.store.plan(edited['id'])['next_at'], self.clock())
                history = [event for event in self.store.history() if event['reminder_id'] == row['id']]
                self.assertEqual(sum(event['status'] == status for event in history), 1)

    async def test_relative_time_keeps_turn_basis_through_generation_and_multiple_tools(self):
        for delay in (3, 10, 30):
            with self.subTest(delay=delay):
                text = '一分钟后提醒我收衣服'
                turn = self.runtime.planning.turn(text, 'slow-model-' + str(delay))
                due = self.clock()+60
                self.advance(delay/2)
                await turn.call('reminders_read', {})
                self.advance(delay/2)
                await turn.call('reminders_read', {})
                result = await turn.call('reminder_save', dict(content='收衣服', at=iso(due), repeat='once', instruction=text))
                self.assertTrue(result['saved'], result)
                self.assertEqual(result['reminder']['next_at'], due)
                self.advance(60-delay)
                await self.runtime.reminders.scan(); await self.runtime.send_once(); await self.runtime.reminders.scan()
        self.assertEqual(len(self.transport.sent), 3)
        turn = self.runtime.planning.turn(text, 'wrong-relative-target')
        self.advance(10)
        result = await turn.call('reminder_save', dict(content='收衣服', at=iso(self.clock()+60), repeat='once', instruction=text))
        self.assertFalse(result['saved'], result)
        expired = self.runtime.planning.turn(text, 'expired-relative-target')
        due = self.clock()+60
        self.advance(61)
        result = await expired.call('reminder_save', dict(content='收衣服', at=iso(due), repeat='once', instruction=text))
        self.assertFalse(result['saved'], result)

    async def test_explicit_planning_followup_uses_same_turn_basis_after_generation(self):
        row = occurrence(self.clock())
        board = dict(progress=[row], attention=[], done=[])
        with patch('gateway.planning.today_board', return_value=board), patch('gateway.planning.get_occurrence', return_value=row):
            turn = self.runtime.planning.turn('一分钟后提醒我阅读', 'slow-followup')
            due = self.clock()+60
            self.advance(10)
            await turn.call('planning_read', {})
            result = await turn.call('planning_next_reminder', dict(occurrence_id=1, at=iso(due), reason='用户指定'))
        self.assertTrue(result['saved'], result)
        event = self.runtime.planning.get('followups')['1']
        self.assertEqual(event['due'], due)
        self.assertTrue(event['confirmed_time'])

    async def test_confirmed_planning_time_can_send_at_midnight_but_estimate_cannot(self):
        row = occurrence(self.clock())
        board = dict(progress=[row],attention=[],done=[])
        self.runtime.planning.preferences.save(10,dict(start=True,end=False,version=0),self.clock()-3600)
        with patch('gateway.planning.today_board',return_value=board), patch('gateway.planning.get_occurrence',side_effect=lambda _:copy.deepcopy(row)):
            await self.runtime.planning.scan()
            self.assertEqual(self.runtime.store.counts(),{})
            row['user_est_start_at'] = row['est_start']
            self.advance(10)
            await self.runtime.planning.scan(); await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent),1)

    async def test_overview_counts_repeating_events_and_known_planning(self):
        self.save(repeat='daily')
        row = occurrence(self.clock()+3600)
        row['user_est_start_at'] = row['est_start']
        self.runtime.planning.preferences.save(10,dict(start=True,end=False,version=0),self.clock()-3600)
        with patch('gateway.planning.list_occurrences',return_value=[row]):
            result = overview(self.store,self.clock(),7)
        self.assertEqual(result['upcoming_count'],9)
        self.assertEqual(result['plan_count'],2)
        self.assertEqual(next_after(self.clock(),'weekly',self.clock()+14*86400),self.clock()+21*86400)

    async def test_all_events_include_reminders_beyond_seven_days_and_day_bounds_are_shanghai(self):
        from gateway.qqbot_planning import schedule_hash
        far = self.save(offset=30*86400, repeat='daily')
        paused = self.save(offset=40*86400)
        self.store.save(dict(id=paused['id'],version=paused['version'],action='pause'),'pause-far-reminder',self.clock())
        row = occurrence(self.clock()+45*86400)
        row['user_est_start_at'] = row['est_start']
        self.runtime.planning.preferences.save(10,dict(start=True,end=False,version=0),self.clock()-3600)
        followup = dict(key='far-followup',occurrence_id=row['id'],task_id=10,due=self.clock()+46*86400,
            incoming=0,schedule_hash=schedule_hash(row),preference_version=self.store.get(10)['version'])
        self.runtime.planning.put('followups',{str(row['id']):followup})
        with patch('gateway.planning.list_occurrences',return_value=[row]):
            result=overview(self.store,self.clock(),7,self.runtime.planning,config=self.config)
        self.assertEqual(result['events'],[])
        self.assertEqual(result['upcoming_count'],0)
        self.assertEqual({event['source'] for event in result['all_events']},{'independent','planning','followup'})
        self.assertEqual(sum(event.get('reminder_id')==far['id'] for event in result['all_events']),1)
        self.assertTrue(all(event['due']>self.clock()+7*86400 for event in result['all_events']))
        self.assertEqual(len(result['plans']),2)
        self.assertEqual(result['today_start'],'2026-11-01T00:00:00+08:00')
        self.assertEqual(result['today_end'],'2026-11-02T00:00:00+08:00')


class ReminderAPITests(unittest.TestCase):
    def test_field_validation_identifies_actual_error_and_allows_correction(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Starlette(routes=reminder_routes)
            app.state.qqbot_settings = QQSettings(app,None,env={
                'QQBOT_SETTINGS_PATH':str(Path(directory)/'settings.json'),'QQBOT_TOKEN':'a'*32,
                'QQBOT_ACCOUNT_ID':'12345','QQBOT_OWNER_ID':'67890','QQBOT_ASSISTANT_ID':'role',
                'QQBOT_STORE_PATH':str(Path(directory)/'qq.db')})
            now = datetime.now().timestamp()
            payload = dict(content='测试时间校验',at=iso(now+3600),repeat='once')
            cases = [({'at':iso(now-60)},'at','提醒时间已过去'),
                ({'at':iso(now)},'at','提醒时间已过去'),
                ({'at':'bad'},'at','提醒时间格式无效'),
                ({'at':None},'at','请选择完整的提醒日期和时间'),
                ({'at':'2026-11-01T01:00:00'},'at','提醒时间必须包含时区'),
                ({'content':''},'content','提醒内容须为1到1000字'),
                ({'repeat':'monthly'},'repeat','请选择单次、每天或每周的重复规则')]
            with patch.object(cfg,'GATEWAY_TOKEN','local-test'), patch('gateway.qqbot_reminder_api.time.time',return_value=now), TestClient(app) as client:
                for index,(change,field,message) in enumerate(cases):
                    with self.subTest(field=field,change=change):
                        headers={'Authorization':'Bearer local-test','Idempotency-Key':f'validation-{index}'}
                        response=client.post('/admin/api/qqbot/reminders',headers=headers,json={**payload,**change})
                        self.assertEqual(response.status_code,400)
                        self.assertEqual(response.json()['details'],{'field':field})
                        self.assertEqual(response.json()['error_code'],'reminder_validation')
                        self.assertIn(message,response.json()['error'])
                        corrected=client.post('/admin/api/qqbot/reminders',headers=headers,json=payload)
                        self.assertEqual(corrected.status_code,200)
                        self.assertTrue(corrected.json()['saved'])

    def test_authenticated_offline_crud_creates_no_chat_ledger_and_lost_receipt_is_safe(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory)/'qq.db')
            app = Starlette(routes=reminder_routes)
            manager = QQSettings(app,None,env={'QQBOT_SETTINGS_PATH':str(Path(directory)/'settings.json'),
                'QQBOT_TOKEN':'a'*32,'QQBOT_ACCOUNT_ID':'12345','QQBOT_OWNER_ID':'67890',
                'QQBOT_ASSISTANT_ID':'role','QQBOT_STORE_PATH':path})
            app.state.qqbot_settings = manager
            with patch.object(cfg,'GATEWAY_TOKEN','local-test'), patch('gateway.planning.list_occurrences',return_value=[]), TestClient(app) as client:
                self.assertEqual(client.get('/admin/api/qqbot/reminders').status_code,401)
                headers = {'Authorization':'Bearer local-test','Idempotency-Key':'api-operation-fixed'}
                payload = dict(content='测试提醒',at=iso(datetime.now().timestamp()+3600),repeat='weekly')
                first = client.post('/admin/api/qqbot/reminders',headers=headers,json=payload)
                self.assertEqual(first.status_code,200,first.text)
                self.assertEqual(first.json(),client.post('/admin/api/qqbot/reminders',headers=headers,json=payload).json())
                result = client.get('/admin/api/qqbot/reminders',headers=headers).json()
                self.assertEqual(result['plan_count'],1)
                self.assertFalse(result['enabled'])
                self.assertFalse(Path(path).exists())
                row = result['plans'][0]
                paused = client.patch('/admin/api/qqbot/reminders/'+row['id'],headers={**headers,'Idempotency-Key':'api-operation-pause'},json={'version':row['version'],'action':'pause'})
                self.assertEqual(paused.status_code,200,paused.text)
                self.assertEqual(client.patch('/admin/api/qqbot/reminders/'+row['id'],headers={**headers,'Idempotency-Key':'api-operation-stale'},json={'version':row['version'],'action':'cancel'}).status_code,409)
