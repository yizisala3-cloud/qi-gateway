"""Note latency and concurrency through real services and disposable PostgreSQL."""
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import db, planning_notes as notes, planning_runtime as runtime
from gateway.planning_api import planning_api_routes
from tests import test_planning_optimization_pgserver as base
from tests.support.planning_goal_sql import GoalSqlClient, GoalSqlQuery

NOW = base.NOW


class TraceQuery(GoalSqlQuery):
    def execute(self):
        self.client.calls.append(self.table + ':' + self.operation)
        return super().execute()


class TraceClient(GoalSqlClient):
    def __init__(self, conn):
        super().__init__(conn)
        self.calls = []

    def table(self, name):
        return TraceQuery(self, name)

    def rpc(self, name, params):
        query = super().rpc(name, params)

        def execute():
            self.calls.append(name)
            return query.execute()
        return SimpleNamespace(execute=execute)


class NoteLatencyPostgresTests(unittest.TestCase):
    setUpClass = classmethod(base.OptimizationPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(base.OptimizationPostgresTests.tearDownClass.__func__)
    _query = classmethod(base.OptimizationPostgresTests._query.__func__)
    row = base.OptimizationPostgresTests.row
    task = base.OptimizationPostgresTests.task
    completed_history = base.OptimizationPostgresTests.completed_history

    def setUp(self):
        base.OptimizationPostgresTests.setUp(self)
        self.client = TraceClient(self.conn)
        for patch in (mock.patch.object(runtime, 'get_client', return_value=self.client),
                      mock.patch.object(db, 'get_client', return_value=self.client)):
            patch.start()
            self.addCleanup(patch.stop)

    def context(self, oid=None, now=NOW):
        return notes.get_context(self.task_id, oid or self.occ_id, now)

    def payload(self, value='new note', ctx=None):
        ctx = ctx or self.context()
        return {'occurrence_id': ctx['occurrence_id'], 'token': ctx['token'], 'changes': {'note': value}}

    def save(self, payload, key=None, now=NOW):
        return notes.command(self.task_id, payload, idempotency_key=key or str(uuid4()), now=now)

    def test_daily_and_settled_weekly_open_and_save_each_use_one_roundtrip(self):
        for kind in ('daily', 'weekly'):
            with self.subTest(kind=kind):
                if kind == 'weekly':
                    self.conn.execute("update planning_task set task_type='weekly',refresh_mode='fixed_weekday',"
                                      "weekdays=array[5],refresh_generated_through='2026-10-16' where id=%s", (self.task_id,))
                before = self.task(), self.row()
                self.client.calls.clear()
                ctx = self.context()
                self.assertEqual(self.client.calls, ['planning_note_read'])
                self.assertEqual((self.task(), self.row()), before, 'settled note reads perform no writes')
                self.client.calls.clear()
                result = self.save(self.payload(kind, ctx))
                self.assertEqual(self.client.calls, ['planning_note_command'])
                self.assertEqual(result['task']['note'], kind)
                self.assertEqual(self.row()['note'], kind)

    def test_snapshot_function_is_read_only_and_privileges_are_service_only(self):
        with self.conn.transaction():
            self.conn.execute('set transaction read only')
            self.context()
        for role in ('anon', 'authenticated'):
            for signature in ('planning_note_read(bigint,bigint)',
                'planning_note_command(bigint,bigint,text,timestamptz,text,uuid,jsonb,timestamptz)'):
                self.assertFalse(self.conn.execute('select has_function_privilege(%s,%s,\'execute\')',
                                                   (role, signature)).fetchone()[0])

    def test_snapshot_token_survives_database_session_timezone_changes(self):
        ctx = self.context()
        self.conn.execute("set timezone='America/Los_Angeles'")
        try:
            result = self.save(self.payload('timezone-independent snapshot', ctx))
            self.assertEqual(result['task']['note'], 'timezone-independent snapshot')
        finally:
            self.conn.execute("set timezone='Asia/Shanghai'")

    def test_database_lock_on_another_task_does_not_block_note_command(self):
        from tests.test_planning_phase1r_pgserver_integration import psycopg
        payload = self.payload()
        other_id = self.helper.task()
        with psycopg.connect(self.server.get_uri(), autocommit=True) as other:
            with other.transaction(), ThreadPoolExecutor(max_workers=1) as pool:
                other.execute('select id from planning_task where id=%s for update', (other_id,))
                result = pool.submit(self.save, payload).result(timeout=2)
        self.assertEqual(result['task']['note'], 'new note')

    def test_hollow_note_commit_covers_both_open_phases_and_closed_once_rejects(self):
        self.task_id = self.helper.task(True)
        ids = self.helper.occurrence(self.task_id, hollow=True)
        self.occ_id = ids[0]
        result = self.save(self.payload('both phases'))
        self.assertEqual(len(result['occurrences']), 2)
        for oid in ids:
            self.assertEqual(self.row(oid)['note'], 'both phases')
        self.conn.execute('delete from planning_occurrence where task_id=%s', (self.task_id,))
        self.conn.execute("update planning_task set is_hollow=false,task_type='once',refresh_mode='none',target_date=null where id=%s", (self.task_id,))
        notes.generation.generate_task(self.task_id, NOW)
        self.occ_id = self.conn.execute('select id from planning_occurrence where task_id=%s', (self.task_id,)).fetchone()[0]
        self.conn.execute("update planning_occurrence set status='completed',closed_at=%s,handled_at=%s where id=%s", (NOW,NOW,self.occ_id))
        with self.assertRaises(notes.common.PlanningError):
            self.save(self.payload('no historical overwrite'))
        self.assertEqual(self.row()['note'], 'both phases')

    def test_open_and_save_do_not_wait_for_unrelated_process_maintenance_lock(self):
        with ThreadPoolExecutor(max_workers=1) as pool:
            with runtime._maintenance_lock:
                ctx = pool.submit(self.context).result(timeout=2)
                result = pool.submit(self.save, self.payload('independent', ctx)).result(timeout=2)
        self.assertEqual(result['task']['note'], 'independent')

    def test_command_keeps_history_and_updates_all_open_future_notes(self):
        history = self.completed_history('2026-10-15')
        before = self.row(history)
        future = self.helper.occurrence(self.task_id, '2026-10-17')[0]
        for value in ('  长备注🙂\r\n' * 1000, ''):
            result = self.save(self.payload(value))
            expected = value.replace('\r\n', '\n').strip() or None
            self.assertEqual(result['task']['note'], expected)
            self.assertEqual(self.row()['note'], expected)
            self.assertEqual(self.row(future)['note'], expected)
            self.assertEqual(self.row(history), before)
        self.assertIsNone(self.conn.execute('select requested_at from planning_recompute_state').fetchone()[0])

    def test_lost_response_replays_after_expiry_and_later_edit_without_overwrite(self):
        payload, key = self.payload('first'), str(uuid4())
        self.save(payload, key)
        self.save(self.payload('newer'))
        self.client.calls.clear()
        result = self.save(payload, key, NOW + timedelta(days=2))
        self.assertTrue(result['replayed'])
        self.assertEqual(self.client.calls, ['planning_note_command'])
        self.assertEqual(self.task()['note'], 'newer')
        with self.assertRaises(notes.common.PlanningError):
            self.save({**payload, 'changes': {'note': 'different intent'}}, key)

    def test_concurrent_execution_or_settings_change_rejects_with_no_note_write(self):
        for change in ('execution', 'settings'):
            with self.subTest(change=change):
                payload = self.payload('must not save')
                if change == 'execution':
                    self.conn.execute("update planning_occurrence set status='partial',partial_at=%s where id=%s", (NOW, self.occ_id))
                else:
                    self.conn.execute("insert into app_settings(key,value) values ('planning.daily_refresh_enabled','false') "
                                      "on conflict(key) do update set value=excluded.value")
                with self.assertRaises(notes.common.ConcurrencyRejected):
                    self.save(payload)
                self.assertIsNone(self.task()['note'])

    def test_expired_or_tampered_context_cannot_write(self):
        payload = self.payload()
        self.client.calls.clear()
        with self.assertRaises(notes.common.ConcurrencyRejected):
            self.save({**payload, 'token': payload['token'][:-1] + ('0' if payload['token'][-1] != '0' else '1')})
        self.assertEqual(self.client.calls, [])
        with self.assertRaises(notes.common.ConcurrencyRejected):
            self.save(payload, now=NOW + timedelta(days=1))
        self.assertIsNone(self.task()['note'])

    def test_late_database_failure_rolls_back_note_open_snapshots_and_receipt(self):
        self.conn.execute("create function reject_note_latency() returns trigger language plpgsql as $$ "
                          "begin raise exception 'injected late receipt failure'; end $$")
        self.conn.execute('create trigger reject_note_latency before insert on planning_detail_edit_request '
                          'for each row execute function reject_note_latency()')
        try:
            with self.assertRaises(Exception):
                self.save(self.payload('rollback'))
            self.assertIsNone(self.task()['note'])
            self.assertIsNone(self.row()['note'])
            self.assertEqual(self.conn.execute('select count(*) from planning_detail_edit_request').fetchone()[0], 0)
        finally:
            self.conn.execute('drop trigger reject_note_latency on planning_detail_edit_request; drop function reject_note_latency()')

    def test_same_task_database_conflict_is_serialized_and_rechecked_after_wait(self):
        from tests.test_planning_phase1r_pgserver_integration import psycopg
        payload = self.payload('stale writer')
        ready = threading.Event()

        def other_connection():
            with psycopg.connect(self.server.get_uri(), autocommit=True) as conn:
                client = TraceClient(conn)
                ready.set()
                return notes._rpc(client, 'planning_note_command', {
                    'p_task_id': self.task_id, 'p_occurrence_id': self.occ_id,
                    'p_snapshot': notes._verify(payload['token'], self.task_id, self.occ_id)['snapshot'],
                    'p_valid_before': notes._verify(payload['token'], self.task_id, self.occ_id)['before'],
                    'p_note': 'stale writer', 'p_request_key': str(uuid4()),
                    'p_intent': {'task_id': self.task_id, **payload}, 'p_now': NOW.isoformat(),
                })
        with ThreadPoolExecutor(max_workers=1) as pool:
            with self.conn.transaction():
                self.conn.execute('select id from planning_task where id=%s for update', (self.task_id,))
                future = pool.submit(other_connection)
                self.assertTrue(ready.wait(2))
                self.conn.execute("update planning_task set note='winner' where id=%s", (self.task_id,))
            with self.assertRaises(notes.common.ConcurrencyRejected):
                future.result(timeout=3)
        self.assertEqual(self.task()['note'], 'winner')

    def test_fixed_expiry_is_settled_before_note_snapshot_and_history_stays_unchanged(self):
        task = notes.tasks.create_task({'content': 'weekly expiry', 'note': 'old history',
            'task_type': 'weekly', 'weekdays': [4], 'estimated_minutes': 30}, NOW-timedelta(days=7))
        self.task_id = task['id']
        self.occ_id = self.conn.execute('select min(id) from planning_occurrence where task_id=%s',
                                        (self.task_id,)).fetchone()[0]
        ctx = self.context()
        self.assertEqual(self.row()['status'], 'timeout')
        self.save(self.payload('future note', ctx))
        self.assertEqual(self.row()['note'], 'old history')
        self.assertEqual(self.task()['note'], 'future note')

    def test_http_auth_validation_and_once_generation_guard(self):
        http = TestClient(Starlette(routes=list(planning_api_routes)), raise_server_exceptions=False)
        self.addCleanup(http.close)
        url = f'/admin/api/planning/tasks/{self.task_id}/note'
        headers = {'Authorization': 'Bearer optimization-local', 'Idempotency-Key': str(uuid4())}
        self.assertEqual(http.get(url).status_code, 401)
        self.assertEqual(http.post(url, json={}).status_code, 401)
        self.assertEqual(http.get(url+'?occurrence_id=0', headers=headers).status_code, 400)
        self.assertEqual(http.post(url, headers=headers, json={'changes': {'content': 'no'}}).status_code, 400)
        self.conn.execute('delete from planning_occurrence where task_id=%s', (self.task_id,))
        self.conn.execute("update planning_task set task_type='once',refresh_mode='none',target_date=null where id=%s", (self.task_id,))
        ctx = http.get(url, headers=headers).json()
        notes.generation.generate_task(self.task_id, NOW)
        response = http.post(url, headers=headers, json=self.payload('must reject newly generated once', ctx))
        self.assertEqual(response.status_code, 409, response.text)
        self.assertIsNone(self.task()['note'])
