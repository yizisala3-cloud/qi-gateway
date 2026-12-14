"""R31: committed revocations, independent connections and write ordering."""
import asyncio
from dataclasses import replace
import threading
from unittest.mock import patch

import pytest

from gateway.qqbot import QQRuntime
from gateway.qqbot_planning import due_events
from gateway.qqbot_planning_state import PlanningPreferences, preference_identity
from gateway.qqbot_reminders import ReminderStore, iso, reminder_event
from gateway.qqbot_submission import submission_revision
from tests.test_qqbot import Model, Transport, wait_until
from tests.test_qqbot_planning import occurrence
from tests.test_qqbot_rereview_fixes import connected
from tests.test_qqbot_stability import bot


def queued(bot, kind):
    if kind == 'reminder':
        row = bot.reminders.store.save({'content':'original','at':iso(bot.now()+60),'repeat':'once'},
                                       'create-original',bot.now())['reminder']
        bot.now.advance(60)
        bot.store.acquire(bot.owner,bot.now())
        context = reminder_event(row,bot.now())
    else:
        row = occurrence(bot.now())
        bot.planning.preferences.save(10,{'start':True,'end':True,'version':0},bot.now()-3600)
        context = {**due_events(row,bot.planning.preferences.get(10),bot.now())[0],
                   'generation':bot.planning.generation(),'information_hash':bot.planning.information_hash(row)}
        if kind == 'followup':
            context.update(kind='followup',preference_version=1,incoming=0)
            bot.planning.put('followups',{'1':dict(context)})
    task_kind = 'reminder' if kind == 'reminder' else 'planning'
    key = context['key'] if kind == 'reminder' else 'planning:'+context['key']
    bot.store.queue(key,task_kind,[{'type':'text','data':{'text':'original'}}],
                    'original',bot.now(),bot.now()+60,planning_context=context)
    return context,row


def sibling(bot):
    return QQRuntime(bot.config,model=Model(),transport=Transport(),now=bot.now,exporter=lambda *a:None)


def change_reminder(store, row, action, now):
    payload = {'id':row['id'],'version':row['version'],'action':action}
    if action == 'edit':
        payload = {'id':row['id'],'version':row['version'],'content':'edited','at':iso(now+600),'repeat':'once'}
    return store.save(payload,'change-original',now)


async def mutate(bot, kind, context, row, change):
    if change.startswith('cross_'):
        plain = change.removeprefix('cross_')
        if kind == 'reminder':
            store = ReminderStore(str(bot.planning.preference_path),preference_identity(bot.config))
            try:
                await bot.db_call(change_reminder,store,row,plain,bot.now())
            finally:
                store.close()
        elif plain == 'preference':
            store = PlanningPreferences(bot.config.store_path+'.planning',preference_identity(bot.config))
            try:
                await bot.db_call(store.save,10,{'start':False,'end':False,'version':1},bot.now())
            finally:
                store.close()
        else:
            other = sibling(bot)
            try:
                await mutate(other,kind,context,row,plain)
            finally:
                other.store.close()
    elif change in {'global_pause','global_off','bot_off','unchanged_config'}:
        field = {'global_pause':'planning_paused','global_off':'planning_enabled','bot_off':'enabled'}
        bot.config = replace(bot.config,**({field[change]:change=='global_pause'} if change in field else {}))
    elif change == 'expiry':
        bot.now.advance(61)
    elif change == 'window':
        bot.config = replace(bot.config,active_start='01:00',active_end='01:01')
    elif change == 'unrelated':
        if kind == 'reminder':
            await bot.db_call(bot.reminders.store.save,{'content':'other','at':iso(bot.now()+600)},
                              'unrelated-reminder',bot.now())
        else:
            await bot.db_call(bot.planning.preferences.save,99,{'start':True,'end':False,'version':0},bot.now())
    elif change == 'idempotent':
        await bot.db_call(bot.reminders.store.save,{'content':'original','at':row['at'],'repeat':'once'},
                          'create-original',row['created'])
    elif change in {'cancel','pause','edit'}:
        await bot.db_call(change_reminder,bot.reminders.store,row,change,bot.now())
    elif change == 'preference':
        await bot.db_call(bot.planning.preferences.save,10,{'start':False,'end':False,'version':1},bot.now())
    elif change == 'generation':
        await bot.db_call(bot.planning.invalidate)
    elif change == 'budget':
        await bot.db_call(bot.planning.put,'followup_budget:1',{'incoming':0,'count':2})
    elif change == 'booking':
        await bot.db_call(bot.planning.put,'followups',{})
    else:
        raise AssertionError(change)


