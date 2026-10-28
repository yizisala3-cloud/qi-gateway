"""Replay real browser intent through current services and disposable PostgreSQL."""
import unittest

from gateway import planning_detail_edit as detail
from tests import test_planning_note_latency_pgserver as base
from tests.test_planning_note_latency_frontend import run_editor_browser


class NoteReviewFixTests(unittest.TestCase):
    setUpClass = classmethod(base.NoteLatencyPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(base.NoteLatencyPostgresTests.tearDownClass.__func__)
    _query = classmethod(base.NoteLatencyPostgresTests._query.__func__)
    setUp = base.NoteLatencyPostgresTests.setUp
    row = base.NoteLatencyPostgresTests.row
    task = base.NoteLatencyPostgresTests.task
    completed_history = base.NoteLatencyPostgresTests.completed_history

    def test_late_read_drafts_and_initial_failure_recovery_through_real_database(self):
        result = run_editor_browser('planning_note_review_fixes.browser.cjs', minimum_cases=27)
        historical_id = self.completed_history('2026-10-15')
        historical = self.row(historical_id)
        future_id = self.helper.occurrence(self.task_id, '2026-10-17')[0]
        for observation in result['observations']:
            with self.subTest(scenario=observation['scenario']):
                remote = 'remote newer note' if 'remote newer note' in observation['scenario'] \
                    or observation['scenario'] == 'changed reminder with untouched stale note' else 'old note'
                if '-> null' in observation['scenario']:
                    remote = None
                self.conn.execute('update planning_task set note=%s,content=%s,estimated_minutes=30,'
                    'window_start_tod=null,window_end_tod=null,alarm_start=false,alarm_end=false,timer_minutes=null where id=%s',
                    (remote, 'Synthetic task', self.task_id))
                for request in observation['requests']:
                    if request['method'] != 'POST':
                        continue
                    service = base.notes if request['path'].endswith('/note') else detail
                    ctx = service.get_context(self.task_id, self.occ_id, base.NOW)
                    service.command(self.task_id, {'occurrence_id': self.occ_id, 'token': ctx['token'],
                        'changes': request['body']['changes']}, idempotency_key=request['key'], now=base.NOW)
                self.assertEqual(self.task()['note'], observation['expectedNote'])
                self.assertEqual(self.row()['note'], observation['expectedNote'])
                self.assertEqual(self.row(future_id)['note'], observation['expectedNote'])
                self.assertEqual(self.row(historical_id), historical)
                if observation['scenario'] == 'changed reminder with untouched stale note':
                    self.assertTrue(self.task()['alarm_start'])
