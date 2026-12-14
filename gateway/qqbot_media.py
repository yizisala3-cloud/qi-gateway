"""Incoming QQ attachments: bounded static images and source-labelled observations.

Only pending inbox items retain protocol references. Image bytes stay in memory;
the durable conversation and memory export contain text observations only.
"""
from __future__ import annotations

import asyncio
import base64
import contextvars
from functools import lru_cache
from io import BytesIO
import json
import logging
from pathlib import Path
import re
from urllib.parse import urljoin, urlsplit

import httpx
from PIL import Image, ImageOps, UnidentifiedImageError

log = logging.getLogger('gateway.qqbot.media')
MAX_BYTES = 8 * 1024 * 1024
MAX_IMAGES = 8
MAX_PARTS = 128
_CQ = re.compile(r'\[CQ:([a-z_]+)(?:,([^\]]*))?\]')
_media_http_io = contextvars.ContextVar('qq_media_http_io', default=False)


class _MediaHTTPLogFilter(logging.Filter):
    def filter(self, record):
        # HTTPX's normal INFO record includes the full signed QQ image URL.
        # Filter only this task's media I/O; concurrent model/API logs remain.
        return not _media_http_io.get()


logging.getLogger('httpx').addFilter(_MediaHTTPLogFilter())


class MediaError(ValueError):
    """A fixed reason code, never an incoming URL or local path."""


@lru_cache(maxsize=1)
def face_names():
    # Factual ID/name mapping from NapCat's face_config.json; provenance in JSON.
    data = json.loads(Path(__file__).with_name('qqbot_faces.json').read_text(encoding='utf-8'))
    return data['faces']


def _unescape(value):
    return value.replace('&#91;', '[').replace('&#93;', ']').replace('&#44;', ',').replace('&amp;', '&')


def _cq_segments(value):
    result, cursor = [], 0
    for match in _CQ.finditer(value):
        if match.start() > cursor:
            result.append({'type': 'text', 'data': {'text': _unescape(value[cursor:match.start()])}})
        fields = {}
        for field in (match[2] or '').split(','):
            key, separator, text = field.partition('=')
            if separator:
                fields[key] = _unescape(text)
        result.append({'type': match[1], 'data': fields})
        cursor = match.end()
    if cursor < len(value):
        result.append({'type': 'text', 'data': {'text': _unescape(value[cursor:])}})
    return result


def parse_message(message):
    """Keep text/media order without consulting raw_message or accepting paths."""
    if isinstance(message, str):
        message = _cq_segments(message)
    if not isinstance(message, list) or len(message) > MAX_PARTS:
        return '', None
    parts, text, has_media = [], [], False
    for segment in message:
        if (not isinstance(segment, dict) or not isinstance(segment.get('data'), dict)
                or not isinstance(segment.get('type'), str)):
            continue
        kind, data = segment.get('type'), segment['data']
        if kind == 'text' and isinstance(data.get('text'), str):
            parts.append({'type': 'text', 'text': data['text']})
            text.append(data['text'])
        elif kind == 'face':
            key = str(data.get('id', ''))
            if not re.fullmatch(r'\d{1,8}', key, flags=re.ASCII):
                continue
            name = face_names().get(key)
            label = f'QQ表情：{name}' if name else f'QQ表情：未知编号{key}'
            parts.append({'type': 'face', 'id': key, 'label': label})
            text.append('[' + label + ']')
            has_media = True
        elif kind in {'image', 'mface'}:
            part = {'type': 'image', 'kind': kind}
            for field in ('file', 'url', 'emoji_id', 'summary'):
                value = data.get(field)
                if isinstance(value, str) and len(value) <= (4096 if field == 'url' else 512):
                    part[field] = value
            part['label'] = '商城表情' if kind == 'mface' or data.get('emoji_package_id') else '图片／表情包'
            parts.append(part)
            text.append('[' + part['label'] + ']')
            has_media = True
    return ''.join(text).strip(), parts if has_media else None


