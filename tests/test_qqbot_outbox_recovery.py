"""Exercise real SQLite rollback and lease recovery without a live model or QQ."""
import asyncio
import json
import sqlite3
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from h2.config import H2Configuration
from h2.connection import H2Connection
from h2.events import DataReceived, RequestReceived, StreamEnded
import pytest
from httpcore._async.connection_pool import AsyncPoolRequest
from httpcore._async.http2 import AsyncHTTP2Connection

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_reminders import iso
from tests.test_qqbot import Clock, Transport, event
from tests.test_qqbot_planning import occurrence


@pytest.fixture
def route():
    with patch('gateway.qqbot_model.model_config.resolve',return_value=SimpleNamespace(
            base_url='https://model.invalid/v1',api_key='offline',model='offline')):
        yield


def make_runtime(path, clock, client, *, reply_client=None):
    config = QQConfig(enabled=True,account_id='12345',owner_id='67890',assistant_id='role',
        token='x'*32,debounce_seconds=0,planning_enabled=True,store_path=str(path))
    runtime = QQRuntime(config,client=client,transport=Transport(),now=clock,
                        exporter=lambda *a:None,reply_client=reply_client)
    runtime.model.context_builder = lambda *a,**kw:''
    assert runtime.activate()
    return runtime


def model_client(requests, status=200):
    def handle(request):
        assert request.url.path == '/v1/chat/completions'
        requests.append(request)
        if status != 200:
            return httpx.Response(status)
        return httpx.Response(200,json={'choices':[{'finish_reason':'stop',
            'message':{'content':'离线生成的原回复'}}]})
    return httpx.AsyncClient(transport=httpx.MockTransport(handle))


def at(runtime, clock, instant):
    clock.value = instant
    assert runtime.store.acquire(runtime.owner,clock())


def reject_queue(runtime, kind):
    runtime.store.conn.execute(f"CREATE TRIGGER reject_queue BEFORE INSERT ON outbox "
        f"WHEN NEW.kind='{kind}' BEGIN SELECT RAISE(ABORT,'offline rollback'); END")


@pytest.mark.parametrize('status',[200,503])
def test_private_persistent_rollback_keeps_one_model_request(route,tmp_path,status):
    async def run():
        requests, clock = [], Clock()
        start = clock()
        async with model_client(requests,status) as client:
            bot = make_runtime(tmp_path/'qq.db',clock,client)
            try:
                await bot.ingest(event(1,'一条消息'))
                bot.store.conn.execute("CREATE TRIGGER reject_queue BEFORE UPDATE OF status ON inbox "
                    "WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'offline rollback'); END")
                with patch.object(bot.store,'queue',wraps=bot.store.queue) as queue:
                    for second in (0,1,3,7,15):
                        at(bot,clock,start+second)
                        with pytest.raises(sqlite3.IntegrityError,match='offline rollback'):
                            await bot.reply_once()
                        await bot.reply_once()
                        assert not bot.store.counts() and bot.store.pending()
                        assert len(requests) == 1
                    assert queue.call_count == 5
                    bot.store.conn.execute('DROP TRIGGER reject_queue')
                    at(bot,clock,start+74)
                    await bot.reply_once()
                    assert queue.call_count == 5
                    at(bot,clock,start+75)
                    await bot.reply_once()
                    await bot.send_once(); await bot.send_once()
                    assert queue.call_count == 6 and len(requests) == 1
                assert not bot.store.pending()
                assert len(bot.transport.sent) == 1
                assert ('离线生成的原回复' if status == 200 else '暂时没能处理') in bot.transport.sent[0][0]['data']['text']
            finally:
                await bot.stop()
    asyncio.run(run())


def test_private_restart_does_not_replay_or_swallow_a_new_input(route,tmp_path):
    async def run():
        requests, clock = [], Clock()
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            first = make_runtime(path,clock,client)
            try:
                await first.ingest(event(1,'旧消息'))
                reject_queue(first,'reply')
                with pytest.raises(sqlite3.IntegrityError):
                    await first.reply_once()
            finally:
                await first.stop()
            second = make_runtime(path,clock,client)
            try:
                second.store.conn.execute('DROP TRIGGER reject_queue')
                await second.ingest(event(2,'新消息'))
                await second.reply_once(); await second.send_once()
                assert len(requests) == 1 and second.store.pending()
                assert '上次处理' in second.transport.sent[0][0]['data']['text']
                await second.reply_once(); await second.send_once()
                assert len(requests) == 2 and not second.store.pending()
                assert '新消息'.encode() in requests[-1].content
                assert len(second.transport.sent) == 2
            finally:
                await second.stop()
    asyncio.run(run())


