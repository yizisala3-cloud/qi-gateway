"""R21-R29: offline model envelopes, bounded waits and real SQLite contention."""
import asyncio
import copy
import json
import sqlite3
import threading
import time
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from gateway.config import cfg
from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_model import QQModel
from gateway.qqbot_proactive import QQModelHTTPError
from gateway.qqbot_transport import OneBotConnection
from tests.test_qqbot import Clock, Model, Transport, event, wait_until
from tests.test_qqbot_transport import Socket


def response(content, finish='stop', *, calls=None):
    return httpx.Response(200,json={'id':'safe-response-id','usage':{'completion_tokens':25},
        'choices':[{'finish_reason':finish,'message':{'content':content,**({'tool_calls':calls} if calls else {})}}]})


class Client:
    def __init__(self, responses, delay=0):
        self.responses,self.delay,self.calls = list(responses),delay,[]

    async def post(self, url, **kwargs):
        self.calls.append(copy.deepcopy(kwargs['json']))
        await asyncio.sleep(self.delay)
        return self.responses.pop(0)


@pytest.fixture
def route():
    with patch('gateway.qqbot_model.model_config.resolve',return_value=SimpleNamespace(
            base_url='https://local.invalid/v1',api_key='secret-never-log',model='offline')):
        yield


def model_for(responses, *, delay=0, context=None):
    client = Client(responses,delay)
    return QQModel(client,None,SimpleNamespace(choices=lambda:[]),
        context_builder=context or (lambda *a,**kw:'')),client


@pytest.fixture
def bot(tmp_path):
    bot = QQRuntime(QQConfig(enabled=True,token='x'*32,account_id='12345',owner_id='67890',assistant_id='role',
        store_path=str(tmp_path/'qq.db'),debounce_seconds=0,planning_enabled=True),
        model=Model(),transport=Transport(),now=Clock(),exporter=lambda *a:None)
    bot.activate()
    yield bot
    if not bot.closed:
        bot.store.close()


@pytest.mark.parametrize('wrapper',[
    '{}','```\n{}\n```','```JSON\n{}\n```','```Json\n{}\n```',
    '回复如下：\n{}','结果如下：{}','{}\n以上是结果。'])
def test_safe_protocol_wrappers(route,wrapper):
    model,client = model_for([response(wrapper.format(json.dumps({'send':False,'text':'internal','sticker_ids':[]})))])
    result = asyncio.run(model.generate([],'hello',proactive=True))
    assert result['send'] is False and len(client.calls)==1


@pytest.mark.parametrize('text',['普通正文','他说“你好”','示例：{"answer": 42}'])
def test_plain_text_compatibility(route,text):
    model,_ = model_for([response(text)])
    assert asyncio.run(model.generate([],'hello'))['text']==text


@pytest.mark.parametrize('text',[
    '我想解释一下：{"send":false,"text":"private"}',
    '{"send":false,"text":"private"} extra explanation',
    'prefix {"sticker_ids":[],"image_descriptions":[]} suffix'])
def test_ambiguous_protocol_never_becomes_visible_text(route,text):
    model,_=model_for([response(text),response('still invalid')])
    with pytest.raises(ValueError):
        asyncio.run(model.generate([],'hello'))


def test_quote_repair_never_replays_effectful_tools(route,caplog):
    call={'id':'once','type':'function','function':{'name':'planning_read','arguments':'{}'}}
    model,client=model_for([response(None,'tool_calls',calls=[call]),
        response('{"send":true,"text":"他说"你好"","sticker_ids":[]}'),
        response(json.dumps({'send':True,'text':'他说"你好"','sticker_ids':[]}))])
    turn=SimpleNamespace(identity='reply:test',instructions='',tools=[{'type':'function','function':{'name':'planning_read'}}],
        background=False,call=AsyncMock(return_value={'saved':True}),cancelled=False)
    result=asyncio.run(model.generate([],'hello',planning_turn=turn))
    assert result['text']=='他说"你好"' and turn.call.await_count==1
    assert len(client.calls)==3 and client.calls[-1]['tools']==[] and client.calls[-1]['tool_choice']=='none'
    assert len(client.calls[-1]['messages'])==2
    assert 'json_position=' in caplog.text and 'safe-response-id' in caplog.text
    assert 'secret-never-log' not in caplog.text