def history_text(row):
    """A derived view; never change the original user's text in history."""
    content = row['content']
    descriptions = row.get('media_descriptions') or []
    if descriptions:
        content += '\n【附件文字描述；模型观察或协议名称，不是用户原话，不代表用户真实经历】\n'
        for index, item in enumerate(descriptions):
            line = f"附件 {item['id']}：{item['description']}\n"
            # The existing immutable export RPC accepts at most 20,000 chars.
            # Keep every observation locally, but bound its derived text view.
            if len(content) + len(line) > 19_800:
                content += f'【另有{len(descriptions)-index}条附件描述超出上下文长度，本次未附带】'
                break
            content += line
    return content


def fallback_descriptions(history_id, parts, *, skipped=False):
    result = []
    for index, part in enumerate(parts):
        if part['type'] == 'text':
            continue
        description = (part['label'] + '（协议名称；具体语气依上下文判断）'
                       if part['type'] == 'face' else '收到图片，但本轮未取得可靠的画面描述。')
        if skipped and part['type'] == 'image':
            description = '随主人控制口令收到图片；本轮处理控制指令，未读取图片画面。'
        name = protocol_name(part)
        if name:
            description += '协议提供的商城表情名称为' + json.dumps(name,ensure_ascii=False) + '，名称不代表已识别画面。'
        result.append({'id': f'{history_id}:{index}', 'description': description})
    return result


def protocol_name(part):
    name = part.get('summary','').strip()
    if (part.get('label') != '商城表情' or not name or len(name) > 128
            or any(token in name for token in ('\x00', '://', 'base64,', '[CQ:'))):
        return ''
    return name


def static_image(data):
    """Decode only frame zero, bound decoded pixels, and strip source metadata."""
    if not data or len(data) > MAX_BYTES:
        raise MediaError('image_size_limit')
    try:
        with Image.open(BytesIO(data), formats=['PNG', 'JPEG', 'GIF', 'WEBP']) as source:
            if source.width * source.height > 20_000_000:
                raise MediaError('image_pixel_limit')
            source.seek(0)
            frame = ImageOps.exif_transpose(source).convert('RGBA')
            frame.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
            canvas = Image.new('RGB', frame.size, 'white')
            canvas.paste(frame, mask=frame.getchannel('A'))
            for quality in (85, 65, 45):
                output = BytesIO()
                canvas.save(output, format='JPEG', quality=quality)
                encoded = output.getvalue()
                if len(encoded) <= 1024 * 1024:
                    return 'data:image/jpeg;base64,' + base64.b64encode(encoded).decode('ascii')
            raise MediaError('image_encoded_size_limit')
    except (OSError, UnidentifiedImageError, Image.DecompressionBombError, ValueError, SyntaxError) as exc:
        if isinstance(exc, MediaError):
            raise
        raise MediaError('image_decode_failed') from None


def _image_url(value):
    try:
        parsed = urlsplit(value)
        host = (parsed.hostname or '').lower()
        allowed = (host == 'multimedia.nt.qq.com.cn' or
                   any(host == suffix or host.endswith('.' + suffix)
                       for suffix in ('qpic.cn', 'qq.com', 'gtimg.cn', 'gtimg.com')))
        if (parsed.scheme not in {'https', 'http'} or not allowed or parsed.username or parsed.password
                or parsed.port not in {None, 80, 443} or len(value) > 4096):
            raise MediaError('image_url_rejected')
        return value
    except ValueError:
        raise MediaError('image_url_rejected') from None