async def send_and_ack(bot,socket):
    sending = asyncio.create_task(bot.send_once())
    try:
        action = await asyncio.wait_for(socket.output.get(),1)
        assert action['action'] == 'send_private_msg'
        await socket.ack(action,{'message_id':123})
        await asyncio.wait_for(sending,1)
    finally:
        if not sending.done():
            sending.cancel()
        await asyncio.gather(sending,return_exceptions=True)


async def revoke_at_last_read(bot,kind,change,*,custom_change=None,retry_valid=False):
    context,row = queued(bot,kind)
    entered,release = threading.Event(),threading.Event()
    original = bot._before_submit
    reads = []
    def blocked():
        original()
        reads.append(True)
        if len(reads) == 2:
            entered.set()
            assert release.wait(3)
    connection,socket,serving = await connected(bot)
    bot.transport = connection
    sending = None
    try:
        with patch('gateway.qqbot_planning.planning.get_occurrence',return_value=row), \
                patch.object(bot,'_before_submit',side_effect=blocked):
            sending = asyncio.create_task(bot.send_once())
            await wait_until(entered.is_set)
            if custom_change:
                await custom_change(context,row)
            else:
                await mutate(bot,kind,context,row,change)
            release.set()
            allowed = change in {'unrelated','idempotent'}
            if allowed:
                action = await asyncio.wait_for(socket.output.get(),1)
                await socket.ack(action,{'message_id':123})
            await asyncio.wait_for(sending,1)
            assert socket.output.empty() and not connection.pending
            status = bot.store.conn.execute('SELECT status FROM outbox').fetchone()[0]
            if allowed:
                assert status == 'confirmed'
            else:
                assert status in {'queued','failed'}
                if retry_valid:
                    await send_and_ack(bot,socket)
                    assert bot.store.conn.execute('SELECT status FROM outbox').fetchone()[0] == 'confirmed'
                else:
                    await bot.send_once()
                    assert socket.output.empty()
                    assert bot.store.conn.execute('SELECT status FROM outbox').fetchone()[0] == 'failed'
    finally:
        release.set()
        if sending: await asyncio.gather(sending,return_exceptions=True)
        await socket.close(1000)
        await asyncio.gather(serving,return_exceptions=True)


@pytest.mark.parametrize('change',['cancel','pause','edit','cross_cancel','cross_pause','cross_edit',
    'global_pause','global_off','bot_off','unchanged_config','unrelated','idempotent','expiry'])
def test_independent_reminder_final_revocations_and_controls(bot,change):
    asyncio.run(revoke_at_last_read(bot,'reminder',change,retry_valid=change=='unchanged_config'))


@pytest.mark.parametrize('kind',['planning','followup'])
@pytest.mark.parametrize('change',['preference','cross_preference','generation','cross_generation',
                                  'global_pause','global_off','window','unrelated'])
def test_task_and_followup_final_revocations(bot,kind,change):
    asyncio.run(revoke_at_last_read(bot,kind,change))


@pytest.mark.parametrize('change',['budget','cross_budget','booking','cross_booking'])
def test_followup_budget_and_booking_changes(bot,change):
    asyncio.run(revoke_at_last_read(bot,'followup',change))


@pytest.mark.parametrize('kind',['reminder','planning','followup'])
def test_rollback_requeues_for_real_validation_instead_of_losing_valid_reminder(bot,kind):
    async def change(context,row):
        def rollback():
            if kind == 'reminder':
                store = bot.reminders.store
                with pytest.raises(RuntimeError,match='rollback'),store.transaction():
                    store._write({**row,'state':'cancelled','version':row['version']+1})
                    raise RuntimeError('rollback')
            else:
                with pytest.raises(RuntimeError,match='rollback'),bot.store.transaction():
                    bot.planning.put('generation',bot.planning.generation()+1)
                    raise RuntimeError('rollback')
        await bot.db_call(rollback)
    asyncio.run(revoke_at_last_read(bot,kind,'rollback',custom_change=change,retry_valid=True))