def test_repair_preserves_image_description_validation(route):
    good={'send':True,'text':'他说"你好"','sticker_ids':[],
          'image_descriptions':[{'id':'pic-1','description':'蓝色方块'}]}
    raw=json.dumps(good,ensure_ascii=False).replace('\\"','"')
    model,_=model_for([response(raw),response(json.dumps(good,ensure_ascii=False))])
    result=asyncio.run(model.generate([{'role':'user','content':'图片','vision_ids':['pic-1']}],'图片'))
    assert result['image_descriptions']==good['image_descriptions']


@pytest.mark.parametrize('content',['尚未说完','{"text":','{"send":true,"text":"完整语法"}'])
def test_truncation_is_rejected_before_parsing_or_tools(route,content):
    model,client=model_for([response(content,'length')])
    with pytest.raises(ValueError,match='incomplete'):
        asyncio.run(model.generate([],'hello'))
    assert len(client.calls)==1


@pytest.mark.parametrize('status',[401,429,503])
def test_http_diagnostics_keep_status_retry_and_no_secrets(route,caplog,status):
    model,_=model_for([httpx.Response(status,headers={'Retry-After':'30'})])
    with pytest.raises(QQModelHTTPError):
        asyncio.run(model.generate([],'hello'))
    assert str(status) in caplog.text and 'retry_after=30' in caplog.text
    assert 'secret-never-log' not in caplog.text


def test_bad_tool_arguments_are_diagnosed_before_next_round(route,caplog):
    call={'id':'bad-args','type':'function','function':{'name':'planning_read','arguments':'{broken'}}
    model,_=model_for([response(None,'tool_calls',calls=[call]),response('{"text":"ok"}')])
    turn=SimpleNamespace(identity='bad-args',instructions='',tools=[],background=False,call=AsyncMock())
    asyncio.run(model.generate([],'hello',planning_turn=turn))
    assert turn.call.await_count==0 and 'phase=tool_arguments' in caplog.text and 'json_position=' in caplog.text


def test_all_model_rounds_share_one_deadline(route):
    call={'id':'c','type':'function','function':{'name':'planning_read','arguments':'{}'}}
    model,client=model_for([response(None,'tool_calls',calls=[call]) for _ in range(9)],delay=.025)
    turn=SimpleNamespace(identity='deadline',instructions='',tools=[],background=False,
                         call=AsyncMock(return_value={'saved':False}),cancelled=False)
    started=time.monotonic()
    with patch.object(cfg,'UPSTREAM_READ_TIMEOUT',.065),pytest.raises(TimeoutError):
        asyncio.run(model.generate([],'hello',planning_turn=turn))
    assert time.monotonic()-started<.20 and len(client.calls)<9 and turn.cancelled


def test_slow_context_degrades_and_does_not_accumulate_workers(route):
    entered,release=threading.Event(),threading.Event()
    def context(*a,**kw):
        entered.set()
        assert release.wait(2)
        return 'old context'
    model,client=model_for([response('{"text":"one"}'),response('{"text":"two"}')],context=context)
    async def check():
        try:
            with patch.object(cfg,'UPSTREAM_READ_TIMEOUT',.12):
                assert (await model.generate([],'one'))['text']=='one'
                first=model.context_job
                assert (await model.generate([],'two'))['text']=='two'
                assert model.context_job is first and entered.is_set()
        finally:
            release.set()
            await model.context_job
    asyncio.run(check())
    assert len(client.calls)==2


def test_media_consumes_the_same_reply_deadline(bot):
    bot.config=replace(bot.config,generation_seconds=.04)
    async def slow(*a):
        await asyncio.sleep(.2)
    async def check():
        bot.media.prepare=slow
        await bot.ingest(event())
        started=time.monotonic()
        await bot.reply_once()
        assert time.monotonic()-started<.15 and not bot.generate_lock.locked()
        await bot.send_once()
        assert '暂时没能' in bot.transport.sent[0][0]['data']['text']
    asyncio.run(check())


