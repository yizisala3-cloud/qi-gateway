"""Offline receipt replay shares the sender's transaction without starting QQ."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway.config import cfg
from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_planning_state import preference_identity
from gateway.qqbot_reminder_api import reminder_routes
from gateway.qqbot_reminder_retention import HISTORY_SECONDS, cleanup_reminders
from gateway.qqbot_reminders import ReminderStore, iso
from gateway.qqbot_settings import QQSettings
from gateway.qqbot_transport import NotSubmitted
from tests.test_qqbot import Clock, Transport, Model


class OfflineReminderJournalTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.clock,self.transport=Clock(),Transport()
        self.config=QQConfig(enabled=True,account_id='12345',owner_id='67890',assistant_id='role',
            store_path=str(Path(self.tmp.name)/'qq.db'),planning_enabled=True)
        self.runtime=QQRuntime(self.config,now=self.clock,model=Model(),transport=self.transport)
        self.runtime.activate();self.addAsyncCleanup(self.runtime.stop)
        self.store=self.runtime.reminders.store
        lookup=patch('gateway.planning.list_occurrences',return_value=[])
        lookup.start();self.addCleanup(lookup.stop)

    async def journal(self,outcome,*,release_fault=True):
        row=self.store.save(dict(content='journal-'+outcome,at=iso(self.clock()+60),repeat='once'),
            'journal-create-'+outcome,self.clock())['reminder']
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan()
        if outcome=='queued':self.transport.error=NotSubmitted('not submitted')
        else:self.transport.result=(outcome,'known-provider' if outcome=='confirmed' else None,'provider-failure' if outcome=='failed' else None)
        self.runtime.store.conn.execute("""CREATE TRIGGER block_journal_commit BEFORE UPDATE OF status ON outbox
            WHEN OLD.status='in_flight' AND NEW.status<>'in_flight'
            BEGIN SELECT RAISE(ABORT,'temporary journal commit failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):await self.runtime.send_once()
        self.assertEqual(self.runtime.store.conn.execute('SELECT count(*) FROM send_receipts').fetchone()[0],1)
        await self.runtime.stop()
        if release_fault:self.drop_main_trigger()
        return row

    def drop_main_trigger(self):
        with closing(sqlite3.connect(self.config.store_path)) as connection:
            connection.execute('DROP TRIGGER block_journal_commit');connection.commit()

    def read_main(self,query):
        with closing(sqlite3.connect(self.config.store_path)) as connection:
            return connection.execute(query).fetchall()

    def read_sidecar(self):
        store=ReminderStore(self.config.store_path+'.planning',preference_identity(self.config))
        try:return store.plans(),store.history()
        finally:store.close()

    def manager(self):
        env=dict(QQBOT_ENABLED='false',QQBOT_TOKEN='x'*32,QQBOT_ACCOUNT_ID='12345',QQBOT_OWNER_ID='67890',
            QQBOT_ASSISTANT_ID='role',QQBOT_STORE_PATH=self.config.store_path)
        def no_runtime(*args):raise AssertionError('Offline reconciliation started QQ')
        manager=QQSettings(Starlette(),None,env=env,path=Path(self.tmp.name)/'switches.json',runtime_factory=no_runtime)
        self.addAsyncCleanup(manager.shutdown)
        return manager

    async def final_outcome(self,outcome):
        row=await self.journal(outcome)
        self.clock.advance(120)
        first=self.manager();await first.cleanup_reminders(self.clock());await first.shutdown()
        second=self.manager()
        for _ in range(2):await second.cleanup_reminders(self.clock())
        self.assertIsNone(second.runtime)
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[(outcome,)])
        self.assertEqual(self.read_main('SELECT count(*) FROM send_receipts'),[(0,)])
        plans,history=self.read_sidecar()
        self.assertEqual(plans[0]['state'],'completed')
        self.assertEqual([item['status'] for item in history],[outcome])
        counter_rows=self.read_main("SELECT value FROM planning_meta WHERE key='counter'")
        counter=json.loads(counter_rows[0][0]) if counter_rows else {'count':0}
        self.assertEqual(counter['count'],1 if outcome in {'confirmed','unknown'} else 0)
        chat=self.read_main('SELECT content FROM history')
        self.assertEqual(len(chat),1 if outcome=='confirmed' else 0)
        app=Starlette(routes=reminder_routes);app.state.qqbot_settings=second
        with patch.object(cfg,'GATEWAY_TOKEN','journal-local'),patch('gateway.qqbot_reminder_api.time.time',return_value=self.clock()),TestClient(app) as client:
            result=client.get('/admin/api/qqbot/reminders',headers={'Authorization':'Bearer journal-local'})
        self.assertEqual(result.status_code,200,result.text)
        self.assertEqual(result.json()['plans'],[])
        self.assertEqual([event['status'] for event in result.json()['history']],[outcome])
        fresh_transport=Transport()
        restarted=QQRuntime(self.config,now=self.clock,model=Model(),transport=fresh_transport)
        self.addAsyncCleanup(restarted.stop);restarted.activate()
        await restarted.reminders.scan();await restarted.send_once()
        self.assertEqual(fresh_transport.sent,[])
        self.assertEqual(len(self.transport.sent),1)
        self.clock.value=row['next_at']+HISTORY_SECONDS
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_sidecar(),([],[]))

    async def test_confirmed_journal_survives_disabled_manager_restart(self):
        await self.final_outcome('confirmed')

    async def test_unknown_journal_survives_disabled_manager_restart_without_resend(self):
        await self.final_outcome('unknown')

    async def test_failed_journal_is_archived_without_counting_as_sent(self):
        await self.final_outcome('failed')

    async def test_not_submitted_journal_returns_to_queue_only_within_grace(self):
        await self.journal('queued')
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[('queued',)])
        self.assertEqual(self.read_main('SELECT count(*) FROM send_receipts'),[(0,)])
        plans,history=self.read_sidecar()
        self.assertEqual(plans[0]['state'],'active');self.assertEqual(history,[])
        self.assertEqual(len(self.transport.sent),1)

    async def test_not_submitted_journal_after_grace_is_missed_without_resend(self):
        await self.journal('queued');self.clock.advance(120)
        cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status,error FROM outbox'),[('failed','expired')])
        plans,history=self.read_sidecar()
        self.assertEqual(plans[0]['state'],'completed');self.assertEqual([row['status'] for row in history],['missed'])
        self.assertEqual(len(self.transport.sent),1)

    async def test_main_commit_failure_keeps_journal_then_retries_exactly_once(self):
        await self.journal('confirmed',release_fault=False)
        with self.assertRaises(sqlite3.IntegrityError):cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[('in_flight',)])
        self.assertEqual(self.read_main('SELECT count(*) FROM send_receipts'),[(1,)])
        self.drop_main_trigger()
        cleanup_reminders(self.config,self.clock());cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[('confirmed',)])
        self.assertEqual(len(self.read_main('SELECT content FROM history')),1)
        self.assertEqual(json.loads(self.read_main("SELECT value FROM planning_meta WHERE key='counter'")[0][0])['count'],1)

    async def test_sidecar_commit_failure_keeps_main_receipt_for_retry(self):
        await self.journal('unknown')
        with closing(sqlite3.connect(self.config.store_path+'.planning')) as connection:
            connection.execute("CREATE TRIGGER block_sidecar_receipt BEFORE INSERT ON reminder_history BEGIN SELECT RAISE(ABORT,'sidecar unavailable'); END")
            connection.commit()
        with self.assertRaises(sqlite3.IntegrityError):cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[('unknown',)])
        self.assertEqual(self.read_main('SELECT count(*) FROM send_receipts'),[(0,)])
        self.assertEqual(self.read_main("SELECT count(*) FROM planning_meta WHERE key GLOB 'reminder_receipt:*'"),[(1,)])
        with closing(sqlite3.connect(self.config.store_path+'.planning')) as connection:
            connection.execute('DROP TRIGGER block_sidecar_receipt');connection.commit()
        cleanup_reminders(self.config,self.clock());cleanup_reminders(self.config,self.clock())
        self.assertEqual([row['status'] for row in self.read_sidecar()[1]],['unknown'])
        self.assertEqual(json.loads(self.read_main("SELECT value FROM planning_meta WHERE key='counter'")[0][0])['count'],1)

    async def test_unjournaled_inflight_and_unrelated_chat_journal_are_not_recovered(self):
        row=self.store.save(dict(content='live-submission',at=iso(self.clock()+60),repeat='once'),'live-submission',self.clock())['reminder']
        self.clock.value=row['next_at'];self.runtime.store.acquire(self.runtime.owner,self.clock())
        await self.runtime.reminders.scan()
        self.runtime.store.claim_send(self.clock(),owner=self.runtime.owner)
        self.runtime.store.queue('ordinary-reply','reply',[],'unrelated-chat',self.clock(),self.clock()+3600)
        chat=self.runtime.store.claim_send(self.clock(),owner=self.runtime.owner)
        self.runtime.store.conn.execute("CREATE TRIGGER block_chat_commit BEFORE UPDATE OF status ON outbox WHEN OLD.kind='reply' BEGIN SELECT RAISE(ABORT,'hold chat'); END")
        with self.assertRaises(sqlite3.IntegrityError):self.runtime.store.finish_send(chat['id'],'confirmed',self.clock())
        self.runtime.store.conn.execute('DROP TRIGGER block_chat_commit')
        self.clock.advance(120);cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.read_main('SELECT status FROM outbox ORDER BY id'),[('in_flight',),('in_flight',)])
        self.assertEqual(self.read_main('SELECT count(*) FROM send_receipts'),[(1,)])
        self.assertEqual(self.store.plan(row['id'])['state'],'active')
        self.assertEqual(self.store.history(),[])

    async def test_planning_journal_reconciles_followup_budget_once(self):
        context=dict(key='followup-journal',occurrence_id=1,task_id=10,kind='followup',incoming=3,due=self.clock(),expires=self.clock()+60,hard=False)
        self.runtime.planning.put('followups',{'1':context})
        self.runtime.store.queue(context['key'],'planning',[],'followup',self.clock(),self.clock()+60,planning_context=context)
        task=self.runtime.store.claim_send(self.clock(),owner=self.runtime.owner)
        self.runtime.store.conn.execute("CREATE TRIGGER block_planning_commit BEFORE UPDATE OF status ON outbox BEGIN SELECT RAISE(ABORT,'hold planning'); END")
        with self.assertRaises(sqlite3.IntegrityError):self.runtime.store.finish_send(task['id'],'unknown',self.clock())
        self.runtime.store.conn.execute('DROP TRIGGER block_planning_commit')
        cleanup_reminders(self.config,self.clock());cleanup_reminders(self.config,self.clock())
        self.assertEqual(self.runtime.planning.get('followups'),{})
        self.assertEqual(self.runtime.planning.get('followup_budget:1'),{'incoming':3,'count':1})
        self.assertEqual(self.runtime.planning.get('counter')['count'],1)
        self.assertEqual(self.read_main('SELECT status FROM outbox'),[('unknown',)])
