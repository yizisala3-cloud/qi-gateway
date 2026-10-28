"""Compatibility starts must use task-first locks; deferred hollow bugs stay isolated."""
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from unittest import mock
from uuid import uuid4

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import planning, planning_commands, planning_occurrences as occurrences
from gateway import planning_generation as generation, planning_runtime as runtime
from gateway.config import cfg
from gateway.planning_api import planning_api_routes
from tests.test_planning_visual_order_pgserver import VisualOrderPostgresTests, NOW
from tests import test_planning_phase1r_pgserver_integration as chain
from tests.support.planning_goal_sql import GoalSqlClient


class CompatStartPostgresTests(unittest.TestCase):
    setUpClass = classmethod(VisualOrderPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(VisualOrderPostgresTests.tearDownClass.__func__)
    _query = classmethod(VisualOrderPostgresTests._query.__func__)
    setUp = VisualOrderPostgresTests.setUp
    row = VisualOrderPostgresTests.row
    task = VisualOrderPostgresTests.task
    create_round = VisualOrderPostgresTests.create_round

    def test_compatibility_start_and_status_lock_task_before_occurrence(self):
        for route in ('start', 'status', 'status_with_actual_time'):
            with self.subTest(route=route):
                task = self.task(is_parked=True)
                occurrence_id = self.create_round(task, '2026-10-26')[0]
                with chain.psycopg.connect(self.server.get_uri(), autocommit=True) as editor, \
                     chain.psycopg.connect(self.server.get_uri(), autocommit=True) as starter, ThreadPoolExecutor(1) as pool:
                    editor.execute("set statement_timeout='3s'")
                    starter.execute("set statement_timeout='5s'")
                    editor.execute('begin')
                    editor.execute('select id from planning_task where id=%s for update', (task['id'],))
                    with mock.patch.object(runtime, 'get_client', return_value=GoalSqlClient(starter)):
                        body = {'status':'in_progress', **({'actual_start':(NOW-timedelta(minutes=1)).isoformat()}
                                if route=='status_with_actual_time' else {})}
                        future = pool.submit(planning.start_occurrence, occurrence_id, NOW) if route=='start' else \
                            pool.submit(planning.set_occurrence_status, occurrence_id, body, NOW)
                        try:
                            deadline = time.monotonic()+3
                            while time.monotonic()<deadline:
                                activity = self.conn.execute('select wait_event_type from pg_stat_activity where pid=%s',
                                                             (starter.info.backend_pid,)).fetchone()
                                if activity and activity[0]=='Lock':
                                    break
                                time.sleep(.01)
                            else:
                                self.fail('start did not reach its task-lock wait')
                            # The old implementation deadlocked here because it
                            # already held this occurrence while awaiting task.
                            editor.execute('select id from planning_occurrence where task_id=%s order by id for update',
                                           (task['id'],))
                        finally:
                            editor.execute('rollback')
                        result = future.result(timeout=6)
                    self.assertEqual(result['status'],'in_progress')
                    self.assertFalse(result['is_parked'])

    def test_http_start_and_status_preserve_compatibility_contract(self):
        with mock.patch.object(cfg, 'GATEWAY_TOKEN', 'local-start-lock-test'):
            http = TestClient(Starlette(routes=list(planning_api_routes)))
            headers = {'Authorization':'Bearer local-start-lock-test'}
            for route in ('start','status'):
                with self.subTest(route=route):
                    task = self.task(is_parked=route=='start')
                    occurrence_id = self.create_round(task,'2026-10-26')[0]
                    body = {'status':'in_progress','est_start':(NOW+timedelta(hours=1)).isoformat(),
                            'actual_start':(NOW-timedelta(minutes=2)).isoformat()}
                    response = http.post(f'/admin/api/planning/occurrences/{occurrence_id}/{route}',
                                         headers=headers, **({'json':body} if route=='status' else {}))
                    self.assertEqual(response.status_code,200,response.text)
                    self.assertEqual(response.json()['id'],occurrence_id)
                    self.assertEqual(response.json()['status'],'in_progress')
                    self.assertFalse(response.json()['is_parked'])
                    if route=='status':
                        self.assertEqual(response.json()['est_start'],body['est_start'])
                        self.assertEqual(response.json()['actual_start'],body['actual_start'])

    def test_changed_execution_snapshot_rejects_without_overwriting_facts(self):
        task = self.task()
        occurrence_id = self.create_round(task,'2026-10-26')[0]
        commit = occurrences._commit_started_occurrence
        changed_start = (NOW-timedelta(minutes=5)).isoformat()
        def changed_before_commit(*args):
            self.conn.execute('update planning_occurrence set actual_start=%s where id=%s',(changed_start,occurrence_id))
            return commit(*args)
        with mock.patch.object(occurrences,'_commit_started_occurrence',side_effect=changed_before_commit):
            with self.assertRaises(planning.PlanningError) as caught:
                planning.start_occurrence(occurrence_id,NOW)
        self.assertEqual(caught.exception.status_code,409)
        self.assertEqual(self.row(occurrence_id)['status'],'pending')
        self.assertEqual(self.row(occurrence_id)['actual_start'],changed_start)

    def test_existing_phase_patch_rejection_rolls_back_guarded_start(self):
        task = self.task(is_hollow=True)
        target, sibling = self.create_round(task,'2026-10-26')
        planning.recompute_today(NOW)
        before = [self.row(i) for i in (target,sibling)]
        requested = datetime.fromisoformat(before[0]['est_start'])+timedelta(minutes=30)
        # The existing round RPC rejects actual_time_source in a combined
        # start + phase shift. Keep that hollow restriction deferred; wrapping
        # it in the new lock guard must not leave a half-started phase behind.
        with self.assertRaises(planning.PlanningError) as caught:
            planning.set_occurrence_status(target,{
                'status':'in_progress','est_start':requested.isoformat(),
            },NOW)
        self.assertEqual(caught.exception.status_code,503)
        self.assertEqual([self.row(i) for i in (target,sibling)],before)

    def test_compatibility_start_rolls_back_parking_if_late_write_fails(self):
        task = self.task(is_parked=True)
        occurrence_id = self.create_round(task,'2026-10-26')[0]
        before = self.row(occurrence_id)
        self.conn.execute("create function reject_compat_start() returns trigger language plpgsql as $$ begin raise exception 'late rejection'; end $$")
        self.conn.execute("create trigger zz_reject_compat_start after update on planning_occurrence for each row when(new.status='in_progress') execute function reject_compat_start()")
        try:
            with self.assertRaises(planning.PlanningError) as caught:
                planning.start_occurrence(occurrence_id,NOW)
            self.assertEqual(caught.exception.status_code,503)
            self.assertEqual(self.row(occurrence_id),before)
            self.assertTrue(runtime._fetch_task(self.client,task['id'])['is_parked'])
        finally:
            self.conn.execute('drop trigger zz_reject_compat_start on planning_occurrence')
            self.conn.execute('drop function reject_compat_start()')

    def test_non_hollow_refresh_modes_keep_single_expected_open_round(self):
        yesterday = NOW-timedelta(days=1)
        modes = [
            ('daily','daily',{}),
            ('interval','fixed_interval',{'interval_days':1,'refresh_anchor_at':yesterday.replace(hour=6).isoformat()}),
            ('weekly','fixed_weekday',{'weekdays':[yesterday.weekday(),NOW.weekday()]}),
            ('monthly','fixed_monthday',{'month_days':[yesterday.day,NOW.day]}),
            ('interval','after_completion',{'after_completion_minutes':30}),
            ('once','none',{}),('idle','none',{}),
        ]
        ids = []
        for kind, mode, fields in modes:
            task = self.task(task_type=kind,refresh_mode=mode,created_at=yesterday.isoformat(),**fields)
            self.create_round(task,yesterday.date().isoformat())
            ids.append((task['id'],mode))
        result = planning.run_maintenance(NOW)
        self.assertNotIn('errors',result['generation'],result)
        self.assertTrue(all('error' not in result[key] for key in ('timeouts','generation_recompute','auto_recompute')))
        self.assertEqual(self.conn.execute('select count(*) from planning_task where is_hollow').fetchone()[0],0)
        for task_id, mode in ids:
            with self.subTest(mode=mode):
                opened = self.conn.execute("select schedule_date,display_cycle_date from planning_occurrence where task_id=%s and status in ('pending','in_progress','deferred','partial')",(task_id,)).fetchall()
                self.assertEqual(len(opened),1)
                self.assertEqual(opened[0][1],NOW.date())
                self.assertEqual(opened[0][0], yesterday.date() if mode in ('none','after_completion') else NOW.date())

    def test_deferred_hollow_failure_does_not_block_ordinary_maintenance_and_actions(self):
        ordinary = [self.task() for _ in range(2)]
        for task in ordinary:
            self.create_round(task,'2026-10-25')
        hollow = self.task(is_hollow=True)
        old = self.create_round(hollow,'2026-10-25')
        planning_commands.occurrence_command(old[0],{'status':'completed','request_key':str(uuid4())},NOW-timedelta(days=1))
        before = [self.row(i) for i in old]
        result = planning.run_maintenance(NOW)
        # Deliberately retain #32-A's failure rather than hiding or fixing it.
        self.assertEqual([error['task_id'] for error in result['generation']['errors']],[hollow['id']])
        self.assertEqual([self.row(i) for i in old],before)
        self.assertTrue(all('error' not in result[key] for key in ('generation_recompute','timeouts','auto_recompute')))
        board = planning.today_board(NOW)
        self.assertEqual({row['task_id'] for row in board['progress']},{task['id'] for task in ordinary})
        ids = [row['id'] for row in board['progress']]
        self.assertEqual(planning.save_order(list(reversed(ids)),NOW,request_key=str(uuid4()))['saved'],2)
        goal = self.helper.create()
        self.helper.link(goal,ordinary[0]['id'])
        target = next(row['id'] for row in board['progress'] if row['task_id']==ordinary[0]['id'])
        self.assertEqual(planning.start_occurrence(target,NOW)['status'],'in_progress')
        planning_commands.occurrence_command(target,{'status':'completed','request_key':str(uuid4())},NOW+timedelta(minutes=30))
        self.assertEqual(self.helper.get(goal)['executed_count'],1)