def test_takeover_during_media_preparation_generates_normal_reply(route,tmp_path):
    async def run():
        requests, clock = [], Clock()
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            first = make_runtime(path,clock,client)
            second = None
            try:
                await first.ingest(event(1,'交接时仍应正常回复'))

                async def take_over(history, selected):
                    nonlocal second
                    clock.advance(31)
                    second = make_runtime(path,clock,client)
                    await second.reply_once(); await second.send_once()
                    return history

                with patch.object(first.media,'prepare',side_effect=take_over):
                    await first.reply_once()
                assert len(requests) == 1
                assert second.transport.sent[0][0]['data']['text'] == '离线生成的原回复'
                assert first.transport.sent == [] and not second.store.pending()
            finally:
                await first.stop()
                if second is not None:
                    await second.stop()
    asyncio.run(run())


def test_shutdown_after_reservation_but_before_model_preserves_reply(route,tmp_path):
    async def run():
        requests, clock = [], Clock()
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            first = make_runtime(path,clock,client)
            reserved = asyncio.Event()
            db_call = first.db_call

            async def pause_after_reservation(function, *args, **kwargs):
                result = await db_call(function,*args,**kwargs)
                if function == first.store.reserve_reply:
                    assert result is True
                    reserved.set()
                    await asyncio.Future()
                return result

            try:
                await first.ingest(event(1,'重启前还没调用模型'))
                with patch.object(first,'db_call',side_effect=pause_after_reservation):
                    reply = asyncio.create_task(first.reply_once())
                    await asyncio.wait_for(reserved.wait(),2)
                    await first.stop()
                    assert reply.cancelled() and not requests
            finally:
                await first.stop()
            second = make_runtime(path,clock,client)
            try:
                await second.reply_once(); await second.send_once()
                assert len(requests) == 1
                assert second.transport.sent[0][0]['data']['text'] == '离线生成的原回复'
                assert not second.store.pending()
            finally:
                await second.stop()
    asyncio.run(run())


@pytest.mark.parametrize('loss',['expiry','takeover','handoff_after_read'])
def test_lost_lease_after_reservation_blocks_old_model_request(route,tmp_path,loss):
    async def run():
        requests, clock = [], Clock()
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            first = make_runtime(path,clock,client)
            second = None
            db_call = first.db_call

            async def lose_after_reservation(function, *args, **kwargs):
                nonlocal second
                result = await db_call(function,*args,**kwargs)
                if function == first.store.reserve_reply and result and loss != 'handoff_after_read':
                    clock.advance(31)
                    if loss == 'takeover':
                        second = make_runtime(path,clock,client)
                if function == first.store.authority_deadline and loss == 'handoff_after_read' and second is None:
                    assert result > clock()
                    second = QQRuntime(first.config,client=client,transport=Transport(),now=clock)
                    second.store.release(first.owner)
                    assert second.activate()
                return result

            try:
                await first.ingest(event(1,'租约失效后由新实例处理'))
                with patch.object(first,'db_call',side_effect=lose_after_reservation), \
                     patch.object(first.model,'generate',wraps=first.model.generate) as generate:
                    await first.reply_once()
                    generate.assert_not_awaited()
                assert not requests and first.transport.sent == []
                if second is None:
                    second = make_runtime(path,clock,client)
                await second.reply_once(); await second.send_once(); await second.send_once()
                assert not second.store.pending() and len(second.transport.sent) == 1
                text = second.transport.sent[0][0]['data']['text']
                if loss != 'expiry':
                    assert not requests and '上次处理' in text
                else:
                    assert len(requests) == 1 and text == '离线生成的原回复'
            finally:
                await first.stop()
                if second is not None:
                    await second.stop()
    asyncio.run(run())


