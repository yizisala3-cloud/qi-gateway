"""Replay #68/#69 native browser intent through real services and disposable SQL."""
import os
import unittest
from unittest import mock

from gateway import planning_detail_edit as detail
from tests import test_planning_note_latency_pgserver as base
from tests.test_planning_note_latency_frontend import run_editor_browser


class NoteDraftReminderTests(unittest.TestCase):
    setUpClass = classmethod(base.NoteLatencyPostgresTests.setUpClass.__func__)
    tearDownClass = classmethod(base.NoteLatencyPostgresTests.tearDownClass.__func__)
    _query = classmethod(base.NoteLatencyPostgresTests._query.__func__)
    setUp = base.NoteLatencyPostgresTests.setUp
    row = base.NoteLatencyPostgresTests.row
    task = base.NoteLatencyPostgresTests.task
    completed_history = base.NoteLatencyPostgresTests.completed_history

    def check_browser_and_database(self, part, minimum_cases):
        with mock.patch.dict(os.environ, {'NOTE_STATE_PART': part}):
            result = run_editor_browser('planning_note_draft_reminder.browser.cjs', minimum_cases=minimum_cases)
        historical_id = self.completed_history('2026-10-15')
        historical = self.row(historical_id)
        future_id = self.helper.occurrence(self.task_id, '2026-10-17')[0]
        for observation in result['observations']:
            with self.subTest(scenario=observation['scenario']):
                remote, expected = observation['remote'], observation['expected']
                self.conn.execute('update planning_task set note=%s,content=%s,estimated_minutes=30,'
                    'window_start_tod=null,window_end_tod=null,alarm_start=%s,alarm_end=%s,timer_minutes=%s where id=%s',
                    (remote.get('note', 'old note'), 'Review task', remote['alarm_start'], remote['alarm_end'], remote['timer_minutes'], self.task_id))
                payloads = {}
                for request in observation['requests']:
                    if request['method'] != 'POST' or request['outcome'] in (409, 422):
                        continue
                    service = base.notes if request['path'].endswith('/note') else detail
                    if request['key'] not in payloads:
                        ctx = service.get_context(self.task_id, self.occ_id, base.NOW)
                        payloads[request['key']] = {'occurrence_id': self.occ_id, 'token': ctx['token'],
                            'changes': request['body']['changes']}
                    # An unknown response may already have committed. Replay its exact identity and token.
                    service.command(self.task_id, payloads[request['key']], idempotency_key=request['key'], now=base.NOW)
                task = self.task()
                for key, value in expected.items():
                    actual = task[key]
                    if key in ('estimated_minutes', 'timer_minutes') and value is not None:
                        value = int(value)
                    if key.startswith('window_') and actual is not None:
                        actual = str(actual)[:5]
                    self.assertEqual(actual, value, key)
                self.assertEqual(self.row()['note'], expected['note'])
                self.assertEqual(self.row(future_id)['note'], expected['note'])
                self.assertEqual(self.row(historical_id), historical)

    def test_conflicted_drafts_and_unknown_identity_survive_preload_detach(self):
        self.check_browser_and_database('drafts409', 20)

    def test_validation_rejected_drafts_survive_preload_detach(self):
        self.check_browser_and_database('drafts422', 18)

    def test_remote_boolean_reminders_remain_when_only_note_changes(self):
        self.check_browser_and_database('remindersBoolean', 12)

    def test_remote_timer_and_explicit_local_reminder_intent_remain_distinct(self):
        self.check_browser_and_database('remindersTimerAndLocal', 15)

    def test_inherited_intent_survives_matching_visible_values(self):
        self.check_browser_and_database('inheritedVisible', 4)