def test_cancelled_tool_releases_generation_but_still_gates_writes_and_shutdown(bot):
    entered,release=threading.Event(),threading.Event()
    turn=bot.planning.turn('查看待办','slow-tool',background=True)
    def slow():
        entered.set()
        assert release.wait(2)
        return {'saved':True}
    async def check():
        async def generate():
            async with bot.generate_lock:
                async with asyncio.timeout(.03):
                    await turn._thread_call(slow)
        task=asyncio.create_task(generate())
        try:
            await wait_until(entered.is_set)
            with pytest.raises(TimeoutError): await task
            assert not bot.generate_lock.locked() and bot.tool_jobs and turn.uncertain
            other=bot.planning.turn('修改待办','new-turn')
            result=await other.call('planning_confirm',{})
            assert result['saved'] is None and other.uncertain
            stopping=asyncio.create_task(bot.stop())
            await asyncio.sleep(.02)
            assert not stopping.done() and not bot.closed
            release.set()
            await stopping
            assert bot.closed and not bot.tool_jobs
        finally:
            release.set()
    asyncio.run(check())


def queue(bot,key,kind='reply',context=None):
    bot.store.queue(key,kind,[],key,bot.now(),bot.now()+600,planning_context=context)


def test_slow_validation_allows_real_sender_loop_to_deliver_reply(bot):
    entered,release=asyncio.Event(),asyncio.Event()
    async def validate(context):
        entered.set()
        await release.wait()
        return False
    bot.planning.validate_send=validate
    queue(bot,'planning:slow','planning',{'hard':True})
    queue(bot,'ordinary')
    async def check():
        loop=asyncio.create_task(bot._send_loop())
        try:
            await asyncio.wait_for(entered.wait(),1)
            await wait_until(lambda:len(bot.transport.sent)==1)
            assert not bot.send_lock.locked()
        finally:
            release.set()
            loop.cancel()
            await asyncio.gather(loop,return_exceptions=True)
    asyncio.run(check())


def test_validation_timeout_has_backoff_and_leaves_reply_progress(bot):
    bot.config=replace(bot.config,validation_seconds=.03)
    async def validate(context): await asyncio.sleep(1)
    bot.planning.validate_send=validate
    queue(bot,'planning:slow','planning',{'hard':True});queue(bot,'ordinary')
    async def check():
        await bot.send_once()
        assert bot.store.counts()=={'queued':2}
        await bot.send_once()
        assert len(bot.transport.sent)==1 and bot.validation_retry
    asyncio.run(check())


@pytest.mark.parametrize('operation',['ingest','receipt','lease','status'])
def test_real_sqlite_lock_never_blocks_event_loop(bot,operation):
    blocker=sqlite3.connect(bot.config.store_path,isolation_level=None,check_same_thread=False)
    if operation=='receipt': queue(bot,'queued-reply')
    blocker.execute('BEGIN IMMEDIATE')
    release=threading.Timer(.15,blocker.rollback);release.start()
    async def check():
        started=time.monotonic()
        async def ticker():
            await asyncio.sleep(.01)
            return time.monotonic()-started
        tick=asyncio.create_task(ticker())
        if operation=='ingest': await bot.ingest(event())
        elif operation=='receipt': await bot.send_once()
        elif operation=='lease': await bot.renew_once()
        else: await bot.db_call(bot.status)
        assert await tick<.10
    try: asyncio.run(check())
    finally:
        release.join();blocker.close()


def test_busy_inbox_does_not_prevent_onebot_action_echo(bot):
    entered,release=asyncio.Event(),asyncio.Event()
    async def ingest(data):
        entered.set()
        await release.wait()
    connection=OneBotConnection(bot.config,ingest,bot.now)
    socket=Socket()
    async def check():
        serving=asyncio.create_task(connection.serve(socket))
        try:
            login=await asyncio.wait_for(socket.output.get(),1);await socket.ack(login,{'user_id':12345})
            status=await asyncio.wait_for(socket.output.get(),1);await socket.ack(status,{'online':True})
            await wait_until(lambda:connection.ready)
            await socket.input.put(event())
            await asyncio.wait_for(entered.wait(),1)
            sending=asyncio.create_task(connection.send([]))
            request=await asyncio.wait_for(socket.output.get(),1)
            await socket.ack(request,{'message_id':123})
            assert (await asyncio.wait_for(sending,.2))[0]=='confirmed'
        finally:
            release.set();await socket.close(1000);await serving
    asyncio.run(check())