def test_losing_authority_during_context_prevents_http_request(route,tmp_path):
    async def run():
        requests, clock = [], Clock()
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            first = make_runtime(path,clock,client)
            try:
                def prepare_context(*args, **kwargs):
                    first.store.release(first.owner)
                    return ''

                first.model.context_builder = prepare_context
                await first.ingest(event(1,'准备上下文期间交接'))
                await first.reply_once()
                assert not requests and first.transport.sent == []
            finally:
                await first.stop()
            second = make_runtime(path,clock,client)
            try:
                await second.reply_once(); await second.send_once()
                assert len(requests) == 1 and not second.store.pending()
                assert second.transport.sent[0][0]['data']['text'] == '离线生成的原回复'
            finally:
                await second.stop()
    asyncio.run(run())


def test_losing_authority_after_first_request_prevents_format_repair(route,tmp_path):
    async def run():
        clock, requests = Clock(), []

        def respond(request):
            requests.append(request)
            clock.advance(31)
            return httpx.Response(200,json={'choices':[{'finish_reason':'stop',
                'message':{'content':'{"send":true,"text":'}}]})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            bot = make_runtime(tmp_path/'qq.db',clock,client)
            try:
                await bot.ingest(event(1,'第一份模型响应回来前失去租约'))
                await bot.reply_once()
                assert len(requests) == 1
                assert not bot.store.counts() and bot.store.pending()
                assert bot.store.conn.execute('SELECT generation_key FROM inbox').fetchone()[0] == 'reply:1:1'
            finally:
                await bot.stop()
    asyncio.run(run())


@pytest.mark.parametrize('stage',['initial','repair'])
@pytest.mark.parametrize('ending',['keep','renew','expire','shutdown'])
def test_model_request_checks_authority_after_real_connection_pool_wait(tmp_path,stage,ending):
    async def run():
        hold_entered, release_hold = asyncio.Event(), asyncio.Event()
        model_entered, release_model = asyncio.Event(), asyncio.Event()
        hold_queued, model_queued = asyncio.Event(), asyncio.Event()
        model_headers, writers = [], set()
        valid = '{"send":true,"text":"他说\\"你好\\"","sticker_ids":[]}'

        async def handle(reader, writer):
            writers.add(writer)
            try:
                while not reader.at_eof():
                    headers = (await reader.readuntil(b'\r\n\r\n')).split(b'\r\n')
                    method, path, _ = headers[0].split()
                    fields = dict(line.lower().split(b':',1) for line in headers[1:] if line)
                    if method == b'POST':
                        # Count headers even if the request body never arrives.
                        model_headers.append(path)
                    await reader.readexactly(int(fields.get(b'content-length',0)))
                    if path == b'/hold':
                        hold_entered.set()
                        await release_hold.wait()
                        body = b'{}'
                    else:
                        content = valid
                        if stage == 'repair' and len(model_headers) == 1:
                            model_entered.set()
                            await release_model.wait()
                            content = '{"send":true,"text":"他说"你好"","sticker_ids":[]}'
                        body = json.dumps({'choices':[{'finish_reason':'stop',
                            'message':{'content':content}}]}).encode()
                    writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: '
                                 + str(len(body)).encode() + b'\r\n\r\n' + body)
                    await writer.drain()
            except (asyncio.IncompleteReadError, ConnectionError):
                return
            finally:
                writers.discard(writer)
                writer.close()

        wait_for_connection = AsyncPoolRequest.wait_for_connection

        async def observe_wait(request, *args, **kwargs):
            if request.connection is None:
                if request.request.url.target == b'/hold':
                    hold_queued.set()
                elif request.request.url.target == b'/v1/chat/completions':
                    model_queued.set()
            return await wait_for_connection(request,*args,**kwargs)

        clock = Clock()
        server = await asyncio.start_server(handle,'127.0.0.1',0)
        base = f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}'
        upstream = SimpleNamespace(base_url=base+'/v1',api_key='offline',model='offline')
        path = tmp_path/'qq.db'
        async with server, httpx.AsyncClient(trust_env=False,http1=False,http2=True) as shared, \
                httpx.AsyncClient(trust_env=False,
                limits=httpx.Limits(max_connections=1,max_keepalive_connections=1)) as client:
            bot = make_runtime(path,clock,shared,reply_client=client)
            tasks = []
            try:
                await bot.ingest(event(1,'连接池等待期间检查租约'))
                with patch('gateway.qqbot_model.model_config.resolve',return_value=upstream), \
                     patch.object(AsyncPoolRequest,'wait_for_connection',observe_wait):
                    if stage == 'initial':
                        blocker = asyncio.create_task(client.get(base+'/hold'))
                        tasks.append(blocker)
                        await asyncio.wait_for(hold_entered.wait(),3)
                        reply = asyncio.create_task(bot.reply_once())
                        tasks.append(reply)
                    else:
                        reply = asyncio.create_task(bot.reply_once())
                        tasks.append(reply)
                        await asyncio.wait_for(model_entered.wait(),3)
                        blocker = asyncio.create_task(client.get(base+'/hold'))
                        tasks.append(blocker)
                        await asyncio.wait_for(hold_queued.wait(),3)
                        release_model.set()
                        await asyncio.wait_for(hold_entered.wait(),3)
                    await asyncio.wait_for(model_queued.wait(),3)
                    before_release = len(model_headers)
                    assert before_release == (1 if stage == 'repair' else 0)
                    if ending == 'expire':
                        clock.advance(31)
                    elif ending == 'renew':
                        clock.advance(20)
                        await bot.renew_once()
                        clock.advance(11)
                        assert bot.store.owns(bot.owner,clock())
                    elif ending == 'shutdown':
                        await bot.stop()
                        assert reply.cancelled()
                    release_hold.set()
                    await asyncio.wait_for(blocker if ending == 'shutdown' else asyncio.gather(*tasks),3)
                    if ending == 'shutdown':
                        assert len(model_headers) == before_release
                        successor = make_runtime(path,clock,shared,reply_client=client)
                        try:
                            await successor.reply_once(); await successor.send_once()
                            text = successor.transport.sent[0][0]['data']['text']
                            if stage == 'initial':
                                assert len(model_headers) == 1 and text == '他说"你好"'
                            else:
                                assert len(model_headers) == 1 and '上次处理' in text
                        finally:
                            await successor.stop()
                    elif ending == 'expire':
                        assert len(model_headers) == before_release
                        assert not bot.store.counts() and bot.store.pending()
                        generation_key = bot.store.conn.execute('SELECT generation_key FROM inbox').fetchone()[0]
                        assert bool(generation_key) == (stage == 'repair')
                    else:
                        assert len(model_headers) == before_release + 1
                        await bot.send_once()
                        assert bot.transport.sent[0][0]['data']['text'] == '他说"你好"'
            finally:
                release_hold.set()
                release_model.set()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks,return_exceptions=True)
                await bot.stop()
                for writer in tuple(writers):
                    writer.close()
    asyncio.run(run())


