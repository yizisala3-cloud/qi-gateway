"""Exercise the real private adapter and routes against simulated NapCat HTTP."""
import asyncio
import base64
import hashlib
import json
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from starlette.applications import Starlette
from starlette.testclient import TestClient

from gateway.config import cfg
from gateway.qqbot_login import QQLogin, QR_LIFETIME, qqbot_login_routes, _state

QR = 'https://txz.qq.com/p?k=isolated-login-fixture-A'


class QQLoginTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tick = 100.0
        self.calls = []
        self.info = {'uin': '12345', 'online': True}
        self.data = {'isLogin': False, 'loginPhase': 'waiting_qrcode', 'loginError': '', 'qrcodeurl': QR}
        self.failure = None
        self.credential = 'signed-fixture-A'
        self.refresh_same = False
        self.settings = SimpleNamespace(env={
            'QQBOT_NAPCAT_WEBUI_URL': 'http://napcat.private:6099',
            'QQBOT_NAPCAT_WEBUI_TOKEN': 'private-webui-test-secret', 'QQBOT_ACCOUNT_ID': '12345'},
            closing=False, read_error='', flags={'enabled': True, 'proactive_enabled': False, 'daily_limit': 30},
            runtime=SimpleNamespace(stopped=False, transport=SimpleNamespace(ready=False)))
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(self.serve), trust_env=False)
        self.addAsyncCleanup(self.client.aclose)
        self.bridge = QQLogin(self.settings, client=self.client, now=lambda: self.tick, wall_time=lambda: 2000 + self.tick)
        self.addAsyncCleanup(self.bridge.close)

    async def serve(self, request):
        path = request.url.path
        self.calls.append((path, json.loads(request.content), request.headers.get('authorization')))
        if self.failure:
            failed = self.failure(request)
            if failed is not None:
                return failed
        if path == '/api/auth/login':
            self.assertEqual(json.loads(request.content), {'hash': hashlib.sha256(
                b'private-webui-test-secret.napcat').hexdigest()})
            self.assertNotIn('authorization', request.headers)
            data = {'Credential': self.credential}
        else:
            if request.headers.get('authorization') != 'Bearer ' + self.credential:
                return httpx.Response(200, json={'code': -1, 'message': 'Unauthorized'})
            if path.endswith('CheckLoginStatus'):
                data = dict(self.data)
            elif path.endswith('GetQQLoginInfo'):
                data = dict(self.info)
            elif path.endswith('RefreshQRcode'):
                if not self.refresh_same:
                    self.data.update(qrcodeurl=QR + '-B', loginError='')
                data = {'qrcodeurl': self.data['qrcodeurl']}
            else:
                self.fail('Unexpected NapCat operation: ' + path)
        return httpx.Response(200, json={'code': 0, 'message': 'success', 'data': data})

    async def read_again(self, **changes):
        self.data.update(changes)
        self.tick += 3
        return await self.bridge.status()

    async def test_disabled_unknown_unconfigured_and_connected_have_no_network_or_storage_effects(self):
        for attr, value, expected in [('flags', {'enabled': False}, 'disabled'),
                ('read_error', 'broken settings', 'unknown')]:
            old = getattr(self.settings, attr)
            setattr(self.settings, attr, value)
            self.assertEqual((await self.bridge.status())['state'], expected)
            setattr(self.settings, attr, old)
        self.bridge.configured = False
        self.assertEqual((await self.bridge.status())['state'], 'unconfigured')
        self.settings.runtime.transport.ready = True
        self.assertEqual((await self.bridge.status())['state'], 'connected')
        self.assertEqual(self.calls, [])
        self.assertEqual(self.settings.flags, {'enabled': True, 'proactive_enabled': False, 'daily_limit': 30})

    async def test_qr_authentication_cache_and_local_expiration_without_provider_ttl(self):
        result = await self.bridge.status()
        self.assertEqual(result['state'], 'login_required')
        svg = base64.b64decode(result['qr_image'].split(',')[1])
        self.assertIn(b'<svg', svg)
        self.assertNotIn(QR.encode(), svg)
        self.assertLessEqual(result['qr_expires_at'] - 2100, QR_LIFETIME)
        self.assertEqual(result['qr_remaining_seconds'], QR_LIFETIME)
        self.assertEqual(await self.bridge.status(), result)
        self.assertEqual(len(self.calls), 2)
        self.tick += QR_LIFETIME + 1
        expired = await self.bridge.status()
        self.assertEqual(expired['state'], 'qr_expired')
        self.assertEqual(expired['qr_image'], '')
        self.assertEqual(sum(path.endswith('/auth/login') for path, _, _ in self.calls), 1)

    async def test_transition_reconnecting_scanned_online_and_target_verification(self):
        await self.bridge.status()
        for phase, expected in [('reconnecting', 'reconnecting'), ('offline', 'reconnecting'),
                ('ready', 'reconnecting'), ('generating_qrcode', 'qr_unavailable'),
                ('qrcode_scanned', 'scanned'), ('initializing', 'scanned')]:
            result = await self.read_again(loginPhase=phase)
            self.assertEqual(result['state'], expected)
            self.assertFalse(result['qr_image'])
        result = await self.read_again(isLogin=True, loginPhase='ready')
        self.assertEqual(result['state'], 'connecting')
        self.info['uin'] = '98765'
        self.assertEqual((await self.read_again())['state'], 'account_mismatch')
        self.settings.runtime.transport.ready = True
        self.assertEqual((await self.bridge.status())['state'], 'connected')
        self.assertEqual(self.bridge.qr_image, '')

    async def test_provider_login_errors_are_classified_without_raw_content(self):
        for raw, expected in [('登录态已失效 private-path secret', 'qr_expired'),
                ('QRCode expired private-token', 'qr_expired'), ('需要安全验证 private', 'verification_required'),
                ('some private upstream body', 'login_failed')]:
            result = await self.read_again(loginError=raw)
            self.assertEqual(result['state'], expected)
            self.assertFalse(result['qr_image'])
            self.assertNotIn('private', json.dumps(result))

    async def test_refresh_replaces_qr_and_throttles_repeated_posts(self):
        first = await self.bridge.status()
        result = await self.bridge.status(refresh=True)
        self.assertEqual(result['state'], 'login_required')
        self.assertNotEqual(result['qr_image'], first['qr_image'])
        self.assertEqual((await self.bridge.status(refresh=True))['state'], 'refresh_throttled')
        self.assertEqual(sum(path.endswith('RefreshQRcode') for path, _, _ in self.calls), 1)

    async def test_refresh_never_reuses_previous_qr_if_provider_has_not_replaced_it(self):
        await self.bridge.status()
        self.refresh_same = True
        result = await self.bridge.status(refresh=True)
        self.assertEqual(result['state'], 'qr_unavailable')
        self.assertFalse(result['qr_image'])
        self.assertFalse((await self.read_again())['qr_image'])

    async def test_failed_refresh_clears_old_qr_even_after_retry(self):
        await self.bridge.status()
        self.failure = lambda req: httpx.Response(200, json={'code': -1, 'message': 'PRIVATE_URL_SECRET'}) if req.url.path.endswith('RefreshQRcode') else None
        with self.assertLogs('gateway.qqbot.login', 'WARNING') as logs:
            failed = await self.bridge.status(refresh=True)
        self.assertEqual(failed['state'], 'login_failed')
        self.assertFalse(failed['qr_image'])
        self.assertNotIn('PRIVATE_URL_SECRET', '\n'.join(logs.output))
        self.failure = None
        self.tick += 6
        self.assertFalse((await self.bridge.status())['qr_image'])

    async def test_refresh_does_not_interrupt_logged_in_scanned_or_reconnecting(self):
        for update in ({'isLogin': True}, {'loginPhase': 'qrcode_scanned'}, {'loginPhase': 'reconnecting'}):
            self.data.update({'isLogin': False, 'loginPhase': 'waiting_qrcode', **update})
            result = await self.bridge.status(refresh=True)
            self.assertFalse(result['qr_image'])
        self.assertFalse(any(path.endswith('RefreshQRcode') for path, _, _ in self.calls))

    async def test_parallel_reads_share_provider_request(self):
        results = await asyncio.gather(*(self.bridge.status() for _ in range(8)))
        self.assertTrue(all(item == results[0] for item in results))
        self.assertEqual(len(self.calls), 2)

    async def test_provider_restart_renews_signed_credential_once(self):
        await self.bridge.status()
        self.credential = 'signed-fixture-B'
        result = await self.read_again()
        self.assertEqual(result['state'], 'login_required')
        self.assertEqual(sum(path.endswith('/auth/login') for path, _, _ in self.calls), 2)

    async def test_failed_auth_is_rate_limited_and_totp_is_explicit(self):
        self.failure = lambda req: httpx.Response(200, json={'code': -1, 'message': 'token is invalid'})
        self.assertEqual((await self.bridge.status())['state'], 'auth_failed')
        self.tick += 6
        self.assertEqual((await self.bridge.status())['state'], 'auth_failed')
        self.assertEqual(len(self.calls), 1)
        self.failure = lambda req: httpx.Response(200, json={'code': 0, 'data': {'require2FA': True}})
        self.tick += 60
        self.assertEqual((await self.bridge.status())['state'], 'two_factor_required')

    async def test_auth_recovers_under_continuous_polling_without_extending_backoff(self):
        self.failure = lambda req: httpx.Response(200, json={'code': -1, 'message': 'login rate limit'})
        self.assertEqual((await self.bridge.status())['state'], 'auth_failed')
        retry_at = self.bridge.auth_retry_at
        self.failure = None
        for tick in range(105, 160, 5):
            self.tick = tick
            self.assertEqual((await self.bridge.status())['state'], 'auth_failed')
            self.assertEqual(self.bridge.auth_retry_at, retry_at)
        self.tick = retry_at
        self.assertEqual((await self.bridge.status())['state'], 'login_required')
        self.assertEqual(sum(path.endswith('/auth/login') for path, _, _ in self.calls), 2)

    async def test_auth_backoff_survives_parallel_polling_and_manual_refresh(self):
        self.failure = lambda req: httpx.Response(200, json={'code': -1, 'message': 'token is invalid'})
        await self.bridge.status()
        retry_at = self.bridge.auth_retry_at
        for tick in range(105, 160, 5):
            self.tick = tick
            results = await asyncio.gather(*(self.bridge.status(refresh=bool(i % 2)) for i in range(8)))
            self.assertTrue(all(result['state'] == 'auth_failed' for result in results))
            self.assertEqual(self.bridge.auth_retry_at, retry_at)
        self.assertEqual(len(self.calls), 1)
        self.tick = retry_at
        await self.bridge.status()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.bridge.auth_retry_at, retry_at + 60)

    async def test_rejected_renewed_credential_also_uses_a_fixed_backoff(self):
        self.failure = lambda req: (httpx.Response(200, json={'code': -1, 'message': 'Unauthorized'})
            if not req.url.path.endswith('/auth/login') else None)
        self.assertEqual((await self.bridge.status())['state'], 'auth_failed')
        deadline, calls = self.bridge.auth_retry_at, len(self.calls)
        for tick in range(105, 160, 5):
            self.tick = tick
            await self.bridge.status(refresh=True)
            self.assertEqual(self.bridge.auth_retry_at, deadline)
        self.assertEqual(len(self.calls), calls)
        self.failure = None
        self.tick = deadline
        self.assertEqual((await self.bridge.status())['state'], 'login_required')

    async def test_relative_qr_lifetime_counts_down_on_cache_hits_despite_wall_clock_jumps(self):
        first = await self.bridge.status()
        self.tick += .5
        self.bridge.wall_time = lambda: -100000
        second = await self.bridge.status()
        self.assertEqual(second['qr_remaining_seconds'], first['qr_remaining_seconds'] - .5)
        self.assertEqual(len(self.calls), 2)
        self.tick += .5
        self.bridge.wall_time = lambda: 10000000
        third = await self.bridge.status()
        self.assertEqual(third['qr_remaining_seconds'], first['qr_remaining_seconds'] - 1)
        self.assertEqual(len(self.calls), 2)
        self.tick += QR_LIFETIME
        expired = await self.bridge.status()
        self.assertEqual(expired['state'], 'qr_expired')
        self.assertEqual(expired['qr_remaining_seconds'], 0)

    async def test_malformed_payload_and_qr_origin_are_rejected_without_proxying(self):
        for data in ({'isLogin': 'false'}, {'isLogin': False, 'loginPhase': 'unexpected'},
                {'isLogin': False, 'loginPhase': {}},
                {'isLogin': False, 'qrcodeurl': 'https://evil.test/secret'},
                {'isLogin': False, 'qrcodeurl': 'javascript:alert(1)'},
                {'isLogin': False, 'qrcodeurl': 'https://qq.com:bad/secret'},
                {'isLogin': False, 'qrcodeurl': 'https://qq.com/?k=' + '测' * 900},
                {'isLogin': False, 'qrcodeurl': 'https://qq.com@evil.test/secret'}):
            self.data = data
            self.tick += 6
            result = await self.bridge.status()
            self.assertEqual(result['state'], 'protocol_error')
            self.assertFalse(result['qr_image'])
        self.assertTrue(all(path.startswith('/api/') for path, _, _ in self.calls))

    async def test_bounded_response_timeout_redirect_and_bad_json_have_safe_errors(self):
        failures = [(httpx.Response(200, content=b'x' * 65537), 'protocol_error'),
                    (httpx.Response(200, json={'code': -1, 'message': {}}), 'protocol_error'),
                    (httpx.Response(200, content=b'{bad json'), 'protocol_error'),
                    (httpx.Response(302, headers={'location': 'https://evil.test/'}), 'service_unavailable')]
        for response, expected in failures:
            self.tick += 61
            self.failure = lambda req: response
            self.assertEqual((await self.bridge.status())['state'], expected)
        def timeout(req):
            raise httpx.ReadTimeout('PRIVATE_HOST_SECRET')
        self.failure = timeout
        self.tick += 61
        with self.assertLogs('gateway.qqbot.login', 'WARNING') as logs:
            self.assertEqual((await self.bridge.status())['state'], 'timeout')
        self.assertNotIn('PRIVATE_HOST_SECRET', '\n'.join(logs.output))

    async def test_switch_off_or_connection_recovery_during_request_wins(self):
        original = self.bridge._read
        async def turn_off():
            result = await original()
            self.settings.flags['enabled'] = False
            return result
        self.bridge._read = turn_off
        result = await self.bridge.status()
        self.assertEqual(result['state'], 'disabled')
        self.assertFalse(result['qr_image'])
        self.settings.flags['enabled'] = True
        async def recover():
            result = await original()
            self.settings.runtime.transport.ready = True
            return result
        self.bridge._read = recover
        self.assertEqual((await self.read_again())['state'], 'connected')

    async def test_whole_operation_has_a_deadline(self):
        async def slow():
            await asyncio.sleep(1)
        self.bridge._read = slow
        real_timeout = asyncio.timeout
        with patch('gateway.qqbot_login.asyncio.timeout', lambda _: real_timeout(.01)):
            self.assertEqual((await self.bridge.status())['state'], 'timeout')


