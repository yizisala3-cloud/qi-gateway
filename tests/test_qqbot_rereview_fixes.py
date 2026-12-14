"""R22/R30-R32 regressions: real thread handoffs, disconnects and output data."""
import asyncio
import json
import sqlite3
import threading
from dataclasses import replace
from unittest.mock import patch

import pytest

from gateway.qqbot_model import repair_matches
from gateway.qqbot_transport import OneBotConnection
from tests.test_qqbot import event, wait_until
from tests.test_qqbot_transport import Socket
from tests.test_qqbot_stability import bot, route, model_for, response


class ReceivedSocket(Socket):
    def __init__(self):
        super().__init__()
        self.received = []

    async def receive_text(self):
        raw = await super().receive_text()
        data = json.loads(raw)
        if 'message_id' in data:
            self.received.append(data['message_id'])
        return raw


async def connected(bot, connection=None):
    connection = connection or OneBotConnection(bot.config,bot.ingest,bot.now,
        before_submit=bot._submit_check,on_received=bot.ingest_received)
    socket = ReceivedSocket()
    serving = asyncio.create_task(connection.serve(socket))
    login = await asyncio.wait_for(socket.output.get(),1)
    await socket.ack(login,{'user_id':12345})
    status = await asyncio.wait_for(socket.output.get(),1)
    await socket.ack(status,{'online':True})
    await wait_until(lambda:connection.ready)
    return connection,socket,serving


def stored(bot):
    if bot.closed:
        with sqlite3.connect(bot.config.store_path) as conn:
            return [row[0] for row in conn.execute("SELECT content FROM history WHERE role='user' ORDER BY id")]
    return [row['content'] for row in bot.store.history(limit=1000) if row['role']=='user']


@pytest.mark.parametrize('ending',['disconnect','close','stop','cancel','repeat_cancel','lease_loss','overflow'])
def test_trusted_input_drains_after_each_connection_end(bot,ending):
    entered,release = threading.Event(),threading.Event()
    accept = bot.store.accept
    def slow(*args,**kwargs):
        entered.set()
        assert release.wait(3)
        return accept(*args,**kwargs)
    async def check():
        connection,socket,serving = await connected(bot)
        bot.transport = connection
        closing = None
        try:
            with patch.object(bot.store,'accept',side_effect=slow):
                await socket.input.put(event(1,'message-1'))
                await wait_until(entered.is_set)
                count = 70 if ending=='overflow' else 2
                for mid in range(2,count+1):
                    await socket.input.put(event(mid,'message-'+str(mid)))
                await wait_until(lambda:len(socket.received)>=2)
                if ending=='overflow':
                    await wait_until(lambda:bool(socket.closed))
                elif ending=='close': closing=asyncio.create_task(connection.close())
                elif ending=='stop': closing=asyncio.create_task(bot.stop())
                elif ending in {'cancel','repeat_cancel'}:
                    serving.cancel()
                    if ending=='repeat_cancel':
                        await asyncio.sleep(.01)
                        serving.cancel()
                else:
                    if ending=='lease_loss':
                        bot.leader=False
                        await bot.db_call(bot.store.release,bot.owner)
                    await socket.close(1000)
                await asyncio.sleep(.02)
                assert not serving.done() and not bot.closed
                release.set()
                results=await asyncio.wait_for(asyncio.gather(serving,return_exceptions=True),2)
                if ending in {'cancel','repeat_cancel'}:
                    assert isinstance(results[0],asyncio.CancelledError)
                else:
                    assert results==[None]
                if closing: await asyncio.wait_for(closing,2)
            expected=['message-'+str(mid) for mid in socket.received]
            assert len(expected)>=2 and stored(bot)==expected
            assert connection.receiver_task is None and not bot.database_jobs
        finally:
            release.set()
            if not serving.done():
                serving.cancel()
                await asyncio.gather(serving,return_exceptions=True)
            if closing: await asyncio.gather(closing,return_exceptions=True)
    asyncio.run(check())


