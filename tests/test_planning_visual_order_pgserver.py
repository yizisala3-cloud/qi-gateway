"""10.26: real transactions for replacement, history and parked start."""
import unittest
from datetime import datetime, timedelta
from unittest import mock
from uuid import uuid4
from concurrent.futures import ThreadPoolExecutor, TimeoutError

from gateway import db, planning, planning_commands, planning_generation as generation
from gateway import planning_runtime as runtime
from gateway import planning_detail_edit as edit
from tests import test_planning_phase1r_pgserver_integration as chain
from tests import test_planning_goals_pgserver as goals
from tests.support.planning_goal_sql import GoalSqlClient

NOW = datetime.fromisoformat('2026-10-26T08:00:00+08:00')


class VisualOrderPostgresTests(unittest.TestCase):
    setUpClass = classmethod(chain.PlanningInvariantsOnPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(chain.PlanningInvariantsOnPostgresTests.tearDownClass.__func__)
    _query = classmethod(chain.PlanningInvariantsOnPostgresTests._query.__func__)

    def setUp(self):
        self.conn.execute("set timezone='Asia/Shanghai'")
        self.conn.execute('truncate planning_task,planning_occurrence,planning_occurrence_command_request,planning_reorder_request restart identity cascade')
        self.conn.execute("delete from app_settings where key like 'planning.%'")
        self.client = GoalSqlClient(self.conn)
        self.helper = goals.GoalPostgresTests()
        self.helper.conn, self.helper.client = self.conn, self.client
        for patch in (mock.patch.object(runtime, 'get_client', return_value=self.client),
                      mock.patch.object(db, 'get_client', return_value=self.client),
                      mock.patch.object(runtime, '_now', return_value=NOW)):
            patch.start()
            self.addCleanup(patch.stop)

    def row(self, occurrence_id):
        return self.conn.execute('select to_jsonb(o) from planning_occurrence o where id=%s', (occurrence_id,)).fetchone()[0]

    def task(self, **changes):
        task_id = self.helper.task(changes.pop('is_hollow', False))
        if changes:
            self.client.table('planning_task').update(changes).eq('id', task_id).execute()
        return runtime._fetch_task(self.client, task_id)

    def create_round(self, task, day, **kwargs):
        at = datetime.fromisoformat(day + 'T06:00:00+08:00')
        generation._create_occurrences(self.client, task, at.date(), at, due_at=at, **kwargs)
        return [row[0] for row in self.conn.execute('select id from planning_occurrence where task_id=%s and schedule_date=%s order by id', (task['id'], day))]

    def test_only_manual_parking_moves_to_attention_and_restore_returns(self):
        parked = self.task(is_parked=True)
        idle = self.task(task_type='idle', refresh_mode='none')
        a = self.create_round(parked, '2026-10-26')[0]
        b = self.create_round(idle, '2026-10-26')[0]
        board = planning.today_board(NOW)
        self.assertEqual([row['id'] for row in board['attention']], [a])
        self.assertEqual([row['id'] for row in board['progress']], [b])
        ctx = edit.get_context(parked['id'], a, NOW)
        edit.command(parked['id'], {'occurrence_id': a, 'token': ctx['token'], 'parked': False},
                                     idempotency_key=str(uuid4()), now=NOW)
        self.assertEqual({row['id'] for row in planning.today_board(NOW)['progress']}, {a, b})

    def test_new_round_closes_every_open_state_and_keeps_facts(self):
        for status in ('pending', 'deferred', 'in_progress', 'partial'):
            with self.subTest(status=status):
                task = self.task()
                old = self.create_round(task, '2026-10-25')[0]
                values = {'status': status, 'note': '保留备注'}
                if status in ('in_progress', 'partial'):
                    values.update(actual_start=(NOW-timedelta(days=1)).isoformat(), partial_note='已做一半')
                self.client.table('planning_occurrence').update(values).eq('id', old).execute()
                before = self.row(old)
                fresh = self.create_round(task, '2026-10-26')[0]
                after = self.row(old)
                self.assertEqual(after['status'], 'timeout')
                self.assertIsNotNone(after['superseded_at'])
                for field in ('note', 'actual_start', 'actual_end', 'partial_note', 'handled_at', 'actual_minutes'):
                    self.assertEqual(after[field], before[field])
                board = planning.today_board(NOW)
                self.assertIn(fresh, [r['id'] for r in board['progress']])
                self.assertNotIn(old, [r['id'] for key in ('progress','attention','done') for r in board[key]])
                self.assertIn(old, [r['id'] for r in planning.list_occurrences(now=NOW)])

    def test_rule_change_and_missing_expiry_close_when_successor_is_inserted(self):
        for kind, mode, fields in (('interval','fixed_interval',{'interval_days':3,'refresh_anchor_at':'2026-10-25T06:00:00+08:00'}),
                                   ('weekly','fixed_weekday',{'weekdays':[6]}),
                                   ('monthly','fixed_monthday',{'month_days':[25]})):
            with self.subTest(kind=kind):
                task = self.task(task_type=kind, refresh_mode=mode, **fields)
                old = self.create_round(task, '2026-10-25', fixed_expires_at=NOW+timedelta(days=3))[0]
                frozen = self.row(old)['fixed_expires_at']
                self.create_round(task, '2026-10-26')
                self.assertEqual(self.row(old)['status'], 'timeout')
                self.assertEqual(self.row(old)['fixed_expires_at'], frozen)
                self.assertEqual(self.row(old)['closed_at'], '2026-10-26T06:00:00+08:00')

    def test_insert_failure_rolls_back_supersession(self):
        task = self.task()
        old = self.create_round(task, '2026-10-25')[0]
        self.conn.execute("create function visual_reject_insert() returns trigger language plpgsql as $$ begin raise exception 'test insertion rejected'; end $$")
        self.conn.execute('create trigger zz_visual_reject after insert on planning_occurrence for each statement execute function visual_reject_insert()')
        try:
            with self.assertRaises(Exception):
                self.create_round(task, '2026-10-26')
            self.assertEqual(self.row(old)['status'], 'pending')
            self.assertIsNone(self.row(old)['superseded_at'])
        finally:
            self.conn.execute('drop trigger zz_visual_reject on planning_occurrence')
            self.conn.execute('drop function visual_reject_insert()')

    def test_hollow_partial_round_retires_both_stages_without_goal_credit(self):
        task = self.task(is_hollow=True)
        goal = self.helper.create()
        self.helper.link(goal, task['id'])
        old = self.create_round(task, '2026-10-25')
        planning_commands.occurrence_command(old[0], {'status':'completed','request_key':str(uuid4())}, NOW-timedelta(days=1))
        self.create_round(task, '2026-10-26')
        self.assertEqual([self.row(i)['status'] for i in old], ['completed','timeout'])
        self.assertTrue(all(self.row(i)['superseded_at'] for i in old))
        self.assertEqual(self.helper.get(goal)['executed_count'], 0)

    def test_parked_start_restores_atomically_and_same_key_replays(self):
        task = self.task(is_parked=True, is_hollow=True)
        ids = self.create_round(task, '2026-10-26')
        command = {'status':'in_progress','request_key':str(uuid4())}
        result = planning_commands.occurrence_command(ids[0], command, NOW)
        self.assertFalse(result['is_parked'])
        self.assertTrue(all(not self.row(i)['is_parked'] for i in ids))
        self.assertFalse(runtime._fetch_task(self.client, task['id'])['is_parked'])
        self.assertEqual(result['est_start'], NOW.isoformat())
        again = planning_commands.occurrence_command(ids[0], command, NOW+timedelta(minutes=1))
        self.assertTrue(again['replayed'])
        self.assertEqual(again['actual_start'], result['actual_start'])
        self.assertEqual({row['id'] for row in planning.today_board(NOW)['progress']}, set(ids))

    def test_rejected_start_preserves_parking_preference_and_round(self):
        task = self.task(is_parked=True)
        old = self.create_round(task, '2026-10-26')[0]
        self.conn.execute('update planning_occurrence set window_end_at=%s where id=%s', (NOW-timedelta(minutes=1), old))
        with self.assertRaises(planning.PlanningError):
            planning_commands.occurrence_command(old, {'status':'in_progress','request_key':str(uuid4())}, NOW)
        self.assertTrue(self.row(old)['is_parked'])
        self.assertEqual(self.row(old)['status'], 'pending')
        self.assertTrue(runtime._fetch_task(self.client, task['id'])['is_parked'])

    def test_late_start_failure_rolls_back_task_sibling_and_receipt(self):
        task = self.task(is_parked=True, is_hollow=True)
        ids = self.create_round(task, '2026-10-26')
        before = [self.row(i) for i in ids]
        self.conn.execute("create function visual_reject_start() returns trigger language plpgsql as $$ begin raise exception 'late start rejection'; end $$")
        self.conn.execute("create trigger zz_visual_reject_start after update on planning_occurrence for each row when (new.status='in_progress') execute function visual_reject_start()")
        try:
            with self.assertRaises(Exception):
                planning_commands.occurrence_command(ids[0], {'status':'in_progress','request_key':str(uuid4())}, NOW)
            self.assertEqual([self.row(i) for i in ids], before)
            self.assertTrue(runtime._fetch_task(self.client, task['id'])['is_parked'])
            self.assertEqual(self.conn.execute('select count(*) from planning_occurrence_command_request').fetchone()[0], 0)
        finally:
            self.conn.execute('drop trigger zz_visual_reject_start on planning_occurrence')
            self.conn.execute('drop function visual_reject_start()')

    def test_concurrent_start_cannot_revive_round_replaced_by_generation(self):
        task = self.task()
        old = self.create_round(task, '2026-10-25')[0]
        with chain.psycopg.connect(self.server.get_uri(), autocommit=True) as locker, \
             chain.psycopg.connect(self.server.get_uri(), autocommit=True) as runner, ThreadPoolExecutor(1) as pool:
            locker.execute('begin')
            locker.execute('select id from planning_task where id=%s for update', (task['id'],))
            future = pool.submit(lambda: GoalSqlClient(runner).rpc('planning_occurrence_command', {
                'p_occurrence_id':old,'p_status':'in_progress','p_request_key':str(uuid4()),
                'p_partial_note':None,'p_logged_seconds':None,'p_now':NOW.isoformat(),
            }).execute())
            try:
                with self.assertRaises(TimeoutError):
                    future.result(timeout=.15)
                generation._create_occurrences(GoalSqlClient(locker), task, NOW.date(), NOW,
                                               due_at=NOW.replace(hour=6))
            finally:
                locker.execute('commit')
            with self.assertRaises(Exception):
                future.result(timeout=5)
        self.assertEqual(self.row(old)['status'], 'timeout')
        self.assertIsNone(self.row(old)['actual_start'])

    def test_reorder_includes_hidden_parking_but_does_not_schedule_it(self):
        tasks = [self.task() for _ in range(2)] + [self.task(is_parked=True)]
        ids = [self.create_round(t, '2026-10-26')[0] for t in tasks]
        result = planning.save_order([ids[1],ids[0],ids[2]], NOW, request_key=str(uuid4()))
        self.assertEqual(result['saved'], 3)
        self.assertIsNone(self.row(ids[2])['est_start'])
        self.assertEqual([row['id'] for row in planning.today_board(NOW)['progress']], [ids[1],ids[0]])

    def test_migration_replay_hides_old_timeout_backlog_and_is_idempotent(self):
        task = self.task()
        old = self.create_round(task, '2026-10-25')[0]
        self.conn.execute("update planning_occurrence set status='timeout',closed_at=%s where id=%s", (NOW-timedelta(days=1), old))
        self.create_round(task, '2026-10-26')
        self.conn.execute('update planning_occurrence set superseded_at=null where id=%s', (old,))
        migration = (chain.MIGRATIONS_DIR/'20261026010000_planning_visual_order_and_supersession.sql').read_text(encoding='utf-8')
        self.conn.execute(migration)
        before = self.row(old)
        self.conn.execute(migration)
        self.assertEqual(self.row(old), before)
        self.assertEqual(planning.today_board(NOW)['attention'], [])
