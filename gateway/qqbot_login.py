"""Private NapCat login bridge, independent of the OneBot message connection."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import time
from urllib.parse import urlsplit

import httpx
import qrcode
from qrcode.image.svg import SvgPathFillImage
from starlette.responses import JSONResponse
from starlette.routing import Route

from .credential_api import _authorized

log = logging.getLogger('gateway.qqbot.login')
HEADERS = {'Cache-Control': 'no-store', 'Pragma': 'no-cache'}
QR_LIFETIME = 90
MESSAGES = {
    'disabled': 'QQBot已关闭。',
    'unknown': 'QQBot运行状态未知，请先核对总开关状态。',
    'unconfigured': '扫码恢复服务未配置，请配置NapCat私网地址和WebUI管理令牌。',
    'connected': 'QQ账号与网关已连接。',
    'reconnecting': 'QQ连接中断，NapCat正在重连，请稍候。',
    'login_required': 'QQ需要重新登录，请使用机器人QQ账号扫描下方二维码。',
    'scanned': '扫码已受理，正在完成QQ登录，请在手机QQ中确认并稍候。',
    'connecting': 'QQ已登录，正在等待与网关建立连接；持续未恢复时请检查OneBot连接配置。',
    'account_mismatch': '登录的QQ账号与网关绑定不符，请在NapCat中核对机器人账号。',
    'qr_unavailable': '暂未获取到可用二维码，请稍候或点击刷新二维码。',
    'qr_expired': '二维码已失效，请刷新二维码后重新扫码。',
    'login_failed': 'QQ登录未成功，请刷新二维码后重试。',
    'verification_required': 'QQ要求额外安全验证，请在手机QQ或NapCat中完成验证。',
    'service_unavailable': '无法连接NapCat登录服务，请检查服务运行和容器间网络后重试。',
    'auth_failed': 'NapCat管理鉴权失败，请核对服务端WebUI管理令牌。',
    'two_factor_required': 'NapCat管理接口要求二次验证，请先完成管理服务接入配置。',
    'protocol_error': 'NapCat登录接口返回异常，请核对版本与接入配置后重试。',
    'timeout': '读取NapCat登录状态超时，请重试。',
    'refresh_throttled': '二维码刷新过于频繁，请稍候再试。',
}


class LoginError(Exception):
    """Only fixed safe classifications may cross the adapter boundary."""
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _state(code, *, can_refresh=False, qr_image='', qr_expires_at=0, qr_remaining_seconds=0):
    return {'state': code, 'message': MESSAGES[code], 'can_refresh': can_refresh,
            'qr_image': qr_image, 'qr_expires_at': qr_expires_at,
            'qr_remaining_seconds': qr_remaining_seconds,
            'retry_after': 0 if code in {'disabled', 'unknown', 'unconfigured'} else
            15 if code == 'connected' else 5 if code in {'service_unavailable', 'auth_failed', 'timeout', 'protocol_error'} else 3}


class QQLogin:
    def __init__(self, settings, *, client=None, now=time.monotonic, wall_time=time.time):
        self.settings, self.client = settings, client
        self.owns_client = client is None
        self.now, self.wall_time = now, wall_time
        self.lock = asyncio.Lock()
        self.credential, self.credential_until = '', 0
        self.auth_retry_at, self.auth_error = 0, 'auth_failed'
        self.cache, self.cache_until = None, 0
        self.last_refresh = -float('inf')
        self.qr_fingerprint, self.qr_image, self.qr_since = '', '', 0
        self.rejected_qr = ''
        self.last_logged_error = None
        env = settings.env
        self.base_url = env.get('QQBOT_NAPCAT_WEBUI_URL', '').strip().rstrip('/')
        self.token = env.get('QQBOT_NAPCAT_WEBUI_TOKEN', '').strip()
        self.configured = False
        try:
            url = urlsplit(self.base_url)
            self.configured = bool(url.scheme in {'http', 'https'} and url.hostname and
                not (url.username or url.password or url.query or url.fragment or url.path)
                and self.token and len(self.token) <= 4096 and not any(ord(c) < 32 for c in self.token))
            _ = url.port  # Validate an explicitly configured port without requiring one.
        except ValueError:
            # Invalid private configuration is reported without echoing its contents.
            self.configured = False

    def _local_state(self):
        s = self.settings
        if s.closing or s.read_error:
            return _state('unknown')
        if not s.flags['enabled']:
            return _state('disabled')
        runtime = s.runtime
        if runtime and not runtime.stopped and runtime.transport.ready:
            return _state('connected')
        if not self.configured:
            return _state('unconfigured')
        return None

    def _clear_qr(self):
        self.qr_image = ''

    async def close(self):
        self._clear_qr()
        self.qr_fingerprint, self.rejected_qr, self.credential = '', '', ''
        self.cache = None
        if self.owns_client and self.client is not None:
            await self.client.aclose()

    async def _post(self, path, payload=None, *, authenticated=True):
        if self.client is None:
            # A separate client never inherits model credentials or proxy settings.
            self.client = httpx.AsyncClient(trust_env=False, follow_redirects=False)
        headers = {'Authorization': 'Bearer ' + self.credential} if authenticated else {}
        try:
            async with self.client.stream('POST', self.base_url + '/api' + path,
                    json={} if payload is None else payload, headers=headers,
                    timeout=4, follow_redirects=False) as response:
                if response.status_code in {401, 403}:
                    raise LoginError('auth_failed')
                if response.status_code != 200:
                    raise LoginError('service_unavailable')
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > 65536:
                        raise LoginError('protocol_error')
                result = json.loads(body)
        except httpx.TimeoutException:
            raise LoginError('timeout') from None
        except httpx.HTTPError:
            raise LoginError('service_unavailable') from None
        except (ValueError, UnicodeDecodeError):
            raise LoginError('protocol_error') from None
        if not isinstance(result, dict) or type(result.get('code')) is not int:
            raise LoginError('protocol_error')
        if result['code'] != 0:
            message = result.get('message', '')
            if not isinstance(message, str):
                raise LoginError('protocol_error')
            if message in {'Unauthorized', 'Authorization Failed', 'token is invalid', 'token is empty', 'login rate limit'}:
                raise LoginError('auth_failed')
            raise LoginError('login_failed' if path.endswith('RefreshQRcode') else 'protocol_error')
        data = result.get('data')
        if not isinstance(data, dict):
            raise LoginError('protocol_error')
        return data

    def _auth_backoff(self, code):
        # Only actual upstream attempts own this deadline; reads never extend it.
        self.credential = ''
        self.auth_retry_at, self.auth_error = self.now() + 60, code

    async def _authenticate(self):
        if self.now() < self.auth_retry_at:
            raise LoginError(self.auth_error)
        try:
            data = await self._post('/auth/login', {
                'hash': hashlib.sha256((self.token + '.napcat').encode()).hexdigest()}, authenticated=False)
            if data.get('require2FA') is True:
                raise LoginError('two_factor_required')
            credential = data.get('Credential')
            if not isinstance(credential, str) or not credential or len(credential) > 8192 or any(ord(c) < 33 for c in credential):
                raise LoginError('protocol_error')
        except LoginError as exc:
            self._auth_backoff(exc.code)
            raise
        self.credential, self.credential_until = credential, self.now() + 3300
        self.auth_retry_at = 0

    async def _api(self, path):
        if not self.credential or self.now() >= self.credential_until:
            await self._authenticate()
        try:
            return await self._post(path)
        except LoginError as exc:
            if exc.code != 'auth_failed':
                raise
            self.credential = ''
        # NapCat restarts invalidate its signed credentials. Renew at most once.
        await self._authenticate()
        try:
            return await self._post(path)
        except LoginError as exc:
            if exc.code == 'auth_failed':
                self._auth_backoff(exc.code)
            raise

    def _qr(self, content):
        if not isinstance(content, str) or not content or len(content) > 1024:
            return _state('qr_unavailable', can_refresh=True)
        if not content.isascii():
            raise LoginError('protocol_error')
        try:
            url = urlsplit(content)
            valid = (url.scheme == 'https' and url.hostname and
                (url.hostname == 'qq.com' or url.hostname.endswith('.qq.com')) and
                not (url.username or url.password) and url.port in {None, 443}
                and not any(c.isspace() for c in content))
        except ValueError:
            valid = False
        if not valid:
            raise LoginError('protocol_error')
        fingerprint = hashlib.sha256(content.encode()).hexdigest()
        if fingerprint == self.rejected_qr:
            return _state('qr_unavailable', can_refresh=True)
        if fingerprint != self.qr_fingerprint:
            self.qr_fingerprint, self.qr_since, self.qr_image = fingerprint, self.now(), ''
        remaining = QR_LIFETIME - (self.now() - self.qr_since)
        if remaining <= 0:
            self._clear_qr()
            return _state('qr_expired', can_refresh=True)
        if not self.qr_image:
            image = qrcode.make(content, image_factory=SvgPathFillImage, border=4)
            self.qr_image = 'data:image/svg+xml;base64,' + base64.b64encode(image.to_string()).decode('ascii')
        return _state('login_required', can_refresh=True, qr_image=self.qr_image,
                      qr_expires_at=self.wall_time() + remaining, qr_remaining_seconds=remaining)

    async def _read(self):
        data = await self._api('/QQLogin/CheckLoginStatus')
        if type(data.get('isLogin')) is not bool or any(
                key in data and type(data[key]) is not bool for key in ('isOffline', 'qrLoginAccepted', 'coreReady')):
            raise LoginError('protocol_error')
        if data['isLogin']:
            info = await self._api('/QQLogin/GetQQLoginInfo')
            uin = info.get('uin')
            if type(uin) not in {str, int} or not str(uin).isdigit():
                raise LoginError('protocol_error')
            if str(uin) != self.settings.env.get('QQBOT_ACCOUNT_ID', '').strip():
                return _state('account_mismatch')
            return _state('connecting')
        phase = data.get('loginPhase', '')
        if not isinstance(phase, str) or phase not in {'', 'waiting_qrcode', 'generating_qrcode', 'qrcode_scanned', 'initializing', 'ready', 'offline', 'reconnecting'}:
            raise LoginError('protocol_error')
        if phase in {'reconnecting', 'offline', 'ready'} or data.get('isOffline') is True:
            return _state('reconnecting')
        if data.get('qrLoginAccepted') is True or phase in {'qrcode_scanned', 'initializing'}:
            return _state('scanned')
        if phase == 'generating_qrcode':
            return _state('qr_unavailable', can_refresh=True)
        error = data.get('loginError', '')
        if not isinstance(error, str):
            raise LoginError('protocol_error')
        if error:
            lowered = error.lower()
            code = ('verification_required' if any(s in lowered for s in ('风控', '冻结', '安全验证', 'captcha')) else
                    'qr_expired' if any(s in lowered for s in ('失效', '过期', 'expired', 'timeout', '超时')) else 'login_failed')
            return _state(code, can_refresh=code != 'verification_required')
        return self._qr(data.get('qrcodeurl', ''))

    async def status(self, *, refresh=False):
        try:
            async with asyncio.timeout(12):
                async with self.lock:
                    local = self._local_state()
                    if local:
                        self.cache = None
                        self._clear_qr()
                        return local
                    if not refresh and self.cache and self.now() < self.cache_until:
                        if not self.cache['qr_image']:
                            return dict(self.cache)
                        remaining = QR_LIFETIME - (self.now() - self.qr_since)
                        if remaining > 0:
                            # Cache hits must report elapsed lifetime, not renew it.
                            return {**self.cache, 'qr_remaining_seconds': remaining,
                                    'qr_expires_at': self.wall_time() + remaining}
                    if refresh:
                        self.cache = None
                        self.rejected_qr = self.qr_fingerprint
                        self._clear_qr()
                        if self.now() - self.last_refresh < 10:
                            return _state('refresh_throttled')
                        before = await self._read()
                        local = self._local_state()
                        if local:
                            return local
                        if not before['can_refresh']:
                            return before
                        self.last_refresh = self.now()
                        self.rejected_qr = self.qr_fingerprint
                        self._clear_qr()
                        result = await self._api('/QQLogin/RefreshQRcode')
                        if result.get('restarting') is True:
                            state = _state('reconnecting')
                        else:
                            state = await self._read()
                    else:
                        state = await self._read()
                    state = self._local_state() or state
                    if not state['qr_image']:
                        self._clear_qr()
                    self.cache, self.cache_until = dict(state), self.now() + 2
                    self.last_logged_error = None
                    return state
        except TimeoutError:
            error = LoginError('timeout')
        except LoginError as exc:
            error = exc
        # Never include HTTP exceptions, provider bodies, addresses or QR content.
        self._clear_qr()
        state = self._local_state() or _state(error.code)
        self.cache, self.cache_until = dict(state), self.now() + 5
        if self.last_logged_error != error.code:
            log.warning('QQ登录服务访问失败 code=%s', error.code,
                exc_info=(LoginError, error, error.__traceback__), extra={'evt': {
                'module': 'qqbot', 'operation': 'login_status', 'error_code': error.code,
                'message_zh': MESSAGES[error.code], 'outcome': 'failed'}})
            self.last_logged_error = error.code
        return state


async def login_endpoint(request):
    if not _authorized(request):
        return JSONResponse({'error': '未登录或令牌无效'}, 401, headers=HEADERS)
    bridge = getattr(request.app.state, 'qqbot_login', None)
    if bridge is None:
        return JSONResponse(_state('service_unavailable'), 503, headers=HEADERS)
    if request.method == 'POST' and await request.body() not in {b'', b'{}'}:
        return JSONResponse({'error': '刷新二维码不接受额外参数。'}, 400, headers=HEADERS)
    return JSONResponse(await bridge.status(refresh=request.method == 'POST'), headers=HEADERS)


qqbot_login_routes = [
    Route('/admin/api/qqbot/login', login_endpoint, methods=['GET']),
    Route('/admin/api/qqbot/login/refresh', login_endpoint, methods=['POST']),
]