def test_disconnect_fails_pending_ack_before_waiting_for_inbox_drain(bot):
    entered,release=asyncio.Event(),asyncio.Event()
    async def persist(data):
        entered.set()
        await release.wait()
        return await bot.ingest_received(data)
    async def check():
        connection,socket,serving=await connected(bot)
        connection.on_received=persist
        sending=None
        try:
            await socket.input.put(event())
            await asyncio.wait_for(entered.wait(),1)
            sending=asyncio.create_task(connection.action('send_private_msg',{'message':[]}))
            await asyncio.wait_for(socket.output.get(),1)
            await socket.close(1000)
            with pytest.raises(ConnectionError): await asyncio.wait_for(sending,.2)
            assert not serving.done()
            release.set();await asyncio.wait_for(serving,1)
            assert len(stored(bot))==1
        finally:
            release.set()
            if not serving.done():
                serving.cancel();await asyncio.gather(serving,return_exceptions=True)
            if sending: await asyncio.gather(sending,return_exceptions=True)
    asyncio.run(check())


def test_drain_remains_idempotent_on_reconnect_and_bad_input_is_isolated(bot):
    async def check():
        connection=None
        for repeat in range(2):
            connection,socket,serving=await connected(bot,connection)
            try:
                for message in (event(1,'first'),event([], 'invalid-id'),
                        {**event(3,'invalid-subtype'),'sub_type':[]},
                        {**event(4,'invalid-segment'),'message':[{'type':[],'data':{}}]},
                        event(2,'second')):
                    await socket.input.put(message)
                await socket.close(1000)
                await asyncio.wait_for(serving,1)
                assert stored(bot)==['first','second']
            finally:
                if not serving.done():
                    serving.cancel();await asyncio.gather(serving,return_exceptions=True)
    asyncio.run(check())


@pytest.mark.parametrize('failure',['account','status','disconnect'])
def test_unverified_queue_never_becomes_trusted_input(bot,failure):
    async def check():
        connection=OneBotConnection(bot.config,bot.ingest,bot.now,on_received=bot.ingest_received)
        socket=ReceivedSocket();serving=asyncio.create_task(connection.serve(socket))
        login=await asyncio.wait_for(socket.output.get(),1)
        await socket.input.put(event(1,'untrusted'))
        if failure=='disconnect': await socket.close(1000)
        else:
            await socket.ack(login,{'user_id':99999 if failure=='account' else 12345})
            if failure=='status':
                status=await asyncio.wait_for(socket.output.get(),1)
                await socket.ack(status,status='failed',retcode=100)
        await asyncio.wait_for(serving,1)
        assert not stored(bot)
    asyncio.run(check())


def test_transient_storage_error_retains_event_and_later_messages(bot):
    accept=bot.store.accept
    attempts=[]
    def flaky(*args,**kwargs):
        attempts.append(args[0])
        if len(attempts)==1: raise sqlite3.OperationalError('temporary busy')
        return accept(*args,**kwargs)
    async def check():
        with patch.object(bot.store,'accept',side_effect=flaky):
            _,socket,serving=await connected(bot)
            await socket.input.put(event(1,'first'));await socket.input.put(event(2,'second'))
            await socket.close(1000);await asyncio.wait_for(serving,1)
        assert attempts==[1,1,2] and stored(bot)==['first','second']
    asyncio.run(check())


@pytest.mark.parametrize('change',['pause','today','new_input','settings','release','expiry','window'])
def test_last_submission_fence_revokes_after_thread_check(bot,change):
    bot.config=replace(bot.config,proactive_enabled=True,quiet_seconds=0,cooldown_seconds=0,
                       active_start='00:00',active_end='00:00')
    entered,release=threading.Event(),threading.Event()
    check=bot._before_submit
    checks=[]
    def blocked():
        check();checks.append(True)
        if len(checks)==2:
            entered.set();assert release.wait(3)
    async def scenario():
        connection,socket,serving=await connected(bot);bot.transport=connection
        state=bot.store.state()
        bot.store.queue('proactive:fence','proactive',[], 'greeting',bot.now(),bot.now()+600,revision=state['revision'])
        sending=None
        try:
            with patch.object(bot,'_before_submit',side_effect=blocked):
                sending=asyncio.create_task(bot.send_once())
                await wait_until(entered.is_set)
                if change in {'pause','today','new_input'}:
                    text={'pause':'暂停主动消息','today':'今天先别找我','new_input':'new question'}[change]
                    await bot.ingest(event(5,text))
                elif change=='settings':
                    bot.config=replace(bot.config,proactive_enabled=False)
                elif change=='release': await bot.db_call(bot.store.release,bot.owner)
                elif change=='expiry': bot.now.advance(31)
                else: bot.config=replace(bot.config,active_start='01:00',active_end='01:01')
                release.set()
                await asyncio.wait_for(sending,1)
                assert socket.output.empty() and not connection.pending
                assert not bot.store.conn.execute("SELECT 1 FROM outbox WHERE task_key='proactive:fence' AND status IN ('confirmed','unknown')").fetchone()
        finally:
            release.set()
            if sending: await asyncio.gather(sending,return_exceptions=True)
            await socket.close(1000);await asyncio.gather(serving,return_exceptions=True)
    asyncio.run(scenario())


