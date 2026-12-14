"""72-hour presentation and eventual cleanup, using temporary real QQ ledgers."""
import asyncio
import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway.config import cfg
from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_reminder_api import reminder_routes
from gateway.qqbot_reminder_retention import HISTORY_SECONDS, cleanup_reminders
from gateway.qqbot_reminders import iso, overview, reminder_event
from gateway.qqbot_settings import QQSettings
from tests.test_qqbot import Clock, Transport, Model


class ReminderRetentionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.clock,self.transport=Clock(),Transport()
        self.config=QQConfig(enabled=True,account_id='12345',owner_id='67890',assistant_id='role',
            store_path=str(Path(self.tmp.name)/'qq.db'),planning_enabled=True)
        self.runtime=QQRuntime(self.config,now=self.clock,model=Model(),transport=self.transport)
        self.runtime.activate();self.addCleanup(self.runtime.store.close)
        self.store=self.runtime.reminders.store
        mocked=patch('gateway.planning.list_occurrences',return_value=[])
        mocked.start();self.addCleanup(mocked.stop)

    def seed(self,key,repeat='once',offset=60):
        return self.store.save(dict(content=key,at=iso(self.clock()+offset),repeat=repeat),key,self.clock())['reminder']

    async def deliver(self,row):
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan();await self.runtime.send_once();await self.runtime.reminders.scan()

    async def test_completed_is_archived_and_deleted_exactly_at_72_hours_in_all_local_snapshots(self):
        row=self.seed('finished-reminder')
        await self.deliver(row)
        due=row['next_at']
        result=overview(self.store,self.clock())
        self.assertEqual(result['plans'],[])
        self.assertEqual(len(result['history']),1)
        self.clock.value=due+HISTORY_SECONDS-0.001
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(len(self.store.plans()),1)
        self.assertEqual(len(overview(self.store,self.clock())['history']),1)
        self.clock.value+=0.001
        # Read filtering wins even before the write-side cleanup runs.
        self.assertEqual(overview(self.store,self.clock())['history'],[])
        self.assertEqual(len(self.store.plans()),1)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.plans(),[])
        self.assertEqual(self.store.history(),[])
        self.assertEqual(self.runtime.store.conn.execute("SELECT count(*) FROM outbox WHERE kind='reminder'").fetchone()[0],0)
        self.assertEqual(self.store.conn.execute('SELECT count(*) FROM reminder_operations').fetchone()[0],0)
        self.assertTrue(self.store.conn.execute('SELECT key_hash FROM reminder_expired_operations').fetchone())

    async def test_repeat_and_paused_future_plans_survive_while_old_receipts_are_removed(self):
        daily=self.seed('daily-reminder',repeat='daily')
        await self.deliver(daily)
        paused=self.seed('paused-reminder',repeat='weekly',offset=40*86400)
        self.store.save(dict(id=paused['id'],version=paused['version'],action='pause'),'pause-remaining',self.clock())
        self.clock.advance(HISTORY_SECONDS+1)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.history(),[])
        self.assertEqual(self.store.plan(daily['id'])['state'],'active')
        self.assertEqual(self.store.plan(paused['id'])['state'],'paused')
        self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan()
        self.assertGreater(self.store.plan(daily['id'])['next_at'],self.clock())

    async def test_cancel_uses_cancellation_time_and_keeps_snapshot_after_reusing_plan(self):
        row=self.seed('cancelled-reminder',repeat='weekly',offset=30*86400)
        cancelled=self.store.save(dict(id=row['id'],version=row['version'],action='cancel'),'cancel-old-plan',self.clock())['reminder']
        ended=self.clock()
        result=overview(self.store,self.clock())
        self.assertEqual(result['plans'],[])
        self.assertEqual(result['history'][0]['status'],'cancelled')
        changed=self.store.save(dict(id=row['id'],version=cancelled['version'],content='new-current-content',
            at=iso(self.clock()+31*86400),repeat='daily'),'reuse-cancelled-plan',self.clock())['reminder']
        self.assertEqual(overview(self.store,self.clock())['history'][0]['content'],'cancelled-reminder')
        terminal=self.seed('cancel-without-reuse',repeat='weekly',offset=40*86400)
        self.store.save(dict(id=terminal['id'],version=terminal['version'],action='cancel'),'cancel-second-rule',self.clock())
        self.clock.value=ended+HISTORY_SECONDS
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.history(),[])
        self.assertEqual(self.store.plan(changed['id'])['state'],'active')
        with self.assertRaises(ValueError):self.store.plan(terminal['id'])

    async def test_old_pending_receipt_reconciles_then_cannot_resurrect_after_purge(self):
        row=self.seed('late-receipt')
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan();await self.runtime.send_once()
        event=reminder_event(row,row['next_at'])
        self.clock.advance(HISTORY_SECONDS)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.plans(),[])
        self.assertEqual(self.store.history(),[])
        self.assertEqual(self.runtime.planning.get('reminder_reference'),None)
        self.runtime.planning.put('reminder_receipt:late',dict(event=event,status='confirmed',at=event['due']))
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.history(),[])
        self.assertIsNone(self.runtime.planning.get('reminder_receipt:late'))

    async def test_offline_cleanup_preserves_live_submission_then_eventually_removes_expired_data(self):
        row=self.seed('inflight-reminder')
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan()
        claimed=self.runtime.store.claim_send(self.clock(),owner=self.runtime.owner)
        self.assertIsNotNone(claimed)
        self.clock.advance(120)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.plan(row['id'])['state'],'active')
        self.clock.advance(HISTORY_SECONDS)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.plans(),[])
        self.assertEqual(self.runtime.store.conn.execute('SELECT count(*) FROM outbox').fetchone()[0],0)

    async def test_read_api_filters_expired_history_before_maintenance_including_main_ledger(self):
        row=self.seed('api-old-reminder')
        await self.deliver(row)
        self.clock.advance(HISTORY_SECONDS)
        self.assertEqual(len(self.store.history()),1)
        app=Starlette(routes=reminder_routes)
        app.state.qqbot_settings=SimpleNamespace(read_error=None,flags={'enabled':False},runtime=None,config=lambda _:self.config)
        with patch.object(cfg,'GATEWAY_TOKEN','retention-local'),patch('gateway.qqbot_reminder_api.time.time',return_value=self.clock()),TestClient(app) as client:
            result=client.get('/admin/api/qqbot/reminders',headers={'Authorization':'Bearer retention-local'})
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(result.json()['history'],[])
        self.assertEqual(result.json()['plans'],[])
        self.assertEqual(len(self.store.history()),1)  # Filtering did not depend on a successful delete.

    async def test_expired_idempotency_payload_is_erased_and_old_retry_cannot_create_duplicate(self):
        row=self.seed('long-lived-plan',repeat='daily',offset=30*86400)
        self.clock.advance(HISTORY_SECONDS)
        cleanup_reminders(self.config,self.clock())
        with self.assertRaisesRegex(ValueError,'操作标识已过期'):
            self.store.save(dict(content=row['content'],at=row['at'],repeat='daily'),'long-lived-plan',self.clock())
        self.assertEqual(len(self.store.plans()),1)

    async def test_maintenance_runs_with_master_disabled_and_retries_failures(self):
        row=self.seed('disabled-maintenance')
        await self.deliver(row)
        self.clock.advance(HISTORY_SECONDS)
        env=dict(QQBOT_ENABLED='false',QQBOT_TOKEN='x'*32,QQBOT_ACCOUNT_ID='12345',QQBOT_OWNER_ID='67890',
            QQBOT_ASSISTANT_ID='role',QQBOT_STORE_PATH=self.config.store_path)
        manager=QQSettings(Starlette(),None,env=env,path=Path(self.tmp.name)/'settings.json')
        self.addAsyncCleanup(manager.shutdown)
        with patch('gateway.qqbot_settings.time.time',return_value=self.clock()):
            await manager.startup()
            self.assertIsNotNone(manager.retention_task)
            with patch('gateway.qqbot_reminder_retention.cleanup_reminders',side_effect=OSError('locked database')):
                with self.assertRaises(OSError):
                    await manager.cleanup_reminders(self.clock())
            await manager.cleanup_reminders(self.clock())
        self.assertIsNone(manager.runtime)
        self.assertEqual(self.store.plans(),[])
        self.assertEqual(self.store.history(),[])

    async def test_expired_queue_archives_offline_without_waiting_for_72_hours(self):
        row=self.seed('queued-offline')
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan()
        self.clock.advance(60)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.store.plan(row['id'])['state'],'completed')
        self.assertEqual(overview(self.store,self.clock())['plans'],[])
        self.assertEqual(overview(self.store,self.clock())['history'][0]['status'],'missed')
        self.assertEqual(self.transport.sent,[])

    async def test_cleanup_is_identity_scoped_and_preserves_chat_and_preferences(self):
        row=self.seed('scope-completed')
        await self.deliver(row)
        self.runtime.planning.preferences.save(10,dict(start=True,end=False,version=0),self.clock())
        self.runtime.store.queue('ordinary-chat','reply',[], 'chat-preserved',self.clock(),self.clock()+30*86400)
        chat=[tuple(row) for row in self.runtime.store.conn.execute('SELECT * FROM history')]
        self.clock.advance(HISTORY_SECONDS)
        with self.assertRaisesRegex(ValueError,'身份不匹配'):
            cleanup_reminders(replace(self.config,owner_id='99999'),self.clock())
        self.assertEqual(len(self.store.plans()),1)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.runtime.store.conn.execute("SELECT summary FROM outbox WHERE kind='reply'").fetchone()[0],'chat-preserved')
        self.assertEqual([tuple(row) for row in self.runtime.store.conn.execute('SELECT * FROM history')],chat)
        self.assertTrue(self.runtime.planning.preferences.get(10)['start'])

    async def test_periodic_worker_retries_cleanup_failure_while_qq_is_off(self):
        row=self.seed('worker-retry')
        await self.deliver(row);self.clock.advance(HISTORY_SECONDS)
        env=dict(QQBOT_ENABLED='false',QQBOT_TOKEN='x'*32,QQBOT_ACCOUNT_ID='12345',QQBOT_OWNER_ID='67890',
            QQBOT_ASSISTANT_ID='role',QQBOT_STORE_PATH=self.config.store_path)
        manager=QQSettings(Starlette(),None,env=env,path=Path(self.tmp.name)/'worker-settings.json')
        self.addAsyncCleanup(manager.shutdown)
        done=asyncio.Event();loop=asyncio.get_running_loop();attempts=[]
        def flaky(config,now):
            attempts.append(now)
            if len(attempts)==1:raise OSError('temporary cleanup failure')
            cleanup_reminders(config,now)
            loop.call_soon_threadsafe(done.set)
        with patch('gateway.qqbot_settings.time.time',return_value=self.clock()), \
                patch('gateway.qqbot_reminder_retention.cleanup_reminders',side_effect=flaky):
            with self.assertLogs('gateway.qqbot.settings',level='ERROR'):
                manager.retention_task=asyncio.create_task(manager._retention_loop(0.001))
                await asyncio.wait_for(done.wait(),3)
            await manager.shutdown()
        self.assertGreaterEqual(len(attempts),2)
        self.assertEqual(self.store.plans(),[])
        self.assertEqual(self.store.history(),[])