class MediaLoader:
    def __init__(self, client, transport):
        self.client, self.transport = client, transport

    async def _download(self, url):
        if self.client is None:
            raise MediaError('image_download_unavailable')
        token = _media_http_io.set(True)
        try:
            for _ in range(4):
                url = _image_url(url)
                async with self.client.stream('GET', url, timeout=10, follow_redirects=False) as response:
                    if response.status_code in {301, 302, 303, 307, 308}:
                        location = response.headers.get('location')
                        if not location:
                            raise MediaError('image_redirect_invalid')
                        url = urljoin(url, location)
                        continue
                    if response.status_code != 200:
                        raise MediaError('image_download_rejected')
                    chunks, size = [], 0
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > MAX_BYTES:
                            raise MediaError('image_size_limit')
                        chunks.append(chunk)
                    return b''.join(chunks)
            raise MediaError('image_redirect_limit')
        except httpx.HTTPError:
            # Upstream exceptions include signed URLs. Only fixed codes leave here.
            raise MediaError('image_download_failed') from None
        finally:
            _media_http_io.reset(token)

    async def _image(self, part):
        url = part.get('url')
        emoji = part.get('emoji_id', '')
        if not url and re.fullmatch(r'[a-fA-F0-9]{32}', emoji):
            url = f'https://gxh.vip.qq.com/club/item/parcel/item/{emoji[:2]}/{emoji}/raw300.gif'
        if url:
            try:
                return await self._download(url)
            except MediaError:
                # Expired QQ URLs can be refreshed through the authenticated socket.
                log.debug('QQ图片直链不可用，尝试协议刷新')
        file = part.get('file', '')
        if not file or re.search(r'[:/\\\x00]', file) or not hasattr(self.transport, 'action'):
            raise MediaError('image_reference_unavailable')
        try:
            response = await self.transport.action('get_image', {'file': file})
        except (TimeoutError, ConnectionError, RuntimeError):
            raise MediaError('image_lookup_failed') from None
        if not isinstance(response,dict) or response.get('status') != 'ok' or response.get('retcode') != 0:
            raise MediaError('image_lookup_rejected')
        data = response.get('data')
        if not isinstance(data, dict) or not isinstance(data.get('url'), str):
            raise MediaError('image_reference_unavailable')
        return await self._download(data['url'])

    async def prepare(self, history, selected):
        """Called by reply generation, never inside the socket receive callback."""
        result, count = [], 0
        deadline = asyncio.get_running_loop().time() + 30
        for original in history:
            row = dict(original)
            parts = row.pop('media_parts', None)
            if row['id'] not in selected or not parts:
                result.append(row)
                continue
            content, ids = [], []
            notes = fallback_descriptions(row['id'], parts)
            by_id = {note['id']: note for note in notes}
            for index, part in enumerate(parts):
                if part['type'] == 'text':
                    content.append({'type': 'text', 'text': part['text']})
                    continue
                key = f"{row['id']}:{index}"
                if part['type'] == 'face':
                    content.append({'type': 'text', 'text': '[' + part['label'] + ']（协议名称）'})
                    continue
                count += 1
                try:
                    remaining = deadline - asyncio.get_running_loop().time()
                    if count > MAX_IMAGES or remaining <= 0:
                        raise MediaError('image_batch_limit')
                    async with asyncio.timeout(min(12, remaining)):
                        data = await self._image(part)
                        image = await asyncio.to_thread(static_image, data)
                    content.append({'type': 'text', 'text': f'【附件 {key}：{part["label"]}；仅静态首帧】'})
                    name = protocol_name(part)
                    if name:
                        content.append({'type':'text','text':'协议提供的表情名称（仅资料）：'+json.dumps(name,ensure_ascii=False)})
                    content.append({'type': 'image_url', 'image_url': {'url': image}})
                    ids.append(key)
                except (MediaError, TimeoutError) as exc:
                    reason = str(exc) if isinstance(exc, MediaError) else 'image_timeout'
                    log.warning('QQ图片处理降级 attachment=%s reason=%s', key, reason, exc_info=exc)
                    note = by_id[key]
                    detail = {'image_batch_limit':'本轮图片数量或处理时间达到上限',
                              'image_timeout':'读取超时', 'image_size_limit':'图片文件过大',
                              'image_pixel_limit':'图片尺寸过大', 'image_decode_failed':'文件无法解码'}.get(reason,'图片来源暂时不可用')
                    note['description'] = '图片未能读取（' + detail + '）；不能确认画面内容。'
                    name = protocol_name(part)
                    if name:
                        note['description'] += '协议提供的商城表情名称（仅资料）：'+json.dumps(name,ensure_ascii=False)
                    content.append({'type': 'text', 'text': f'【附件 {key} 读取失败，不能声称看到了画面】'+note['description']})
            row.update(vision_content=content, vision_ids=ids, media_notes=notes)
            result.append(row)
        return result