@pytest.mark.parametrize('field,value',[
    ('send',False),('sticker_ids',['example-id']),
    ('image_descriptions',[{'id':'pic','description':'文字 空格'}])])
@pytest.mark.parametrize('exact',[True,False])
def test_requested_protocol_fields_are_visible_examples(route,field,value,exact):
    literal=json.dumps({field:value},ensure_ascii=False)
    query='请原样给我这一行示例：'+literal if exact else f'请给我包含{field}字段的JSON示例'
    text='示例：'+literal
    model,_=model_for([response(text)])
    result=asyncio.run(model.generate([{'role':'user','content':query}],query))
    assert result=={'send':True,'text':text,'sticker_ids':[]}


@pytest.mark.parametrize('query',['你好','请解释这张图','之前有人说给我send字段的JSON示例',
                                  '请不要给我send字段的JSON示例'])
def test_unrequested_protocol_is_still_rejected(route,query):
    model,_=model_for([response('示例：{"send":false,"text":"internal"}')])
    with pytest.raises(ValueError): asyncio.run(model.generate([] ,query))


def test_json_example_request_does_not_override_real_send_false(route):
    model,_=model_for([response('{"send":false,"text":"静默","sticker_ids":[]}')])
    result=asyncio.run(model.generate([],'请给我包含send字段的JSON示例'))
    assert result=={'send':False,'text':'静默','sticker_ids':[]}


@pytest.mark.parametrize('proactive,reminder,images',[(True,False,False),(False,True,False),(False,False,True)])
def test_literal_compatibility_does_not_bypass_background_or_image_contract(route,proactive,reminder,images):
    literal='{"send":false,"text":"测试"}';query='请原样给我这一行示例：'+literal
    model,_=model_for([response('示例：'+literal)])
    history=[{'role':'user','content':query,**({'vision_ids':['pic']} if images else {})}]
    with pytest.raises(ValueError):
        asyncio.run(model.generate(history,query,proactive=proactive,reminder=reminder))


@pytest.mark.parametrize('original,changed',[
    ('we are now here','we are nowhere'),('1 000','1000'),('x  =  y','x = y'),
    ('a\nb','ab'),('  code',' code'),('a\tb','a b'),('key:value','key: value'),
    (' a ','a'),('a\u00a0b','a b')])
def test_repair_preserves_every_character_inside_strings(route,original,changed):
    malformed=json.dumps({'text':'他说"'+original+'"'},ensure_ascii=False).replace('\\"','"')
    repaired=json.dumps({'text':'他说"'+changed+'"'},ensure_ascii=False)
    model,_=model_for([response(malformed),response(repaired)])
    with pytest.raises(ValueError,match='invalid_json'):
        asyncio.run(model.generate([],'hello'))


@pytest.mark.parametrize('text',['we are now here','1 000','  code\n    next\tline','emoji 😀','a/b\\c'])
def test_quote_unicode_and_outer_whitespace_repair_preserves_exact_text(route,text):
    expected='他说"'+text+'"'
    malformed=json.dumps({'text':expected},ensure_ascii=False).replace('\\"','"')
    repaired=' \n '+json.dumps({'text':expected},ensure_ascii=True,indent=2)+'\t'
    model,_=model_for([response(malformed),response(repaired)])
    assert asyncio.run(model.generate([],'hello'))['text']==expected


@pytest.mark.parametrize('original,repaired',[
    ('{"send":t rue,"text":"x"}','{"send":true,"text":"x"}'),
    ('{"text":"x","value":1 2}','{"text":"x","value":12}'),
    ('{"text":"x","value":1.0}','{"text":"x","value":1}'),
    ('{"text":"a","send":false,"text":"b""}',json.dumps({'text':'a","send":false,"text":"b"'})),
])
def test_ambiguous_tokens_and_field_boundaries_are_not_repaired(original,repaired):
    assert not repair_matches(original,repaired)
