"""Regressions for the three independently reported incoming-media defects."""
import asyncio
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
import sqlite3
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
import zlib

import httpx
from PIL import Image

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_media import MediaError, MediaLoader, static_image
from gateway.qqbot_store import QQStore
from gateway.qqbot_transport import OneBotConnection, NotSubmitted
from test_qqbot_transport import Socket


def png(*, corrupt=False):
    output = BytesIO()
    Image.new('RGB',(16,12),'green').save(output,format='PNG')
    data = output.getvalue()
    if corrupt:
        payload = b'Comment\0\x01invalid-compression-method'
        chunk = (struct.pack('>I',len(payload)) + b'zTXt' + payload
                 + struct.pack('>I',zlib.crc32(b'zTXt'+payload)))
        data = data[:-12] + chunk + data[-12:]
    return data


def text(value):
    return {'type':'text','data':{'text':value}}


def image():
    return {'type':'image','data':{'url':'https://gchat.qpic.cn/control?rkey=not-to-export'}}


def event(parts,mid=1,**changes):
    return {'post_type':'message','message_type':'private','sub_type':'friend',
            'self_id':12345,'user_id':67890,'message_id':mid,'message':parts,**changes}


class ControlAttachmentTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.config = QQConfig(enabled=True,token='x'*32,account_id='12345',owner_id='67890',
            assistant_id='media-fix',store_path=str(Path(self.tmp.name)/'qq.sqlite'),timezone='UTC',debounce_seconds=0)
        self.store = QQStore(self.config.store_path,'media-fix')
        self.model = SimpleNamespace(generate=AsyncMock(return_value={'send':True,'text':'普通回复','sticker_ids':[]}))
        self.wire = SimpleNamespace(ready=True,close=AsyncMock(),
                                    send=AsyncMock(return_value=('confirmed','ack',None)))
        self.exported = []
        self.runtime = QQRuntime(self.config,store=self.store,model=self.model,transport=self.wire,
            now=lambda:100.0,exporter=lambda c,k,row:self.exported.append((k,dict(row))))
        self.runtime.activate()

    async def asyncTearDown(self):
        await self.runtime.stop()
        self.tmp.cleanup()

    async def test_all_control_actions_work_with_array_or_cq_attachments(self):
        attachments = [image(), {'type':'face','data':{'id':14}},
                       {'type':'mface','data':{'summary':'委屈'}}]
        commands = ['暂停主动消息','恢复主动消息','今天先别找我','主动消息状态']
        for mid,(command,attachment,first) in enumerate(
                ((c,a,f) for c in commands for a in attachments for f in (True,False)),1):
            with self.subTest(command=command,kind=attachment['type'],first=first):
                self.store.control('pause' if command=='恢复主动消息' else 'resume',100.0)
                parts = [attachment,text(command)] if first else [text(command),attachment]
                self.assertTrue(await self.runtime.ingest(event(parts,mid)))
                self.assertFalse(self.store.pending())
                state = self.store.state()
                if command=='暂停主动消息':
                    self.assertTrue(state['paused'])
                elif command=='恢复主动消息':
                    self.assertFalse(state['paused'])
                    self.assertEqual(state['silence_until'],0)
                elif command=='今天先别找我':
                    self.assertGreater(state['silence_until'],100)
                task = self.store.conn.execute('SELECT task_key FROM outbox ORDER BY id DESC LIMIT 1').fetchone()
                self.assertEqual(task['task_key'],f'control:{mid}')
        await self.runtime.ingest(event('暂停主动消息[CQ:face,id=14]',25))
        self.assertTrue(self.store.state()['paused'])
        await self.runtime.ingest(event('[CQ:image,file=opaque.image]今天先别找我',26))
        self.assertGreater(self.store.state()['silence_until'],100)
        await self.runtime.reply_once()
        self.model.generate.assert_not_awaited()
        self.assertEqual(self.store.conn.execute('SELECT count(*) FROM incoming_media WHERE descriptions IS NULL').fetchone()[0],0)

    async def test_control_skips_image_fetch_but_finalizes_export_atomically(self):
        self.runtime.media.prepare = AsyncMock(side_effect=AssertionError('Control must not fetch images'))
        await self.runtime.ingest(event([text('暂停主动消息'),image()]))
        await self.runtime.ingest(event([text('普通的后续文字')],2))
        rows = self.store.exports(100)
        self.assertEqual(len(rows),2)
        self.assertIn('未读取图片画面',rows[0]['content'])
        self.assertNotIn('qpic.cn',rows[0]['content'])
        self.assertEqual(rows[1]['content'],'普通的后续文字')
        media = self.store.conn.execute('SELECT * FROM incoming_media').fetchone()
        self.assertEqual(media['parts'],'[]')
        self.assertIsNotNone(media['descriptions'])
        await self.runtime.send_once()
        self.wire.send.assert_awaited_once()
        self.assertEqual(self.store.counts(),{'confirmed':1})
        self.runtime.media.prepare.assert_not_awaited()
        await self.runtime.export_once()
        self.assertEqual(len(self.exported),3)
        self.assertIn('未读取图片画面',self.exported[0][1]['content'])

    async def test_control_replay_and_restart_keep_final_description_and_export_payload(self):
        parts = [text('暂停主动消息'),image()]
        await self.runtime.ingest(event(parts))
        before = self.store.exports(100)[0]
        revision = self.store.state()['revision']
        self.assertFalse(await self.runtime.ingest(event(parts)))
        self.assertEqual(self.store.state()['revision'],revision)
        reopened = QQStore(self.config.store_path,'media-fix')
        try:
            self.assertEqual(reopened.exports(100)[0],before)
            self.assertFalse(reopened.pending())
            self.assertEqual(reopened.counts(),{'queued':1})
        finally:
            reopened.close()

    async def test_failed_control_transaction_does_not_leave_attachment_blocking_export(self):
        self.store.conn.execute("CREATE TEMP TRIGGER fail_control BEFORE INSERT ON outbox "
                                "BEGIN SELECT RAISE(ABORT,'test failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            await self.runtime.ingest(event([text('暂停主动消息'),image()]))
        self.assertFalse(self.store.state()['paused'])
        for table in ('incoming_media','history','inbox','outbox'):
            self.assertEqual(self.store.conn.execute('SELECT count(*) FROM '+table).fetchone()[0],0)
        self.store.conn.execute('DROP TRIGGER fail_control')
        self.assertTrue(await self.runtime.ingest(event([text('暂停主动消息'),image()])))
        self.assertEqual(len(self.store.exports(100)),1)

    async def test_attachment_name_or_partial_phrase_cannot_authorize_control(self):
        cases = [[{'type':'mface','data':{'summary':'暂停主动消息'}}],
                 [text('请问能暂停主动消息吗'),image()],
                 [text('暂停主动消息[CQ:face,id=14]')],
                 [text('这是图片'),{'type':'image','data':{'summary':'今天先别找我'}}]]
        for mid,parts in enumerate(cases,1):
            with self.subTest(mid=mid):
                self.assertTrue(await self.runtime.ingest(event(parts,mid)))
                self.assertFalse(self.store.state()['paused'])
                self.assertEqual(self.store.state()['silence_until'],0)
        self.assertTrue(self.store.pending())
        self.assertEqual(self.store.counts(),{})

    async def test_wrong_sender_control_with_image_is_rejected_before_storing(self):
        self.assertFalse(await self.runtime.ingest(event([text('暂停主动消息'),image()],user_id=11111)))
        self.assertFalse(self.store.state()['paused'])
        self.assertEqual(self.store.history(),[])


class DecodeIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def test_lazy_png_metadata_error_is_a_media_error(self):
        with Image.open(BytesIO(png(corrupt=True))) as source:
            self.assertEqual(source.size,(16,12))
        with self.assertRaisesRegex(MediaError,'image_decode_failed'):
            static_image(png(corrupt=True))
        self.assertTrue(static_image(png()).startswith('data:image/jpeg;base64,'))

    async def test_corrupt_image_in_middle_preserves_both_other_images_and_text(self):
        seen = []
        async def http(request):
            seen.append(request.url.path)
            return httpx.Response(200,content=png(corrupt=request.url.path=='/bad'))
        parts = [{'type':'image','label':'图片／表情包','url':'https://gchat.qpic.cn/'+name}
                 for name in ('one','bad','two')]
        parts.insert(2,{'type':'text','text':'请继续看可用图片'})
        row = {'id':1,'role':'user','content':'输入文字','media_parts':parts}
        async with httpx.AsyncClient(transport=httpx.MockTransport(http)) as client:
            prepared = (await MediaLoader(client,None).prepare([row],{1}))[0]
        self.assertEqual(seen,['/one','/bad','/two'])
        self.assertEqual(prepared['vision_ids'],['1:0','1:3'])
        self.assertEqual(sum(p['type']=='image_url' for p in prepared['vision_content']),2)
        self.assertIn('请继续看可用图片',json.dumps(prepared,ensure_ascii=False))
        self.assertIn('不能确认',prepared['media_notes'][1]['description'])

    async def test_cancel_and_unexpected_programming_errors_are_not_hidden_as_bad_images(self):
        for error in (asyncio.CancelledError(),RuntimeError('unexpected implementation error')):
            with self.subTest(kind=type(error).__name__):
                with patch('gateway.qqbot_media.ImageOps.exif_transpose',side_effect=error):
                    with self.assertRaises(type(error)):
                        static_image(png())


class ImageQueryTransportTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.config = QQConfig(enabled=True,token='x'*32,account_id='12345',owner_id='67890',action_timeout=1)
        self.connection = OneBotConnection(self.config,AsyncMock())
        self.socket = Socket()
        self.serving = asyncio.create_task(self.connection.serve(self.socket))
        login = await asyncio.wait_for(self.socket.output.get(),1)
        await self.socket.ack(login,{'user_id':12345})
        status = await asyncio.wait_for(self.socket.output.get(),1)
        await self.socket.ack(status,{'online':True})
        async with asyncio.timeout(1):
            while not self.connection.ready:
                await asyncio.sleep(0)

    async def asyncTearDown(self):
        if not self.serving.done():
            await self.socket.close(1000)
        await asyncio.wait_for(self.serving,1)

    async def send_and_confirm(self):
        sending = asyncio.create_task(self.connection.send([text('继续正常回复')]))
        request = await asyncio.wait_for(self.socket.output.get(),1)
        self.assertEqual(request['action'],'send_private_msg')
        await self.socket.ack(request,{'message_id':42})
        self.assertEqual(await asyncio.wait_for(sending,1),('confirmed','42',None))

    async def test_canceled_image_query_late_echo_does_not_break_other_query_or_send(self):
        first = asyncio.create_task(self.connection.action('get_image',{'file':'slow.image'}))
        old = await self.socket.output.get()
        second = asyncio.create_task(self.connection.action('get_image',{'file':'next.image'}))
        current = await self.socket.output.get()
        first.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await first
        self.assertTrue(self.connection.ready)
        self.assertNotIn(old['echo'],self.connection.pending)
        self.assertIn(current['echo'],self.connection.pending)
        self.assertIsNone(self.connection.close_task)
        await self.socket.ack(old,{'url':'https://gchat.qpic.cn/late'})
        await self.socket.ack(current,{'url':'https://gchat.qpic.cn/current'})
        self.assertEqual((await asyncio.wait_for(second,1))['data']['url'],'https://gchat.qpic.cn/current')
        self.assertEqual(self.connection.pending,{})
        self.assertEqual(self.socket.closed,[])
        await self.send_and_confirm()

    async def test_native_image_action_timeout_keeps_socket_and_original_exception(self):
        self.connection.config = replace(self.config,action_timeout=.05)
        querying = asyncio.create_task(self.connection.action('get_image',{'file':'slow.image'}))
        old = await self.socket.output.get()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(querying,1)
        self.assertTrue(self.connection.ready)
        self.assertEqual(self.connection.pending,{})
        self.assertIsNone(self.connection.close_task)
        await self.socket.ack(old,{'url':'https://gchat.qpic.cn/late'})
        await self.send_and_confirm()

    async def test_image_query_write_lock_timeout_is_not_submitted_and_keeps_socket(self):
        self.connection.config = replace(self.config,action_timeout=.05)
        await self.connection.write_lock.acquire()
        try:
            with self.assertRaisesRegex(NotSubmitted,'write_lock_timeout'):
                await self.connection.action('get_image',{'file':'waiting.image'})
        finally:
            self.connection.write_lock.release()
        self.assertTrue(self.socket.output.empty())
        self.assertEqual(self.connection.pending,{})
        self.assertTrue(self.connection.ready)
        await self.send_and_confirm()

    async def test_cancel_during_incomplete_image_write_still_closes_unreliable_socket(self):
        started, release = asyncio.Event(), asyncio.Event()
        async def slow_write(payload):
            started.set()
            await release.wait()
        self.socket.send_json = slow_write
        querying = asyncio.create_task(self.connection.action('get_image',{'file':'partial.image'}))
        await asyncio.wait_for(started.wait(),1)
        querying.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await querying
        await asyncio.wait_for(self.serving,1)
        self.assertFalse(self.connection.ready)
        self.assertIn(1011,self.socket.closed)

    async def test_submitted_send_cancel_keeps_original_unknown_delivery_close_protection(self):
        sending = asyncio.create_task(self.connection.send([text('真实发送动作')]))
        await self.socket.output.get()
        sending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await sending
        await asyncio.wait_for(self.serving,1)
        self.assertFalse(self.connection.ready)
        self.assertIn(1011,self.socket.closed)
        self.assertEqual(self.connection.pending,{})

    async def test_submitted_send_timeout_still_closes_socket(self):
        self.connection.config = replace(self.config,action_timeout=.05)
        sending = asyncio.create_task(self.connection.send([text('发送后等待回执')]))
        await self.socket.output.get()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(sending,1)
        await asyncio.wait_for(self.serving,1)
        self.assertFalse(self.connection.ready)
        self.assertIn(1011,self.socket.closed)
