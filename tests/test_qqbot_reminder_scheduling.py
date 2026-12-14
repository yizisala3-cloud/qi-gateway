"""Mixed reminder scheduling through real scan loops, SQLite and send receipts."""
import asyncio
import copy
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import threading
import time
import unittest
from unittest.mock import AsyncMock, patch

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_planning import schedule_hash
from gateway.qqbot_reminders import iso
from tests.test_qqbot import Clock, Transport
from tests.test_qqbot_planning import occurrence


class ReminderSchedulingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.clock, self.transport = Clock(), Transport()
        self.model = SimpleNamespace(generate=AsyncMock(return_value={
            'send': True, 'text': '独立提醒生成完成', 'sticker_ids': []}))
        config = QQConfig(enabled=True, account_id='12345', owner_id='67890',
            assistant_id='scheduling', planning_enabled=True,
            store_path=str(Path(directory.name) / 'qq.db'))
        self.runtime = QQRuntime(config, model=self.model, transport=self.transport, now=self.clock)
        self.runtime.activate()
        self.addCleanup(self.runtime.store.close)
        self.rows = {}
        for target, callback in (
                ('today_board', lambda: dict(progress=copy.deepcopy(list(self.rows.values())), attention=[])),
                ('get_occurrence', lambda oid: copy.deepcopy(self.rows[oid])),
                ('list_occurrences', lambda **kwargs: copy.deepcopy(list(self.rows.values())))):
            mocker = patch('gateway.planning.' + target, side_effect=callback)
            mocker.start()
            self.addCleanup(mocker.stop)
        self.started, self.release, self.cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()
        self.allow_planning, self.scanned = asyncio.Event(), asyncio.Event()
        original_scan = self.runtime.planning.scan

        async def planning_scan():
            await self.allow_planning.wait()
            await original_scan()
            self.scanned.set()

        mocker = patch.object(self.runtime.planning, 'scan', side_effect=planning_scan)
        mocker.start()
        self.addCleanup(mocker.stop)
        self.addAsyncCleanup(self.stop_tasks)

    async def stop_tasks(self):
        for task in self.runtime.tasks:
            task.cancel()
        await asyncio.gather(*self.runtime.tasks, return_exceptions=True)

    def save_reminder(self, offset=60):
        row = self.runtime.reminders.store.save(
            dict(content='独立事项', at=iso(self.runtime.now()+offset), repeat='once'),
            'scheduling-create-' + str(offset), self.runtime.now())['reminder']
        return row

    def advance(self, seconds):
        self.clock.advance(seconds)
        self.runtime.store.acquire(self.runtime.owner, self.runtime.now())

    def add_planning(self, kind, age=50):
        identity = len(self.rows)+1
        now = self.runtime.now()
        row = occurrence(now-age if kind == 'start' else now-1800-age)
        row.update(id=identity, task_id=identity*10)
        row['user_est_start_at'] = row['est_start'] if kind == 'start' else None
        row['user_est_end_at'] = row['est_end'] if kind == 'end' else None
        preference = self.runtime.planning.preferences.save(row['task_id'],
            dict(start=kind == 'start', end=kind == 'end', version=0), now-3600)
        self.rows[identity] = row
        if kind == 'followup':
            event = dict(key='followup-' + str(identity), occurrence_id=identity,
                task_id=row['task_id'], kind=kind, due=now-age, expires=now-age+60,
                hard=False, advance=0, incoming=0, confirmed_time=True,
                schedule_hash=schedule_hash(row), preference_version=preference['version'])
            followups = self.runtime.planning.get('followups', {})
            followups[str(identity)] = event
            self.runtime.planning.put('followups', followups)
        return row

    def start_tasks(self, *, sender=True):
        self.runtime.tasks.append(asyncio.create_task(self.runtime._planning_loop()))
        if sender:
            self.runtime.tasks.append(asyncio.create_task(self.runtime._send_loop()))

    def records(self, kind):
        return [dict(row) for row in self.runtime.store.conn.execute(
            'SELECT * FROM outbox WHERE kind=?', (kind,))]

    async def wait_for(self, condition, timeout=2):
        async with asyncio.timeout(timeout):
            while not condition():
                await asyncio.sleep(0.01)

    async def blocked_model(self, *args, **kwargs):
        self.started.set()
        try:
            await self.release.wait()
        except asyncio.CancelledError:
            self.cancelled.set()
            raise
        return dict(send=True, text='独立提醒生成完成', sticker_ids=[])

    async def mixed_cycle(self, kinds, *, busy=False, realtime=False, unknown=False):
        self.save_reminder()
        self.advance(60)
        if realtime:
            anchor, base = time.monotonic(), self.clock()
            self.runtime.now = lambda: base+time.monotonic()-anchor
        for kind in kinds:
            self.add_planning(kind, age=59 if realtime else 50)
        if unknown:
            self.transport.result = ('unknown', None, 'timeout')
        if busy:
            await self.runtime.generate_lock.acquire()
            original_queue = self.runtime.reminders._queue

            async def observed_queue(event):
                self.started.set()
                return await original_queue(event)

            mocker = patch.object(self.runtime.reminders, '_queue', side_effect=observed_queue)
            mocker.start()
            self.addCleanup(mocker.stop)
        else:
            self.model.generate.side_effect = self.blocked_model
        self.start_tasks()
        try:
            await asyncio.wait_for(self.started.wait(), 2)
            self.allow_planning.set()
            status = 'unknown' if unknown else 'confirmed'
            await self.wait_for(lambda: len(self.records('planning')) == len(kinds)
                and all(row['status'] == status for row in self.records('planning')),
                timeout=0.9 if realtime else 2)
            self.assertEqual(self.records('reminder'), [])
            self.assertTrue(self.runtime.generate_lock.locked())
            for row in self.records('planning'):
                context = json.loads(row['planning_context'])
                self.assertEqual(row['expires'], context['due']+60)
            if realtime:
                await asyncio.sleep(1.3)
            else:
                self.advance(12)
        finally:
            if busy and self.runtime.generate_lock.locked():
                self.runtime.generate_lock.release()
            self.release.set()
        await self.wait_for(lambda: len(self.records('reminder')) == 1
            and self.records('reminder')[0]['status'] == status)
        # A later scan cannot replay already confirmed or unknown events.
        self.runtime.planning.next_scan = 0
        await self.runtime.planning.scan()
        await self.runtime.reminders.scan()
        await self.runtime.send_once()
        self.assertEqual(len(self.transport.sent), len(kinds)+1)

    async def test_slow_independent_generation_preserves_start_grace(self):
        await self.mixed_cycle(['start'])

    async def test_slow_independent_generation_preserves_end_grace(self):
        await self.mixed_cycle(['end'])

    async def test_slow_independent_generation_preserves_followup_grace(self):
        await self.mixed_cycle(['followup'])

    async def test_busy_shared_lock_delivers_mixed_start_end_and_followup(self):
        await self.mixed_cycle(['start', 'end', 'followup'], busy=True)

    async def test_unknown_mixed_receipts_are_not_replayed(self):
        await self.mixed_cycle(['start', 'end', 'followup'], unknown=True)

    async def test_real_elapsed_generation_exceeds_grace_without_losing_notification(self):
        await self.mixed_cycle(['start'], realtime=True)

    async def test_later_due_planning_is_scanned_while_independent_generation_is_still_running(self):
        self.save_reminder()
        self.advance(60)
        self.model.generate.side_effect = self.blocked_model
        self.allow_planning.set()
        self.start_tasks()
        await asyncio.wait_for(self.started.wait(), 2)
        await asyncio.wait_for(self.scanned.wait(), 2)
        self.advance(12)
        self.add_planning('start')
        await self.wait_for(lambda: self.records('planning')
            and self.records('planning')[0]['status'] == 'confirmed')
        self.assertEqual(self.records('reminder'), [])
        self.assertFalse(self.release.is_set())

    async def test_expired_planning_is_not_backfilled(self):
        self.save_reminder()
        self.advance(60)
        self.add_planning('start', age=60)
        self.model.generate.side_effect = self.blocked_model
        self.start_tasks()
        await asyncio.wait_for(self.started.wait(), 2)
        self.allow_planning.set()
        await asyncio.wait_for(self.scanned.wait(), 2)
        self.assertEqual(self.records('planning'), [])
        self.release.set()
        await self.wait_for(lambda: self.records('reminder')
            and self.records('reminder')[0]['status'] == 'confirmed')
        self.assertEqual(len(self.transport.sent), 1)

    async def test_independent_reminder_falls_back_while_planning_model_is_busy(self):
        self.add_planning('start', age=0)
        self.model.generate.side_effect = self.blocked_model
        self.allow_planning.set()
        with patch('gateway.qqbot_reminders.GENERATION_SECONDS', 0.03), \
                self.assertLogs('gateway.qqbot.reminders', level='ERROR'):
            self.start_tasks()
            await asyncio.wait_for(self.started.wait(), 2)
            self.save_reminder(offset=1)
            self.advance(1)
            await self.wait_for(lambda: self.records('reminder')
                and self.records('reminder')[0]['status'] == 'confirmed')
        self.assertEqual(self.records('reminder')[0]['summary'], '提醒你：独立事项')
        self.assertEqual(self.records('planning'), [])
        self.assertFalse(self.release.is_set())
        self.model.generate.assert_awaited_once()

    async def test_cancelled_independent_generation_cannot_send_old_version(self):
        row = self.save_reminder()
        self.advance(60)
        self.add_planning('start')
        self.model.generate.side_effect = self.blocked_model
        self.start_tasks()
        await asyncio.wait_for(self.started.wait(), 2)
        self.allow_planning.set()
        await self.wait_for(lambda: self.records('planning')
            and self.records('planning')[0]['status'] == 'confirmed')
        self.runtime.reminders.store.save(dict(id=row['id'], version=row['version'], action='cancel'),
            'cancel-during-generation', self.runtime.now())
        self.release.set()
        await self.wait_for(lambda: not self.runtime.reminders.scan_lock.locked())
        self.assertEqual(self.records('reminder'), [])
        self.assertEqual(len(self.transport.sent), 1)

    async def check_scan_failure_isolation(self, kind):
        self.save_reminder()
        self.advance(60)
        self.add_planning('start')
        self.allow_planning.set()
        service = self.runtime.reminders if kind == 'reminder' else self.runtime.planning
        original = service.scan
        calls = 0

        async def flaky_scan():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise OSError('temporary scan failure')
            await original()

        with patch.object(service, 'scan', side_effect=flaky_scan), \
                self.assertLogs('gateway.qqbot', level='ERROR') as logs:
            self.start_tasks()
            other = 'planning' if kind == 'reminder' else 'reminder'
            await self.wait_for(lambda: self.records(other)
                and self.records(other)[0]['status'] == 'confirmed')
            await self.wait_for(lambda: len(self.transport.sent) == 2)
        self.assertGreaterEqual(calls, 2)
        self.assertIn('temporary scan failure', '\n'.join(logs.output))

    async def test_independent_scan_failure_does_not_stop_planning_and_retries(self):
        await self.check_scan_failure_isolation('reminder')

    async def test_planning_scan_failure_does_not_stop_independent_and_retries(self):
        await self.check_scan_failure_isolation('planning')

    async def test_runtime_stop_awaits_children_and_cancels_model(self):
        self.save_reminder()
        self.advance(60)
        self.model.generate.side_effect = self.blocked_model
        self.allow_planning.set()
        self.start_tasks()
        await asyncio.wait_for(self.started.wait(), 2)
        await asyncio.wait_for(self.runtime.stop(), 2)
        self.assertTrue(self.cancelled.is_set())
        self.assertTrue(all(task.done() for task in self.runtime.tasks))
        self.assertFalse(self.runtime.generate_lock.locked())
        self.assertFalse(self.runtime.reminders.scan_lock.locked())

    async def test_scheduler_cancellation_waits_for_threaded_scan_before_returning(self):
        entered, release, finished = threading.Event(), threading.Event(), threading.Event()

        def slow_scan():
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test did not release threaded scan')
            finished.set()
            return []

        with patch.object(self.runtime.reminders, '_scan', side_effect=slow_scan):
            self.allow_planning.set()
            self.start_tasks(sender=False)
            await self.wait_for(entered.is_set)
            scheduler = self.runtime.tasks[0]
            scheduler.cancel()
            try:
                await asyncio.sleep(0.02)
                self.assertFalse(scheduler.done())
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(scheduler, 2)
        self.assertTrue(finished.is_set())
        self.assertFalse(self.runtime.reminders.scan_lock.locked())
        self.model.generate.assert_not_awaited()