@pytest.mark.parametrize('kind',['reminder','planning','followup'])
@pytest.mark.parametrize('stage',['before_read','after_read','lock_contended'])
def test_uncommitted_cross_connection_change_never_blocks_final_event_loop_check(bot,kind,stage):
    context,row = queued(bot,kind)
    if kind == 'reminder':
        revision = submission_revision(bot.planning.sidecar_identity,('reminder',row['id']))
    else:
        revision = submission_revision(bot.store.submission_identity,'generation')
    entered,release = threading.Event(),threading.Event()
    def transaction():
        if stage == 'lock_contended':
            with revision.lock:
                entered.set();assert release.wait(3)
        elif kind == 'reminder':
            store = ReminderStore(bot.planning.preference_path,preference_identity(bot.config))
            try:
                with store.transaction():
                    store._write({**row,'state':'cancelled','version':row['version']+1})
                    entered.set();assert release.wait(3)
            finally:
                store.close()
        else:
            other = sibling(bot)
            try:
                with other.store.transaction():
                    other.planning.put('generation',other.planning.generation()+1)
                    entered.set();assert release.wait(3)
            finally:
                other.store.close()
    async def check():
        connection,socket,serving = await connected(bot)
        bot.transport = connection
        writer = None
        try:
            task = bot.store.claim_send(bot.now(),owner=bot.owner)
            bot.sending_task = task
            with patch('gateway.qqbot_planning.planning.get_occurrence',return_value=row):
                if stage == 'before_read':
                    writer = asyncio.create_task(asyncio.to_thread(transaction))
                    await wait_until(entered.is_set)
                fence = await bot._submit_check()
                if stage != 'before_read':
                    writer = asyncio.create_task(asyncio.to_thread(transaction))
                await wait_until(entered.is_set)
                assert revision.token[1] == (0 if stage == 'lock_contended' else 1)
                # The final callback has no SQLite read or blocking lock wait.
                from gateway.qqbot_transport import NotSubmitted
                with patch.object(bot,'db_call',side_effect=AssertionError('database on event loop')):
                    with pytest.raises(NotSubmitted): fence()
                assert not writer.done()
            release.set();await asyncio.wait_for(writer,1)
            assert revision.token[1] == 0
        finally:
            release.set()
            bot.sending_task = None
            if writer: await asyncio.gather(writer,return_exceptions=True)
            await socket.close(1000);await asyncio.gather(serving,return_exceptions=True)
    asyncio.run(check())


@pytest.mark.parametrize('kind',['reminder','planning','followup'])
@pytest.mark.parametrize('outcome',['confirmed','timeout'])
def test_write_started_before_revocation_keeps_receipt_truth_and_releases_writers(bot,kind,outcome):
    context,row = queued(bot,kind)
    async def check():
        connection,socket,serving = await connected(bot)
        bot.transport = connection
        entered,release,writer_started = asyncio.Event(),asyncio.Event(),threading.Event()
        original = socket.send_json
        async def blocked(action):
            entered.set();await release.wait()
            if outcome == 'timeout': raise TimeoutError('wire outcome unknown')
            await original(action)
        def change():
            writer_started.set()
            if kind == 'reminder':
                change_reminder(bot.reminders.store,row,'cancel',bot.now())
            else:
                bot.planning.invalidate()
        sender = writer = None
        try:
            with patch('gateway.qqbot_planning.planning.get_occurrence',return_value=row), \
                    patch.object(socket,'send_json',side_effect=blocked):
                sender = asyncio.create_task(bot.send_once())
                await asyncio.wait_for(entered.wait(),1)
                writer = asyncio.create_task(asyncio.to_thread(change))
                await wait_until(writer_started.is_set)
                await asyncio.sleep(.02)
                assert not writer.done()
                release.set()
                if outcome == 'confirmed':
                    action = await asyncio.wait_for(socket.output.get(),1)
                    await asyncio.wait_for(writer,1)  # mutation commits while ACK is still pending
                    await socket.ack(action,{'message_id':123})
                await asyncio.wait_for(sender,1)
                await asyncio.wait_for(writer,1)
            expected = 'confirmed' if outcome == 'confirmed' else 'unknown'
            assert bot.store.conn.execute('SELECT status FROM outbox').fetchone()[0] == expected
            await bot.send_once()
            assert socket.output.empty() and not connection.pending
        finally:
            release.set()
            if sender: await asyncio.gather(sender,return_exceptions=True)
            if writer: await asyncio.gather(writer,return_exceptions=True)
            await socket.close(1000);await asyncio.gather(serving,return_exceptions=True)
    asyncio.run(check())