class QQLoginRouteTests(unittest.TestCase):
    def test_routes_require_configured_matching_management_token_and_no_store(self):
        for configured in ('', 'test-management-token'):
            bridge = SimpleNamespace(status=AsyncMock(return_value=_state('disabled')))
            app = Starlette(routes=qqbot_login_routes)
            app.state.qqbot_login = bridge
            with patch.object(cfg, 'GATEWAY_TOKEN', configured), TestClient(app) as client:
                for path, method in [('/admin/api/qqbot/login', 'GET'), ('/admin/api/qqbot/login/refresh', 'POST')]:
                    for token in ('', 'wrong', 'test-management-token'):
                        response = client.request(method, path, headers={'Authorization': 'Bearer ' + token})
                        self.assertEqual(response.status_code, 200 if configured and token == configured else 401)
                        self.assertEqual(response.headers['cache-control'], 'no-store')
                response = client.post('/admin/api/qqbot/login/refresh', json={'url': 'https://evil.test'},
                    headers={'Authorization': 'Bearer test-management-token'})
                self.assertEqual(response.status_code, 400 if configured else 401)
            self.assertEqual(bridge.status.await_count, 2 if configured else 0)

    def test_missing_bridge_is_reported_and_main_registers_routes(self):
        from gateway.main import app as main_app
        paths = {route.path for route in main_app.routes}
        self.assertIn('/admin/api/qqbot/login', paths)
        self.assertIn('/admin/api/qqbot/login/refresh', paths)
        with patch.object(cfg, 'GATEWAY_TOKEN', 'test'), TestClient(Starlette(routes=qqbot_login_routes)) as client:
            response = client.get('/admin/api/qqbot/login', headers={'Authorization': 'Bearer test'})
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.json()['state'], 'service_unavailable')
