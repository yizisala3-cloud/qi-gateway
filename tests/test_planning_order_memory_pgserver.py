"""10.27 order memory: actual APIs, generation, transactions and isolated PG."""
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock
from uuid import uuid4

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway import db, planning, planning_generation as generation
from gateway import planning_runtime as runtime, planning_detail_edit as edit
from gateway.config import cfg
from gateway.planning_api import planning_api_routes
from tests import test_planning_phase1r_pgserver_integration as chain
from tests.support.planning_goal_sql import GoalSqlClient


NOW = datetime.fromisoformat('2026-10-27T08:00:00+08:00')
MIGRATION = Path(__file__).resolve().parents[1] / 'supabase/migrations/20261027020000_planning_order_memory.sql'


class OrderMemoryPostgresTests(unittest.TestCase):
    setUpClass = classmethod(chain.PlanningInvariantsOnPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(chain.PlanningInvariantsOnPostgresTests.tearDownClass.__func__)
    _query = classmethod(chain.PlanningInvariantsOnPostgresTests._query.__func__)

    def setUp(self):
        self.conn.execute('truncate planning_task,planning_occurrence,planning_reorder_request restart identity cascade')
        self.conn.execute("delete from app_settings where key like 'planning.%'")
        self.conn.execute('update planning_recompute_state set requested_at=null,reason=null,request_token=null')
        self.client = GoalSqlClient(self.conn)
        self.now = NOW
        self.tasks = {}
        for patch in (mock.patch.object(runtime, 'get_client', return_value=self.client),
                      mock.patch.object(db, 'get_client', return_value=self.client),
                      mock.patch.object(runtime, '_now', side_effect=lambda: self.now),
                      mock.patch.object(cfg, 'GATEWAY_TOKEN', 'order-memory-isolated')):
            patch.start()
            self.addCleanup(patch.stop)

    def task(self, label, **changes):
        task_id = self.conn.execute(chain.TASK_SQL).fetchone()[0]
        self.client.table('planning_task').update({'content': str(label), 'estimated_minutes': 5,
                                                 **changes}).eq('id', task_id).execute()
        self.tasks[label] = task_id
        return task_id

    def create_round(self, label, now=None):
        now = now or self.now
        task = runtime._fetch_task(self.client, self.tasks[label])
        generation._create_occurrences(self.client, task, now.date(), now, due_at=now,
                                       display_cycle_date=now.date())
        return self.conn.execute('select id from planning_occurrence where task_id=%s and schedule_date=%s order by id',
                                 (task['id'], now.date())).fetchall()

    def board(self):
        return planning.today_board(self.now)

    def labels(self):
        return [int(row['content']) for row in self.board()['progress']]

    def memory(self):
        return [(int(content), phase) for content, phase in self.conn.execute(
            'select t.content,m.phase from planning_order_memory m join planning_task t on t.id=m.task_id '
            'order by m.position,t.id,m.phase')]

    def snapshot(self):
        return {table: self.conn.execute('select to_jsonb(r) from ' + table + ' r order by to_jsonb(r)::text').fetchall()
                for table in ('planning_occurrence', 'planning_order_memory', 'planning_reorder_request',
                              'planning_recompute_state')}

    def save(self, labels, key=None):
        board = self.board()
        by_label = {int(row['content']): row['id'] for row in board['progress']}
        parked = sorted((row for row in board['attention'] if row['is_parked']
                         and row['status'] in planning.OPEN_STATUSES), key=lambda row: row['sort_order'])
        return planning.save_order([by_label[label] for label in labels] + [row['id'] for row in parked],
                                   self.now, request_key=key or str(uuid4()))

    def seed(self, labels=(9, 6, 4, 3, 1)):
        for label in sorted(labels):
            self.task(label)
            self.create_round(label)
        self.save(labels)

    def test_confirm_subset_after_weeks_preserves_absent_slots(self):
        self.seed()
        self.now += timedelta(days=1)
        for label in (3, 6):
            self.create_round(label)
        self.assertEqual(self.labels(), [6, 3])
        self.save([3, 6])
        self.assertEqual(self.memory(), [(n, '') for n in (9, 3, 4, 6, 1)])
        self.now += timedelta(weeks=3)
        for label in (1, 4, 6, 9, 3):
            self.create_round(label)
        self.assertEqual(self.labels(), [9, 3, 4, 6, 1])

    def test_new_entries_go_first_then_remember_dragged_middle_and_tail(self):
        self.seed()
        for label in (10, 11):
            self.task(label)
            self.create_round(label)
        self.assertEqual(self.labels(), [10, 11, 9, 6, 4, 3, 1])
        self.save([9, 10, 6, 4, 3, 1, 11])
        self.now += timedelta(days=1)
        for label in (11, 10, 1, 3, 4, 6, 9):
            self.create_round(label)
        self.assertEqual(self.labels(), [9, 10, 6, 4, 3, 1, 11])

    def test_mixed_new_round_and_unfinished_carry_uses_one_order(self):
        self.seed()
        self.now += timedelta(days=1)
        for label in (6, 1):
            task = runtime._fetch_task(self.client, self.tasks[label])
            generation._carry_open_rounds(self.client, task, self.now.date(), self.now)
        for label in (3, 9, 4):
            self.create_round(label)
        self.assertEqual(self.labels(), [9, 6, 4, 3, 1])

    def test_background_daily_generation_inherits_with_actual_service(self):
        self.seed()
        self.now += timedelta(days=1)
        result = generation.generate_due(self.now)
        self.assertNotIn('errors', result)
        self.assertEqual(result['created'], 5)
        self.assertEqual(self.labels(), [9, 6, 4, 3, 1])

    def test_precreated_future_cycle_receives_later_confirmation(self):
        self.seed()
        future = self.now + timedelta(days=7)
        for label in (1, 3, 4, 6, 9):
            task = runtime._fetch_task(self.client, self.tasks[label])
            generation._create_occurrences(self.client, task, future.date(), self.now,
                                           due_at=future, display_cycle_date=self.now.date())
        self.save([1, 3, 4, 6, 9])
        self.now = future
        self.assertEqual(self.labels(), [1, 3, 4, 6, 9])

    def test_actual_new_task_creation_puts_new_entry_first_and_recomputes(self):
        self.seed()
        created = planning.create_task({'content': '10', 'task_type': 'daily', 'estimated_minutes': 5}, self.now)
        self.assertEqual(self.board()['progress'][0]['task_id'], created['id'])
        self.assertEqual(self.labels(), [10, 9, 6, 4, 3, 1])
        self.assertTrue(all(row['est_start'] and row['est_end'] for row in self.board()['progress']))

    def test_no_confirmation_and_read_refresh_never_write_memory(self):
        for label in (1, 2, 3):
            self.task(label)
            self.create_round(label)
        before = self.snapshot()
        self.board()
        self.board()
        self.assertEqual(self.memory(), [])
        self.assertEqual(self.snapshot(), before)

    def test_refresh_models_keep_identity_and_order(self):
        modes = [('daily', 'daily', {}), ('interval', 'fixed_interval', {'interval_days': 2, 'refresh_anchor_at': NOW.isoformat()}),
                 ('weekly', 'fixed_weekday', {'weekdays': [1]}),
                 ('monthly', 'fixed_monthday', {'month_days': [27]}),
                 ('interval', 'after_completion', {'after_completion_minutes': 60})]
        for label, (kind, mode, fields) in enumerate(modes, 1):
            self.task(label, task_type=kind, refresh_mode=mode, **fields)
            self.create_round(label)
        self.save([5, 3, 1, 4, 2])
        self.now += timedelta(days=31)
        for label in (2, 4, 1, 3, 5):
            self.create_round(label)
        self.assertEqual(self.labels(), [5, 3, 1, 4, 2])

    def test_only_new_submission_prepends_without_dropping_old_memory(self):
        self.seed()
        self.now += timedelta(days=1)
        for label in (10, 11):
            self.task(label)
            self.create_round(label)
        self.save([11, 10])
        self.assertEqual(self.memory(), [(n, '') for n in (11, 10, 9, 6, 4, 3, 1)])

    def test_hidden_parked_rows_do_not_replace_remembered_slots(self):
        self.seed()
        row = next(row for row in self.board()['progress'] if row['task_id'] == self.tasks[4])
        context = edit.get_context(self.tasks[4], row['id'], self.now)
        edit.command(self.tasks[4], {'occurrence_id': row['id'], 'token': context['token'], 'parked': True},
                     idempotency_key=str(uuid4()), now=self.now)
        self.save([1, 3, 6, 9])
        self.assertEqual(self.memory(), [(n, '') for n in (1, 3, 4, 6, 9)])
        self.now += timedelta(days=1)
        for label in (4, 9, 6, 3, 1):
            self.create_round(label)
        self.assertEqual(self.labels(), [1, 3, 6, 9])
        self.assertEqual([row['task_id'] for row in self.board()['attention']], [self.tasks[4]])

    def test_disabled_recompute_remembers_without_changing_times(self):
        self.seed()
        self.conn.execute("insert into app_settings(key,value) values('planning.auto_recompute_enabled','false')")
        before = self.conn.execute('select id,est_start,est_end from planning_occurrence order by id').fetchall()
        self.assertFalse(self.save([1, 3, 4, 6, 9])['schedule_applied'])
        self.assertEqual(self.memory(), [(n, '') for n in (1, 3, 4, 6, 9)])
        self.assertEqual(before, self.conn.execute('select id,est_start,est_end from planning_occurrence order by id').fetchall())

    def test_old_request_replay_never_replaces_newer_memory(self):
        self.seed()
        key = str(uuid4())
        old = self.save([1, 3, 4, 6, 9], key)
        self.save([9, 6, 4, 3, 1])
        before = self.snapshot()
        self.assertEqual(self.save([1, 3, 4, 6, 9], key), {**old, 'replayed': True})
        self.assertEqual(self.snapshot(), before)

    def test_schedule_conflict_does_not_update_memory(self):
        self.seed()
        row_id = self.board()['progress'][-1]['id']
        self.client.table('planning_occurrence').update({
            'window_start_at': self.now.isoformat(),
            'window_end_at': (self.now + timedelta(minutes=5)).isoformat(),
        }).eq('id', row_id).execute()
        before = self.snapshot()
        with self.assertRaises(planning.PlanningError) as error:
            self.save([9, 6, 4, 3, 1])
        self.assertEqual(error.exception.code, 'schedule_conflict')
        self.assertEqual(self.snapshot(), before)

    def test_memory_write_failure_rolls_back_order_times_and_receipt(self):
        self.seed()
        before = self.snapshot()
        self.conn.execute("create function order_memory_reject() returns trigger language plpgsql as $$ "
                          "begin raise exception 'injected memory failure'; end $$")
        self.conn.execute('create trigger order_memory_reject before update on planning_order_memory '
                          'for each row execute function order_memory_reject()')
        try:
            with self.assertRaises(chain.psycopg.Error):
                self.save([1, 3, 4, 6, 9])
            self.assertEqual(self.snapshot(), before)
        finally:
            self.conn.execute('drop trigger order_memory_reject on planning_order_memory')
            self.conn.execute('drop function order_memory_reject()')

    def test_late_time_failure_rolls_back_already_written_memory(self):
        self.seed()
        before = self.snapshot()
        self.conn.execute("create function order_memory_time_reject() returns trigger language plpgsql as $$ "
                          "begin raise exception 'injected estimate failure'; end $$")
        self.conn.execute('create trigger order_memory_time_reject before update of est_start on planning_occurrence '
                          'for each row execute function order_memory_time_reject()')
        try:
            with self.assertRaises(chain.psycopg.Error):
                self.save([1, 3, 4, 6, 9])
            self.assertEqual(self.snapshot(), before)
        finally:
            self.conn.execute('drop trigger order_memory_time_reject on planning_occurrence')
            self.conn.execute('drop function order_memory_time_reject()')

    def test_inheritance_contention_rejects_without_wait_or_partial_insert(self):
        self.seed()
        self.task(10)
        before = self.snapshot()
        with chain.psycopg.connect(self.server.get_uri(), autocommit=True) as blocker:
            with blocker.transaction():
                blocker.execute('lock table planning_order_memory in exclusive mode')
                started = time.monotonic()
                with self.assertRaises(chain.psycopg.Error) as error:
                    self.create_round(10)
                self.assertEqual(error.exception.sqlstate, 'PC001')
                self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(self.snapshot(), before)
        self.create_round(10)
        self.assertEqual(self.labels(), [10, 9, 6, 4, 3, 1])

    def test_migration_replay_preserves_user_order(self):
        self.seed()
        before = self.snapshot()
        self.conn.execute(MIGRATION.read_text(encoding='utf-8'))
        self.assertEqual(self.snapshot(), before)

    def test_same_title_is_new_identity_and_rename_retains_old_identity(self):
        self.seed()
        self.client.table('planning_task').update({'content': '90'}).eq('id', self.tasks[9]).execute()
        self.task(99, content='6')
        self.create_round(99)
        rows = self.board()['progress']
        self.assertEqual(rows[0]['task_id'], self.tasks[99])
        self.now += timedelta(days=1)
        for label in (1, 3, 4, 6, 9):
            self.create_round(label)
        self.assertEqual(self.labels(), [90, 6, 4, 3, 1])

    def test_closed_history_and_time_facts_are_not_reordered(self):
        self.seed()
        row = self.board()['progress'][0]
        self.client.table('planning_occurrence').update({
            'status': 'completed', 'closed_at': self.now.isoformat(), 'handled_at': self.now.isoformat(),
            'actual_start': (self.now - timedelta(minutes=5)).isoformat(), 'actual_end': self.now.isoformat(),
        }).eq('id', row['id']).execute()
        history = self.conn.execute('select to_jsonb(o) from planning_occurrence o where id=%s', (row['id'],)).fetchone()[0]
        times = self.conn.execute('select id,est_start,est_end from planning_occurrence order by id').fetchall()
        self.task(10)
        self.create_round(10)
        self.assertEqual(history, self.conn.execute('select to_jsonb(o) from planning_occurrence o where id=%s', (row['id'],)).fetchone()[0])
        self.assertEqual(times, self.conn.execute('select id,est_start,est_end from planning_occurrence where id<=%s order by id',
                                                (max(r[0] for r in times),)).fetchall())

    def test_http_confirm_refresh_and_next_cycle_use_existing_contract(self):
        for label in (1, 2, 3):
            self.task(label)
            self.create_round(label)
        with TestClient(Starlette(routes=list(planning_api_routes))) as http:
            headers = {'Authorization': 'Bearer order-memory-isolated'}
            board = http.get('/admin/api/planning/today', headers=headers)
            self.assertEqual(board.status_code, 200, board.text)
            rows = board.json()['progress']
            response = http.post('/admin/api/planning/reorder', headers=headers, json={
                'order': [row['id'] for row in reversed(rows)], 'request_key': str(uuid4()),
                'expected_order': [{field: row[field] for field in ('id','sort_order','status','is_parked')} for row in rows],
            })
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(self.memory(), [(3, ''), (2, ''), (1, '')])
            self.now += timedelta(days=1)
            generation.generate_due(self.now)
            refreshed = http.get('/admin/api/planning/today', headers=headers)
            self.assertEqual([row['task_id'] for row in refreshed.json()['progress']],
                             [self.tasks[n] for n in (3, 2, 1)])

    def test_service_role_can_confirm_and_generate_but_public_cannot_read_memory(self):
        self.seed()
        self.conn.execute('grant select,insert,update on planning_task,planning_occurrence,app_settings,planning_recompute_state to service_role')
        self.conn.execute('grant usage on all sequences in schema public to service_role')
        self.conn.execute('set role service_role')
        try:
            self.save([1, 3, 4, 6, 9])
            self.now += timedelta(days=1)
            self.create_round(9)
            self.assertEqual(self.labels(), [9])
        finally:
            self.conn.execute('reset role')
        for role in ('anon', 'authenticated'):
            self.conn.execute('set role ' + role)
            try:
                with self.assertRaises(chain.psycopg.errors.InsufficientPrivilege):
                    self.conn.execute('select * from planning_order_memory')
            finally:
                self.conn.execute('reset role')

    def test_hollow_stages_keep_separate_slots_and_dependency_on_next_round(self):
        self.task(1, is_hollow=True, hollow_start_minutes=5, hollow_wait_minutes=10, hollow_end_minutes=5)
        self.task(2)
        self.create_round(1)
        self.create_round(2)
        rows = self.board()['progress']
        start = next(row['id'] for row in rows if row['phase'] == 'start')
        end = next(row['id'] for row in rows if row['phase'] == 'end')
        other = next(row['id'] for row in rows if row['task_id'] == self.tasks[2])
        planning.save_order([other, start, end], self.now, request_key=str(uuid4()))
        self.assertEqual(self.memory(), [(2, ''), (1, 'start'), (1, 'end')])
        self.client.table('planning_occurrence').update({'status': 'completed', 'closed_at': self.now.isoformat(),
                                                       'handled_at': self.now.isoformat()}).eq('id', start).execute()
        planning.save_order([end, other], self.now, request_key=str(uuid4()))
        self.assertEqual(self.memory(), [(1, 'end'), (1, 'start'), (2, '')])
        self.now += timedelta(days=1)
        self.create_round(1)
        self.create_round(2)
        self.assertEqual([(row['task_id'], row['phase']) for row in self.board()['progress']],
                         [(self.tasks[1], 'start'), (self.tasks[1], 'end'), (self.tasks[2], None)])

    def test_existing_deferred_hollow_error_does_not_block_inheritance(self):
        self.seed((2, 1))
        self.task(3, is_hollow=True, hollow_start_minutes=5, hollow_wait_minutes=10, hollow_end_minutes=5)
        start, end = [row[0] for row in self.create_round(3)]
        self.client.table('planning_occurrence').update({'status': 'completed', 'closed_at': self.now.isoformat(),
                                                       'handled_at': self.now.isoformat()}).eq('id', start).execute()
        before = self.conn.execute('select to_jsonb(o) from planning_occurrence o where id=any(%s) order by id',
                                   ([start, end],)).fetchall()
        self.now += timedelta(days=1)
        result = planning.run_maintenance(self.now)
        self.assertEqual([error['task_id'] for error in result['generation']['errors']], [self.tasks[3]])
        self.assertEqual(self.labels(), [2, 1])
        self.assertEqual(before, self.conn.execute('select to_jsonb(o) from planning_occurrence o '
                                                 'where id=any(%s) order by id', ([start, end],)).fetchall())
        self.task(10)
        self.create_round(10)
        self.assertEqual(self.labels(), [10, 2, 1])