def test_private_request_cannot_enter_the_http2_write_queue(tmp_path):
    async def run():
        queued = asyncio.Event()
        paths = []
        connections = 0

        async def handle(reader, writer):
            nonlocal connections
            connections += 1
            protocol = H2Connection(config=H2Configuration(client_side=False,header_encoding='ascii'))
            protocol.initiate_connection()
            writer.write(protocol.data_to_send())
            await writer.drain()
            try:
                while data := await reader.read(65536):
                    for message in protocol.receive_data(data):
                        if isinstance(message,RequestReceived):
                            paths.append(dict(message.headers)[':path'])
                        elif isinstance(message,DataReceived):
                            protocol.acknowledge_received_data(message.flow_controlled_length,message.stream_id)
                        elif isinstance(message,StreamEnded):
                            protocol.send_headers(message.stream_id,[(':status','200'),('content-type','application/json')])
                            protocol.send_data(message.stream_id,b'{"choices":[{"message":{"content":"h2-ok"}}]}',end_stream=True)
                    writer.write(protocol.data_to_send())
                    await writer.drain()
            finally:
                writer.close()

        server = await asyncio.start_server(handle,'127.0.0.1',0)
        base = f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}'
        upstream = SimpleNamespace(base_url=base+'/v1',api_key='offline',model='offline')
        clock = Clock()
        db_path = tmp_path/'qq.db'
        connection = None
        write_outgoing = AsyncHTTP2Connection._write_outgoing_data

        async def observe_write(current, request):
            nonlocal connection
            connection = current
            if request.method == b'POST':
                queued.set()
            await write_outgoing(current,request)

        async with server, httpx.AsyncClient(trust_env=False,http1=False,http2=True,
                limits=httpx.Limits(max_connections=1)) as client:
            first = make_runtime(db_path,clock,client)
            tasks = []
            try:
                with patch('gateway.qqbot_model.model_config.resolve',return_value=upstream), \
                     patch.object(AsyncHTTP2Connection,'_write_outgoing_data',observe_write):
                    response = await client.get(base+'/warm')
                    assert response.http_version == 'HTTP/2'
                    await first.ingest(event(1,'等待 HTTP/2 写锁时失去运行权'))
                    async with connection._write_lock:
                        reply = asyncio.create_task(first.reply_once())
                        waiter = asyncio.create_task(queued.wait())
                        tasks.extend((reply,waiter))
                        done, _ = await asyncio.wait(tasks,timeout=3,return_when=asyncio.FIRST_COMPLETED)
                        assert done
                        await first.db_call(first.store.release,first.owner)
                    await asyncio.wait_for(reply,3)
                    assert paths == ['/warm']
                    assert not queued.is_set()
                    assert (await client.get(base+'/still-usable')).http_version == 'HTTP/2'
                    assert paths == ['/warm','/still-usable'] and connections == 1
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks,return_exceptions=True)
                await first.stop()
    asyncio.run(run())


