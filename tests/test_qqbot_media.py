"""Incoming attachments through real image decoding, model HTTP, ledger and export.

All HTTP is intercepted and all storage is temporary. No real QQ/model calls.
"""
import asyncio
import base64
from io import BytesIO
import json
from pathlib import Path
import re
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

import httpx
from PIL import Image

from gateway.qqbot import QQRuntime
from gateway.qqbot_config import QQConfig
from gateway.qqbot_media import MediaError, parse_message, static_image, history_text
from gateway.qqbot_model import QQModel
from gateway.qqbot_stickers import StickerCatalog
from gateway.qqbot_store import QQStore
from gateway.qqbot_transport import OneBotConnection
from starlette.websockets import WebSocketDisconnect


def picture(color='red', *, animated=False):
    output = BytesIO()
    first = Image.new('RGB', (24, 18), color)
    if animated:
        first.save(output, format='GIF', save_all=True,
                   append_images=[Image.new('RGB', first.size, 'blue')], duration=100, loop=0)
    else:
        first.save(output, format='PNG')
    return output.getvalue()


def event(parts, mid=1, **changes):
    return {'post_type':'message', 'message_type':'private', 'self_id':12345, 'user_id':67890,
            'sub_type':'friend', 'message_id':mid, 'message':parts, **changes}


def image(path='/cat', **fields):
    return {'type':'image', 'data':{'url':'https://gchat.qpic.cn' + path, **fields}}


def text(value):
    return {'type':'text', 'data':{'text':value}}


class Wire:
    ready = True

    def __init__(self):
        self.actions, self.sent = [], []

    async def action(self, action, params):
        self.actions.append((action, params))
        return {'status':'ok', 'retcode':0, 'data':{'url':'https://gchat.qpic.cn/refreshed'}}

    async def send(self, payload):
        self.sent.append(payload)
        return 'confirmed', str(len(self.sent)), None

    async def close(self):
        self.ready = False


class ParseAndDecodeTests(unittest.TestCase):
    def test_array_order_and_literal_cq_text_are_preserved(self):
        raw, parts = parse_message([text('左[CQ:face,id=14]'), image(), text('右'),
                                   {'type':'face','data':{'id':14}}])
        self.assertTrue(raw.startswith('左[CQ:face,id=14][图片'))
        self.assertEqual([p['type'] for p in parts], ['text','image','text','face'])
        self.assertIn('微笑', raw)

    def test_cq_string_decodes_fields_without_inventing_segments_in_text(self):
        raw, parts = parse_message('A&#91;B&#93;[CQ:image,file=a.image,url=https://gchat.qpic.cn/a?x=1&amp;y=2]'
                                   '[CQ:face,id=14]C')
        self.assertTrue(raw.startswith('A[B]'))
        self.assertEqual(parts[1]['url'], 'https://gchat.qpic.cn/a?x=1&y=2')
        self.assertEqual(parts[2]['label'], 'QQ表情：微笑')

    def test_invalid_and_unknown_faces_are_distinct(self):
        raw, parts = parse_message([{'type':'face','data':{'id':'999999'}},
                                   {'type':'face','data':{'id':'../../secret'}}, {'type':'record','data':{}}])
        self.assertIn('未知编号999999', raw)
        self.assertEqual(len(parts), 1)
        self.assertEqual(parse_message(None), ('', None))

    def test_gif_uses_only_first_frame_and_strips_metadata(self):
        encoded = static_image(picture(animated=True))
        with Image.open(BytesIO(base64.b64decode(encoded.split(',',1)[1]))) as decoded:
            self.assertEqual(decoded.format, 'JPEG')
            self.assertEqual(getattr(decoded,'n_frames',1), 1)
            red, green, blue = decoded.getpixel((4,4))
            self.assertGreater(red, 200)
            self.assertLess(blue, 40)
            self.assertNotIn('loop', decoded.info)

    def test_bad_or_oversized_image_is_rejected(self):
        with self.assertRaisesRegex(MediaError, 'decode'):
            static_image(b'not an image')
        with patch('gateway.qqbot_media.MAX_BYTES', 10), self.assertRaisesRegex(MediaError, 'size'):
            static_image(picture())

    def test_large_observation_view_fits_existing_memory_rpc_without_mutating_original(self):
        row={'content':'用户原文'*1600,'media_descriptions':[
            {'id':f'1:{i}','description':'画面描述。'*100} for i in range(128)]}
        rendered=history_text(row)
        self.assertLessEqual(len(rendered),20000)
        self.assertTrue(rendered.startswith(row['content']))
        self.assertIn('本次未附带',rendered)
        self.assertEqual(len(row['media_descriptions']),128)


class MediaFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = 100.0
        self.config = QQConfig(enabled=True, account_id='12345', owner_id='67890',
                               assistant_id='test', store_path=str(Path(self.tmp.name)/'qq.sqlite'),
                               debounce_seconds=0, timezone='UTC')
        self.wire = Wire()
        self.requests, self.posts, self.exports = [], [], []
        self.bad_description = None
        self.post_hook = None
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self.http))
        self.route = patch('gateway.qqbot_model.model_config.resolve', return_value=SimpleNamespace(
            model='test-vision', base_url='https://models.invalid/v1', api_key='local-test-key'))
        self.route.start()
        self.store = QQStore(self.config.store_path, 'media-test')
        self.model = QQModel(self.client,self.config,StickerCatalog(),context_builder=Mock(return_value=''))
        self.runtime = QQRuntime(self.config,self.client,store=self.store,model=self.model,transport=self.wire,
                                 exporter=lambda c,k,row:self.exports.append((k,dict(row))),now=lambda:self.now)
        self.runtime.activate()

    async def asyncTearDown(self):
        await self.runtime.stop()
        await self.client.aclose()
        self.route.stop()
        self.tmp.cleanup()

    async def http(self, request):
        self.requests.append(request)
        if request.method == 'GET':
            self.assertNotIn('authorization', request.headers)
            if request.url.path == '/bad':
                return httpx.Response(200, content=b'bad image')
            if request.url.path == '/expired':
                return httpx.Response(403)
            if request.url.path == '/redirect':
                return httpx.Response(302, headers={'location':'http://127.0.0.1/secret'})
            return httpx.Response(200, content=picture(animated=request.url.path == '/gif'))
        body = json.loads(request.content)
        self.posts.append(body)
        ids = []
        for message in body['messages']:
            if isinstance(message.get('content'),list):
                for part in message['content']:
                    if part['type'] == 'text':
                        ids.extend(re.findall(r'【附件 (\d+:\d+)：',part['text']))
        result = {'send':True,'text':'看到了，红色的小猫。','sticker_ids':[]}
        if ids:
            result['image_descriptions'] = [{'id':key,'description':'画面是一只红色小猫，配字看不清。'} for key in ids]
        if self.bad_description:
            self.bad_description(result)
        if self.post_hook:
            await self.post_hook()
        return httpx.Response(200,json={'choices':[{'message':{'content':json.dumps(result,ensure_ascii=False)}}]})

    async def reply(self, parts, mid=1):
        self.assertTrue(await self.runtime.ingest(event(parts,mid)))
        await self.runtime.reply_once()
        await self.runtime.send_once()

    def images_in(self, body):
        return [part for message in body['messages'] if isinstance(message.get('content'),list)
                for part in message['content'] if part['type']=='image_url']

    async def test_image_only_is_accepted_then_followup_has_description_without_image(self):
        await self.reply([image()])
        self.assertEqual(len(self.images_in(self.posts[0])),1)
        self.assertEqual(self.posts[0]['model'],'test-vision')
        self.assertEqual(self.wire.sent[0][0]['type'],'text')
        await self.reply([text('它是什么颜色？')],2)
        self.assertEqual(self.images_in(self.posts[1]),[])
        self.assertIn('红色小猫',json.dumps(self.posts[1],ensure_ascii=False))
        self.assertIn('不是用户原话',json.dumps(self.posts[1],ensure_ascii=False))
        stored = self.store.conn.execute('SELECT parts,descriptions FROM incoming_media').fetchone()
        self.assertEqual(stored['parts'],'[]')
        self.assertNotIn('base64',stored['descriptions'])
        self.assertNotIn('小猫',self.store.history()[0]['content'])
        await self.runtime.export_once()
        exported = json.dumps(self.exports,ensure_ascii=False)
        self.assertIn('红色小猫',exported)
        self.assertNotIn('qpic.cn',exported)
        self.assertNotIn('base64',exported)

    async def test_text_and_multiple_images_preserve_relative_order_across_batch(self):
        await self.runtime.ingest(event([text('先看这个'),image('/one'),text('再看'),image('/two')]))
        await self.runtime.ingest(event([text('最后这个'),image('/three')],2))
        await self.runtime.reply_once()
        messages=[m for m in self.posts[0]['messages'] if m['role']=='user']
        self.assertEqual([p['type'] for p in messages[0]['content']],
                         ['text','text','image_url','text','text','image_url'])
        self.assertEqual(len(self.images_in(self.posts[0])),3)
        self.assertGreater(self.posts[0]['max_tokens'],1800)
        self.assertIn('最后这个',messages[1]['content'][0]['text'])

    async def test_face_only_uses_name_and_is_retained_without_a_download(self):
        await self.reply([{'type':'face','data':{'id':14}}])
        self.assertEqual([r.method for r in self.requests],['POST'])
        self.assertIn('微笑',json.dumps(self.posts[0],ensure_ascii=False))
        self.assertIn('微笑',self.store.exports(self.now)[0]['content'])

    async def test_market_face_is_fetched_and_gif_is_sent_as_static_jpeg(self):
        await self.reply([{'type':'mface','data':{'emoji_id':'a'*32,'summary':'你好'}}])
        self.assertIn('/aa/'+'a'*32+'/raw300.gif',str(self.requests[0].url))
        self.assertEqual(len(self.images_in(self.posts[0])),1)
        await self.reply([image('/gif')],2)
        url=self.images_in(self.posts[1])[0]['image_url']['url']
        with Image.open(BytesIO(base64.b64decode(url.split(',',1)[1]))) as frame:
            self.assertGreater(frame.getpixel((2,2))[0],200)

    async def test_expired_url_refreshes_outside_ingest(self):
        await self.runtime.ingest(event([image('/expired',file='cat.image')]))
        self.assertEqual(self.wire.actions,[])
        self.assertEqual(self.requests,[])
        await self.runtime.reply_once()
        self.assertEqual(self.wire.actions,[('get_image',{'file':'cat.image'})])
        self.assertEqual(len(self.images_in(self.posts[0])),1)

    async def test_bad_image_does_not_discard_other_images_or_text(self):
        await self.reply([image('/bad'),text('只看清楚的部分'),image('/good')])
        self.assertEqual(len(self.images_in(self.posts[0])),1)
        self.assertIn('读取失败',json.dumps(self.posts[0],ensure_ascii=False))
        notes=self.store.history()[0]['media_descriptions']
        self.assertIn('不能确认',notes[0]['description'])
        self.assertIn('红色小猫',notes[1]['description'])

    async def test_untrusted_url_path_and_redirect_never_access_local_resources(self):
        await self.reply([{'type':'image','data':{'url':'http://127.0.0.1/secret','file':'/etc/passwd'}},
                          image('/redirect')])
        gets=[str(r.url) for r in self.requests if r.method=='GET']
        self.assertEqual(gets,['https://gchat.qpic.cn/redirect'])
        self.assertEqual(self.wire.actions,[])
        self.assertEqual(self.images_in(self.posts[0]),[])

    async def test_signed_image_urls_are_not_written_by_httpx_info_logs(self):
        with self.assertLogs('httpx',level='INFO') as captured:
            await self.reply([image('/cat?rkey=private-image-token')])
        output='\n'.join(captured.output)
        self.assertIn('models.invalid',output)
        self.assertNotIn('qpic.cn',output)
        self.assertNotIn('private-image-token',output)

    async def test_export_waits_for_description_and_keeps_final_payload_after_restart(self):
        await self.runtime.ingest(event([image()]))
        await self.runtime.ingest(event([text('补充')],2))
        await self.runtime.export_once()
        self.assertEqual(self.exports,[])
        await self.runtime.reply_once()
        rows=self.store.exports(self.now)
        self.assertEqual(len(rows),2)
        before=rows[0]['content']
        reopened=QQStore(self.config.store_path,'media-test')
        try:
            self.assertEqual(reopened.exports(self.now)[0]['content'],before)
            self.assertEqual(reopened.history()[0]['media_descriptions'],self.store.history()[0]['media_descriptions'])
        finally:
            reopened.close()
        await self.runtime.export_once()
        self.assertEqual(self.exports[0][1]['content'],before)

    async def test_replay_and_wrong_identity_do_not_fetch_or_reply_twice(self):
        parts=[image()]
        self.assertFalse(await self.runtime.ingest(event(parts,user_id=11111)))
        await self.reply(parts)
        self.assertFalse(await self.runtime.ingest(event(parts)))
        await self.runtime.reply_once()
        self.assertEqual(len(self.posts),1)
        self.assertEqual(len(self.wire.sent),1)

    async def test_cancel_leaves_pending_references_for_retry_and_blocks_export(self):
        started, release = asyncio.Event(), asyncio.Event()
        async def wait():
            started.set()
            await release.wait()
        self.post_hook=wait
        await self.runtime.ingest(event([image()]))
        task=asyncio.create_task(self.runtime.reply_once())
        await asyncio.wait_for(started.wait(),2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(self.store.pending())
        self.assertEqual(self.store.exports(self.now),[])
        self.assertIsNone(self.store.conn.execute('SELECT descriptions FROM incoming_media').fetchone()[0])
        self.post_hook=None
        await self.runtime.reply_once()
        self.assertFalse(self.store.pending())
        self.assertIn('红色小猫',self.store.exports(self.now)[0]['content'])

    async def test_lost_lease_does_not_publish_or_clear_another_owners_input(self):
        async def lose():
            self.store.conn.execute("UPDATE lease SET owner='other'")
        self.post_hook=lose
        await self.runtime.ingest(event([image()]))
        await self.runtime.reply_once()
        self.assertEqual(self.store.counts(),{})
        self.assertEqual(self.store.exports(self.now),[])
        stored=self.store.conn.execute('SELECT parts,descriptions FROM incoming_media').fetchone()
        self.assertIsNone(stored['descriptions'])
        self.assertIn('qpic.cn',stored['parts'])

    async def test_missing_unknown_duplicate_or_binary_descriptions_never_enter_memory_as_observations(self):
        mutations=[lambda r:r.pop('image_descriptions'),
                   lambda r:r['image_descriptions'][0].update(id='foreign'),
                   lambda r:r['image_descriptions'][0].update(description='data:image/jpeg;base64,AAAA'),
                   lambda r:r['image_descriptions'].append(r['image_descriptions'][0])]
        for index, mutation in enumerate(mutations,1):
            with self.subTest(case=index):
                self.bad_description=mutation
                await self.reply([image()],index)
                notes=self.store.history()[-2]['media_descriptions']
                self.assertIn('未取得可靠',notes[0]['description'])
                self.assertNotIn('foreign',json.dumps(notes))

    async def test_visible_text_url_is_an_observation_and_does_not_break_reply(self):
        self.bad_description=lambda r:r['image_descriptions'][0].update(description='截图中可见 https://example.com，其他字看不清。')
        await self.reply([image()])
        self.assertIn('https://example.com',self.store.history()[0]['media_descriptions'][0]['description'])
        self.assertIn('红色',self.wire.sent[0][0]['data']['text'])

    async def test_unavailable_market_face_keeps_protocol_name_without_claiming_to_see(self):
        await self.reply([{'type':'mface','data':{'summary':'委屈'}}])
        self.assertEqual(self.images_in(self.posts[0]),[])
        self.assertIn('委屈',json.dumps(self.posts[0],ensure_ascii=False))
        note=self.store.history()[0]['media_descriptions'][0]['description']
        self.assertIn('不能确认画面',note)
        self.assertIn('协议提供',note)

    async def test_batch_image_limit_is_explicit_and_does_not_drop_message(self):
        await self.reply([image('/'+str(i)) for i in range(10)])
        self.assertEqual(len(self.images_in(self.posts[0])),8)
        self.assertEqual(len(self.store.history()[0]['media_descriptions']),10)
        self.assertIn('达到上限',self.store.history()[0]['media_descriptions'][-1]['description'])

    async def test_real_socket_reader_can_resolve_get_image_and_receive_send_receipt(self):
        runtime=self.runtime
        class Socket:
            def __init__(self):
                self.headers={'authorization':'Bearer '+runtime.config.token,'x-self-id':runtime.config.account_id}
                self.queue=asyncio.Queue()
                self.actions=[]
            async def accept(self):
                return None
            async def close(self,code=1000):
                await self.queue.put(None)
            async def receive_text(self):
                item=await self.queue.get()
                if item is None:
                    raise WebSocketDisconnect()
                return json.dumps(item)
            async def send_json(self,payload):
                self.actions.append(payload['action'])
                data={'get_login_info':{'user_id':12345},'get_status':{'online':True},
                      'get_image':{'url':'https://gchat.qpic.cn/socket'},'send_private_msg':{'message_id':'ack'}}[payload['action']]
                await self.queue.put({'echo':payload['echo'],'status':'ok','retcode':0,'data':data})
                if payload['action']=='get_status':
                    await self.queue.put(event([{'type':'image','data':{'file':'socket.image'}}]))
        socket=Socket()
        connection=OneBotConnection(self.config,runtime.ingest,lambda:self.now,before_submit=runtime._before_submit)
        runtime.transport=connection
        runtime.media.transport=connection
        serving=asyncio.create_task(connection.serve(socket))
        try:
            async with asyncio.timeout(3):
                while not self.store.pending():
                    await asyncio.sleep(0)
                await runtime.reply_once()
                await runtime.send_once()
            self.assertEqual(socket.actions,['get_login_info','get_status','get_image','send_private_msg'])
            self.assertEqual(self.store.counts(),{'confirmed':1})
        finally:
            await connection.close()
            await serving

    async def test_legacy_text_ledger_reopens_without_changing_export_payload(self):
        self.store.accept('legacy','原始文字',self.now)
        before=self.store.exports(self.now)[0]['content']
        self.store.conn.execute('DROP TABLE incoming_media')
        reopened=QQStore(self.config.store_path,'media-test')
        try:
            self.assertEqual(reopened.exports(self.now)[0]['content'],before)
            self.assertNotIn('media_descriptions',reopened.history()[0])
        finally:
            reopened.close()