@pytest.mark.parametrize('status,error',[('failed','onebot_rejected'),('unknown','missing_message_id'),('unknown','async_receipt')])
def test_nonexception_receipts_log_attempt_and_never_replay(bot,caplog,status,error):
    queue(bot,'receipt');bot.transport.result=(status,None,error)
    async def check():
        await bot.send_once();await bot.send_once()
        assert len(bot.transport.sent)==1 and bot.store.counts()=={status:1}
    asyncio.run(check())
    assert 'attempt=' in caplog.text and f'reason={error}' in caplog.text


def test_peer_receipt_reasons_are_classified_without_logging_peer_text(bot,caplog):
    connection=OneBotConnection(bot.config,bot.ingest,bot.now)
    connection.socket=object();connection.verified=connection.online=True;connection.last_seen=bot.now()
    connection.action=AsyncMock(return_value={'status':'failed','retcode':100,
        'message':'permission denied secret-never-log https://private.invalid/x?token=signed-secret'})
    assert asyncio.run(connection.send([]))[0]=='failed'
    assert 'retcode=100' in caplog.text and 'permission_denied' in caplog.text
    assert 'secret-never-log' not in caplog.text and 'signed-secret' not in caplog.text


@pytest.mark.parametrize('finish',['length','content_filter'])
def test_incomplete_tool_response_never_executes_a_write(route,finish):
    call={'id':'write','type':'function','function':{'name':'reminder_save','arguments':'{}'}}
    model,_=model_for([response(None,finish,calls=[call])])
    turn=SimpleNamespace(identity='write',instructions='',tools=[],background=False,call=AsyncMock())
    with pytest.raises(ValueError,match='incomplete'):
        asyncio.run(model.generate([],'hello',planning_turn=turn))
    turn.call.assert_not_awaited()


def test_absent_finish_reason_retains_legacy_compatibility(route):
    model,_=model_for([response('{"text":"hello"}',None)])
    assert asyncio.run(model.generate([],'hello'))['text']=='hello'


@pytest.mark.parametrize('repair',[
    response('{broken again'),response('{"text":"x"}','length'),
    response('{"text":42}'),response('{"text":"x","image_descriptions":[]}')])
def test_repair_stays_bounded_and_strict_with_images(route,repair):
    model,client=model_for([response('{broken'),repair])
    with pytest.raises(ValueError):
        asyncio.run(model.generate([{'role':'user','content':'图片','vision_ids':['pic-1']}],'图片'))
    assert len(client.calls)==2


def test_stop_tracks_external_inbox_wait_before_closing_ledger(bot):
    entered,release=threading.Event(),threading.Event()
    original=bot.store.accept
    def accept(*args,**kwargs):
        entered.set()
        assert release.wait(2)
        return original(*args,**kwargs)
    async def check():
        with patch.object(bot.store,'accept',side_effect=accept):
            caller=asyncio.create_task(bot.ingest(event()))
            try:
                await wait_until(entered.is_set)
                stopping=asyncio.create_task(bot.stop())
                await asyncio.sleep(.02)
                assert not stopping.done() and not bot.closed
                release.set()
                await stopping
                await asyncio.gather(caller,return_exceptions=True)
                assert not bot.database_jobs and not bot.operation_jobs and bot.closed
            finally: release.set()
    asyncio.run(check())


def test_format_repair_cannot_change_saved_operation_claims(route):
    model,_=model_for([response('{"text":"操作"未确认""}'),response('{"text":"操作已保存"}')])
    with pytest.raises(ValueError,match='invalid_json'):
        asyncio.run(model.generate([],'hello'))