def schedule(bot, kind, due):
    if kind == 'reminder':
        bot.reminders.store.save(dict(content='原始独立提醒',at=iso(due),repeat='once'),
                                 'test-reminder',due-60)
    else:
        bot.planning.preferences.save(10,dict(start=True,end=False,version=0),due-60)


async def scan(bot,kind):
    if kind == 'reminder':
        await bot.reminders.scan()
    else:
        await bot.planning.scan()


@pytest.mark.parametrize('kind',['reminder','planning'])
@pytest.mark.parametrize('restart',[False,True])
def test_timed_reminders_only_generate_once_during_queue_recovery(route,tmp_path,kind,restart):
    async def run():
        requests, clock = [], Clock()
        due = clock()+60
        path = tmp_path/'qq.db'
        row = occurrence(due)
        async with model_client(requests) as client:
            bot = make_runtime(path,clock,client)
            try:
                schedule(bot,kind,due)
                at(bot,clock,due)
                reject_queue(bot,kind)
                with patch('gateway.planning.today_board',return_value={'progress':[row],'attention':[]}):
                    await scan(bot,kind)
                    assert len(requests) == 1 and bot.store.counts() == {}
                    at(bot,clock,due+10)
                    await scan(bot,kind)
                    assert len(requests) == 1 and bot.store.counts() == {}
                    if restart:
                        await bot.stop()
                        bot = make_runtime(path,clock,client)
                    bot.store.conn.execute('DROP TRIGGER reject_queue')
                    at(bot,clock,due+20)
                    await scan(bot,kind)
                    await scan(bot,kind)
                assert bot.store.counts() == {'queued':1} and len(requests) == 1
                summary = bot.store.conn.execute('SELECT summary FROM outbox').fetchone()[0]
                if restart:
                    assert ('原始独立提醒' if kind == 'reminder' else '阅读') in summary
                else:
                    assert summary == '离线生成的原回复'
            finally:
                await bot.stop()
    asyncio.run(run())


@pytest.mark.parametrize(('kind','attempts','stopped_at'),[
    ('reminder',(0,1,3,7,15),16),('planning',(0,10,20,30,40),50)])
@pytest.mark.parametrize('restart',[False,True])
def test_timed_reminder_write_cap_and_expiry(route,tmp_path,kind,attempts,stopped_at,restart):
    async def run():
        requests, clock = [], Clock()
        due = clock()+60
        async with model_client(requests) as client:
            path = tmp_path/'qq.db'
            bot = make_runtime(path,clock,client)
            try:
                schedule(bot,kind,due)
                reject_queue(bot,kind)
                row = occurrence(due)
                with patch('gateway.planning.today_board',return_value={'progress':[row],'attention':[]}):
                    for index, second in enumerate(attempts):
                        at(bot,clock,due+second)
                        with patch.object(bot.store,'queue',wraps=bot.store.queue) as queue:
                            await scan(bot,kind)
                            assert queue.call_count == 1
                        if restart and index in {1,4}:
                            await bot.stop()
                            bot = make_runtime(path,clock,client)
                            with patch.object(bot.store,'queue',wraps=bot.store.queue) as queue:
                                await scan(bot,kind)
                                queue.assert_not_called()
                    bot.store.conn.execute('DROP TRIGGER reject_queue')
                    with patch.object(bot.store,'queue',wraps=bot.store.queue) as queue:
                        at(bot,clock,due+stopped_at)
                        await scan(bot,kind)
                        at(bot,clock,due+61)
                        await scan(bot,kind)
                        queue.assert_not_called()
                assert len(requests) == 1 and bot.store.counts() == {}
            finally:
                await bot.stop()
    asyncio.run(run())


