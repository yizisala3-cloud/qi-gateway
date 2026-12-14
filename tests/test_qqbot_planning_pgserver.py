"""Real PostgreSQL coverage of time provenance and scoped duration edits."""
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from gateway import planning_occurrences as occurrences, planning_serialization as presentation
from gateway import planning_detail_edit as edit
from gateway import planning, planning_recompute as recompute
from tests import test_planning_optimization_pgserver as base


class QQPlanningPostgresTests(unittest.TestCase):
    setUpClass=classmethod(base.OptimizationPostgresTests.setUpClass.__func__)
    tearDownClass=classmethod(base.OptimizationPostgresTests.tearDownClass.__func__)
    _query=classmethod(base.OptimizationPostgresTests._query.__func__)
    row=base.OptimizationPostgresTests.row
    task=base.OptimizationPostgresTests.task
    completed_history=base.OptimizationPostgresTests.completed_history
    payload=base.OptimizationPostgresTests.payload
    save=base.OptimizationPostgresTests.save

    def setUp(self): base.OptimizationPostgresTests.setUp(self)

    def test_manual_start_and_system_end_survive_real_database(self):
        start=base.NOW+timedelta(hours=1)
        result=occurrences.patch_occurrence(self.occ_id,{'est_start':start.isoformat()},base.NOW)
        self.assertEqual(result['est_start'],result['user_est_start_at'])
        self.assertIsNone(result['user_est_end_at'])
        end=start+timedelta(minutes=40)
        result=occurrences.patch_occurrence(self.occ_id,{'est_end':end.isoformat()},base.NOW)
        self.assertEqual(result['est_end'],result['user_est_end_at'])

    def test_system_recompute_clears_witness_even_if_timestamps_match(self):
        start=base.NOW+timedelta(hours=1)
        occurrences.patch_occurrence(self.occ_id,{'est_start':start.isoformat()},base.NOW)
        self.conn.execute("update planning_occurrence set estimated_time_source='automatic',fixed_source=null,is_fixed=false,schedule_managed=true where id=%s",(self.occ_id,))
        self.assertIsNone(self.row()['user_est_start_at'])

    def test_default_duration_changes_selected_and_template_not_future_or_history(self):
        history=self.completed_history('2026-10-15')
        future=self.helper.occurrence(self.task_id,day='2026-10-17')[0]
        before_future=self.row(future); before_history=self.row(history)
        self.save(self.payload({'estimated_minutes':45}))
        self.assertEqual(self.row()['planned_minutes'],45)
        self.assertEqual(self.task()['estimated_minutes'],45)
        self.assertEqual(self.row(future),before_future)
        self.assertEqual(self.row(history),before_history)

    def test_explicit_current_duration_preserves_template(self):
        payload=self.payload({'estimated_minutes':45})
        payload['duration_scope']='current'
        old=self.task()['estimated_minutes']
        self.save(payload)
        self.assertEqual(self.row()['planned_minutes'],45)
        self.assertEqual(self.task()['estimated_minutes'],old)

    def test_current_duration_request_replays_and_respects_auto_switch_and_wait(self):
        self.conn.execute("update planning_occurrence set est_start='2026-10-16T08:00:00+08',"
                          "est_end='2026-10-16T08:30:00+08',estimated_time_source='automatic' where id=%s",(self.occ_id,))
        old_default = self.task()['estimated_minutes']
        payload = {**self.payload({'estimated_minutes':45}),'duration_scope':'current'}
        key = str(uuid4())
        self.save(payload,key)
        state = recompute.get_recompute_state(base.NOW)
        self.assertTrue(state['pending'])
        self.assertEqual(state['reason'],'detail_edit')
        self.assertEqual(state['wait_minutes'],30)
        self.assertTrue(self.save(payload,key)['replayed'])
        self.assertEqual(recompute.get_recompute_state(base.NOW)['request_token'],state['request_token'])
        # All unrelated maintenance steps are held constant; the normal worker
        # reads the real request and executes the real PostgreSQL recompute RPC.
        with patch.object(planning.generation,'generate_due',return_value={'created':0,'errors':[]}), \
             patch.object(planning.generation,'sweep_timeouts',return_value={}), \
             patch.object(planning,'cleanup_discarded',return_value={}):
            self.assertTrue(planning.run_maintenance(base.NOW+timedelta(minutes=29))['auto_recompute']['skipped'])
            self.assertIsNone(self.row()['est_start'])
            self.conn.execute("insert into app_settings(key,value) values('planning.auto_recompute_enabled','false')")
            self.assertFalse(recompute.get_recompute_state(base.NOW)['pending'])
            self.assertTrue(planning.run_maintenance(base.NOW+timedelta(minutes=31))['auto_recompute']['skipped'])
            self.assertIsNone(self.row()['est_start'])
            self.conn.execute("update app_settings set value='true' where key='planning.auto_recompute_enabled'")
            result = planning.run_maintenance(base.NOW+timedelta(minutes=31))['auto_recompute']
            self.assertGreaterEqual(result['updated'],1)
            self.assertFalse(result['conflicts'])
        row = self.row()
        self.assertEqual(datetime.fromisoformat(row['est_end'])-datetime.fromisoformat(row['est_start']),timedelta(minutes=45))
        self.assertEqual(self.task()['estimated_minutes'],old_default)
        self.assertIsNone(recompute.get_recompute_state(base.NOW+timedelta(minutes=31))['requested_at'])

    def test_current_duration_and_recompute_request_roll_back_together(self):
        from psycopg.errors import RaiseException
        definition = self.conn.execute("select pg_get_functiondef('public.planning_request_recompute(text,timestamptz)'::regprocedure)").fetchone()[0]
        self.addCleanup(self.conn.execute,definition)
        self.conn.execute("""create or replace function public.planning_request_recompute(
            p_reason text,p_requested_at timestamptz) returns uuid language plpgsql as $$
            begin raise exception 'injected recompute failure'; end; $$;""")
        before_row,before_task = self.row(),self.task()
        payload = {**self.payload({'estimated_minutes':45}),'duration_scope':'current'}
        with self.assertRaisesRegex(RaiseException,'injected recompute failure'):
            self.save(payload)
        self.assertEqual(self.row(),before_row)
        self.assertEqual(self.task(),before_task)
        self.assertIsNone(recompute.get_recompute_state(base.NOW)['requested_at'])
        self.assertEqual(self.conn.execute('select count(*) from planning_detail_edit_request').fetchone()[0],0)

    def test_prefilled_unchanged_end_is_not_promoted_to_user_intent(self):
        start=base.NOW+timedelta(hours=1)
        occurrences.patch_occurrence(self.occ_id,{'est_start':start.isoformat()},base.NOW)
        row=self.row()
        occurrences.patch_occurrence(self.occ_id,{'est_start':row['est_start'],'est_end':row['est_end'],
            'explicit_est_start':False,'explicit_est_end':False},base.NOW)
        self.assertIsNone(self.row()['user_est_end_at'])

    def test_numbered_future_qq_edits_only_selected_round_duration_and_schedule(self):
        import asyncio
        import tempfile
        from gateway.qqbot import QQRuntime
        from gateway.qqbot_config import QQConfig
        from tests.test_qqbot_planning import Model, Transport

        future = self.helper.occurrence(self.task_id,day='2026-10-17')[0]
        later = self.helper.occurrence(self.task_id,day='2026-10-18')[0]
        history = self.completed_history('2026-10-15')
        unchanged = {oid:self.row(oid) for oid in (self.occ_id,later,history)}
        template = self.task()['estimated_minutes']
        title = self.task()['content']
        async def run(directory):
            runtime = QQRuntime(QQConfig(enabled=True,account_id='12345',owner_id='67890',
                assistant_id='role',store_path=str(Path(directory)/'qq.db')),
                model=Model(),transport=Transport(),now=lambda:base.NOW.timestamp())
            try:
                runtime.activate()
                query = f'把明天{title}#{future}的耗时改成45分钟'
                turn = runtime.planning.turn(query,'future-duration')
                data = await turn.call('planning_read',{'scope':'all'})
                self.assertIn(future,{row['id'] for row in data['all_occurrences']})
                result = await turn.call('planning_change',dict(action='duration',occurrence_id=future,
                    minutes=45,scope='current',instruction=query))
                self.assertTrue(result['saved'],result)
                self.assertEqual(self.row(future)['planned_minutes'],45)
                self.assertEqual(result['applied_scope'],'current')
                for oid,row in unchanged.items():
                    self.assertEqual(self.row(oid),row)
                query = f'把明天{title}#{future}安排到08:00开始'
                turn = runtime.planning.turn(query,'future-reschedule')
                await turn.call('planning_read',{'scope':'all'})
                start = '2026-10-17T08:00:00+08:00'
                end = '2026-10-17T08:45:00+08:00'
                result = await turn.call('planning_change',dict(action='reschedule',occurrence_id=future,
                    start_at=start,end_at=end,instruction=query))
                self.assertTrue(result['saved'],result)
                selected = self.row(future)
                self.assertEqual(datetime.fromisoformat(selected['est_start']),datetime.fromisoformat(start))
                self.assertEqual(datetime.fromisoformat(selected['est_end']),datetime.fromisoformat(end))
                for oid,row in unchanged.items():
                    self.assertEqual(self.row(oid),row)
                self.assertEqual(self.task()['estimated_minutes'],template)
            finally:
                await runtime.stop()
        with tempfile.TemporaryDirectory() as directory:
            asyncio.run(run(directory))

    def test_migration_replays_without_replacing_base_or_reinterpreting_old_data(self):
        path=Path(__file__).resolve().parents[1]/'supabase/migrations/20261029010000_planning_qq_time_provenance.sql'
        self.conn.execute(path.read_text(encoding='utf-8'))
        self.assertIsNone(self.row()['user_est_start_at'])

    def test_hollow_constraint_sources_keep_derived_inner_endpoints_automatic(self):
        self.task_id=self.helper.task(True)
        self.occ_id,end=self.helper.occurrence(self.task_id,hollow=True)
        self.save(self.payload({'window_start_tod':'08:00','window_end_tod':'08:20'}))
        first,last=self.row(),self.row(end)
        self.assertEqual(first['user_est_start_at'],first['est_start'])
        self.assertIsNone(first['user_est_end_at'])
        self.assertIsNone(last['user_est_start_at'])
        self.assertEqual(last['user_est_end_at'],last['est_end'])

    def test_qq_tool_loop_updates_real_current_and_template_then_reports_receipt(self):
        import asyncio
        import json
        import tempfile
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        from gateway.qqbot import QQRuntime
        from gateway.qqbot_config import QQConfig
        from gateway.qqbot_model import QQModel
        from gateway.qqbot_stickers import StickerCatalog
        from tests.test_qqbot import Transport, event

        title=presentation.serialize_occurrence(self.row(),self.task(),base.NOW)['content']
        query=f'把{title}的预计耗时改成45分钟'
        calls=[]
        oid=self.occ_id
        class Client:
            async def post(self,url,**kwargs):
                calls.append(kwargs['json'])
                if len(calls)==1:
                    name,args='planning_read',{}
                elif len(calls)==2:
                    name,args='planning_change',{'action':'duration','occurrence_id':oid,'minutes':45,'instruction':query}
                else:
                    return SimpleNamespace(status_code=200,json=lambda:{'choices':[{'message':{'content':json.dumps({'send':True,'text':'预计耗时已保存为45分钟','sticker_ids':[]})}}]})
                return SimpleNamespace(status_code=200,json=lambda:{'choices':[{'message':{'content':None,
                    'tool_calls':[{'id':f'tool-{len(calls)}','type':'function','function':{'name':name,'arguments':json.dumps(args)}}]}}]})

        async def run(directory):
            config=QQConfig(enabled=True,account_id='12345',owner_id='67890',assistant_id='role',debounce_seconds=0,
                store_path=str(Path(directory)/'qq.db'))
            transport=Transport()
            model=QQModel(Client(),config,StickerCatalog(),context_builder=Mock(return_value=''))
            runtime=QQRuntime(config,model=model,transport=transport,now=lambda:base.NOW.timestamp())
            try:
                runtime.activate()
                await runtime.ingest(event(1,query))
                await runtime.reply_once()
                await runtime.send_once()
                self.assertEqual(self.row()['planned_minutes'],45)
                self.assertEqual(self.task()['estimated_minutes'],45)
                self.assertEqual(len(transport.sent),1)
                self.assertIn('45',transport.sent[0][0]['data']['text'])
                self.assertEqual(runtime.store.counts(),{'confirmed':1})
            finally:
                await runtime.stop()

        with tempfile.TemporaryDirectory() as directory, patch('gateway.qqbot_model.model_config.resolve',
                return_value=SimpleNamespace(model='test-model',base_url='https://example.invalid',api_key='synthetic')):
            asyncio.run(run(directory))