@pytest.mark.parametrize('recovery',['retry','restart','expire'])
def test_parent_queue_rollback_preserves_the_followup_it_booked(route,tmp_path,recovery):
    async def run():
        requests, clock = [], Clock()
        due = clock()+60
        row = occurrence(due)
        path = tmp_path/'qq.db'
        async with model_client(requests) as client:
            bot = make_runtime(path,clock,client)
            calls = []

            async def generate(history, query, planning_turn):
                kind = planning_turn.event['kind']
                calls.append(kind)
                if kind == 'start':
                    await planning_turn.call('planning_read',{})
                    booked = await planning_turn.call('planning_next_reminder',{
                        'occurrence_id':row['id'],'at':iso(due+120),'reason':'晚点问进度'})
                    assert booked['saved'], booked
                return dict(send=True,text=kind,sticker_ids=[])

            try:
                bot.model = SimpleNamespace(generate=generate)
                schedule(bot,'planning',due)
                at(bot,clock,due)
                reject_queue(bot,'planning')
                with patch('gateway.planning.today_board',return_value={'progress':[row],'attention':[]}), \
                     patch('gateway.planning.get_occurrence',return_value=row):
                    await bot.planning.scan()
                    booking = bot.planning.get('followups')
                    assert booking and not bot.store.counts()
                    at(bot,clock,due+10)
                    await bot.planning.scan()
                    assert bot.planning.get('followups') == booking
                    if recovery == 'expire':
                        at(bot,clock,due+61)
                        await bot.planning.scan(); await bot.send_once()
                        assert bot.planning.get('followups') == {}
                        assert calls == ['start'] and bot.transport.sent == []
                        return
                    if recovery == 'restart':
                        await bot.stop()
                        bot = make_runtime(path,clock,client)
                        bot.model = SimpleNamespace(generate=generate)
                    bot.store.conn.execute('DROP TRIGGER reject_queue')
                    at(bot,clock,due+20)
                    await bot.planning.scan(); await bot.send_once()
                    at(bot,clock,due+120)
                    await bot.planning.scan(); await bot.send_once(); await bot.send_once()
                assert calls == ['start','followup']
                sent = [msg[0]['data']['text'] for msg in bot.transport.sent]
                assert len(sent) == 2 and sent[1] == 'followup'
                if recovery == 'restart':
                    assert '下次会在' in sent[0]
                else:
                    assert sent[0] == 'start'
            finally:
                await bot.stop()
    asyncio.run(run())


@pytest.mark.parametrize('kind',['reminder','planning'])
def test_cancelled_reminder_cannot_reuse_a_cached_payload(route,tmp_path,kind):
    async def run():
        requests, clock = [], Clock()
        due = clock()+60
        row = occurrence(due)
        async with model_client(requests) as client:
            bot = make_runtime(tmp_path/'qq.db',clock,client)
            try:
                schedule(bot,kind,due)
                at(bot,clock,due)
                reject_queue(bot,kind)
                with patch('gateway.planning.today_board',return_value={'progress':[row],'attention':[]}):
                    await scan(bot,kind)
                    assert len(requests) == 1 and bot.store.counts() == {}
                    if kind == 'reminder':
                        plan = bot.reminders.store.plans()[0]
                        bot.reminders.store.save(dict(id=plan['id'],version=plan['version'],action='cancel'),
                                                 'cancel-test-reminder',clock())
                    else:
                        row['status'] = 'completed'
                    bot.store.conn.execute('DROP TRIGGER reject_queue')
                    at(bot,clock,due+10)
                    await scan(bot,kind); await bot.send_once()
                assert len(requests) == 1 and bot.store.counts() == {}
                assert bot.transport.sent == []
            finally:
                await bot.stop()
    asyncio.run(run())
