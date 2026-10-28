import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { document, dispatch, UiEvent, flush } from './support/frontend_dom_fixture.mjs';

const workspace = process.argv[2];
const version = (await readFile(join(workspace, 'admin/js/ui.js'), 'utf8')).match(/ASSET_VERSION = '([^']+)'/)[1];
const load = name => import(pathToFileURL(join(workspace, 'admin/js', name)).href + '?v=' + version);
const { createQQLogin } = await load('lib/qqbot_login.js');
window.location = { origin: 'http://login.test' };
globalThis.localStorage = { getItem: () => 'isolated-test-token' };
const originalTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => { const timer = originalTimeout(...args); timer.unref(); return timer; };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const state = (code, extra = {}) => ({ state: code, message: 'fixture-message-' + code, can_refresh: false,
  qr_image: '', qr_expires_at: 0, qr_remaining_seconds: 0, retry_after: 3, ...extra });
const qr = () => state('login_required', { can_refresh: true, qr_image: 'data:image/svg+xml;base64,PHN2Zy8+',
  qr_expires_at: Date.now() / 1000 + 60, qr_remaining_seconds: 60 });
const response = data => ({ ok: true, json: async () => data });

function setup(request = async () => qr(), options = {}) {
  document.hidden = false;
  const root = document.createElement('div'); document.body.appendChild(root);
  const settings = { enabled: true, proactive_enabled: false, daily_limit: 30 };
  let current = true;
  const calls = [];
  const view = createQQLogin(root, { isCurrent: () => current, getSettings: () => settings,
    request: (path, opts) => { calls.push({ path, opts }); return request(path, opts); }, ...options });
  return { root, settings, calls, view, stale: () => { current = false; } };
}

test('QR opens automatically, scanned and restored states remove it', async () => {
  let next = qr(); const f = setup(async () => next);
  try {
    await f.view.activate();
    assert.ok(f.root.querySelector('img'));
    assert.match(f.root.textContent, /需要扫码登录/);
    for (const code of ['scanned', 'connecting', 'account_mismatch', 'connected']) {
      next = state(code); await f.view.reload();
      assert.equal(f.root.querySelector('img'), null);
    }
    assert.match(f.root.textContent, /已连接/);
    assert.equal(f.settings.proactive_enabled, false);
    assert.equal(f.settings.daily_limit, 30);
  } finally { f.view.dispose(); }
});

test('refresh clears old QR immediately and failure cannot put it back', async () => {
  const pending = deferred();
  const f = setup(async (path) => path.endsWith('/refresh') ? pending.promise : qr());
  try {
    await f.view.activate();
    f.root.querySelector('[data-qq-login="refresh"]').click(); await flush();
    assert.equal(f.root.querySelector('img'), null);
    assert.ok(f.calls.at(-1).opts.method === 'POST');
    assert.ok(f.root.querySelector('[data-qq-login="refresh"]').disabled);
    pending.reject(new Error('failed')); await flush();
    assert.equal(f.root.querySelector('img'), null);
    assert.match(f.root.textContent, /读取失败/);
  } finally { f.view.dispose(); }
});

test('an unchanged status preserves QR identity and keyboard focus during polling', async () => {
  const f = setup();
  try {
    await f.view.activate();
    const image = f.root.querySelector('img'), retry = f.root.querySelector('[data-qq-login="retry"]');
    retry.focus(); retry.click(); await flush();
    assert.equal(f.root.querySelector('img'), image);
    assert.equal(f.root.querySelector('[data-qq-login="retry"]'), retry);
    assert.equal(document.activeElement, retry);
  } finally { f.view.dispose(); }
});

test('disabled settings cause no requests and abort an old login result', async () => {
  const old = deferred(); const f = setup(() => old.promise);
  try {
    const loading = f.view.activate();
    f.settings.enabled = false; await f.view.reload();
    assert.equal(f.calls[0].opts.signal.aborted, true);
    assert.match(f.root.textContent, /已关闭/);
    old.resolve(qr()); await loading;
    assert.equal(f.calls.length, 1);
    assert.equal(f.root.querySelector('img'), null);
    assert.match(f.root.textContent, /已关闭/);
  } finally { f.view.dispose(); }
});

test('leaving API tab, document hiding and disposal clear QR and isolate late replies', async () => {
  const f = setup();
  await f.view.activate();
  f.view.deactivate(); assert.equal(f.root.textContent, '');
  await f.view.activate(); assert.ok(f.root.querySelector('img'));
  document.hidden = true; dispatch(document, new UiEvent('visibilitychange')); await flush();
  assert.equal(f.root.textContent, '');
  const before = f.calls.length;
  document.hidden = false; dispatch(document, new UiEvent('visibilitychange')); await flush();
  assert.equal(f.calls.length, before + 1); assert.ok(f.root.querySelector('img'));
  f.view.dispose();
  dispatch(document, new UiEvent('visibilitychange')); await flush();
  assert.equal(f.root.textContent, ''); assert.equal(f.calls.length, before + 1);
  const pending = deferred(); const late = setup(() => pending.promise);
  const loading = late.view.activate(); late.view.dispose(); pending.resolve(qr()); await loading;
  assert.equal(late.root.textContent, '');
});

test('an old request cannot overwrite a newer retry, including failures', async () => {
  for (const failed of [false, true]) {
    const old = deferred(); let first = true;
    const f = setup(() => { if (first) { first = false; return old.promise; } return state('connected'); });
    try {
      const loading = f.view.activate(); await f.view.reload();
      if (failed) old.reject(new Error('late failure')); else old.resolve(qr());
      await loading;
      assert.match(f.root.textContent, /已连接/); assert.equal(f.root.querySelector('img'), null);
    } finally { f.view.dispose(); }
  }
});

test('unexpected QR URLs, expired payloads and unauthorized responses clear QR safely', async () => {
  const invalid = [ { ...qr(), qr_image: 'https://external.test/qr.svg' },
    { ...qr(), qr_remaining_seconds: -1 }, { ...qr(), qr_remaining_seconds: 91 },
    { ...qr(), qr_remaining_seconds: NaN }, state('connected', { qr_image: qr().qr_image }) ];
  for (const next of invalid) {
    const f = setup(async () => next);
    try { await f.view.activate(); assert.equal(f.root.querySelector('img'), null); assert.match(f.root.textContent, /读取失败/); }
    finally { f.view.dispose(); }
  }
  const denied = setup(async () => { throw Object.assign(new Error('denied'), { status: 401 }); });
  try { await denied.view.activate(); assert.match(denied.root.textContent, /重新登录控制台/); }
  finally { denied.view.dispose(); }
});

test('QR expiration still removes image while the next poll is stalled', async () => {
  const savedSet = globalThis.setTimeout, savedClear = globalThis.clearTimeout;
  const timers = new Map(); let sequence = 0;
  globalThis.setTimeout = (fn, ms) => { const id = ++sequence; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const pending = deferred(); let first = true;
  const f = setup(() => { if (first) { first = false; return qr(); } return pending.promise; });
  try {
    await f.view.activate();
    const polling = [...timers.values()].find(item => item.ms === 3000);
    polling.fn(); await flush();
    assert.equal(f.calls.length, 2);
    const expires = [...timers.values()].find(item => item.ms > 50000);
    assert.ok(expires, 'expiry remains armed while polling awaits HTTP');
    expires.fn(); assert.equal(f.root.querySelector('img'), null);
    assert.match(f.root.textContent, /二维码已失效/);
    pending.resolve(state('reconnecting')); await flush();
  } finally { f.view.dispose(); globalThis.setTimeout = savedSet; globalThis.clearTimeout = savedClear; }
});

test('fresh QR remains usable with positive or negative browser clock skew', async () => {
  const realNow = Date.now;
  try {
    for (const skew of [0, -120000, 120000]) {
      const serverNow = realNow();
      const data = { ...qr(), qr_expires_at: serverNow / 1000 + 90, qr_remaining_seconds: 90 };
      Date.now = () => serverNow + skew;
      const f = setup(async () => data, { now: () => 1000 });
      try {
        await f.view.activate();
        assert.ok(f.root.querySelector('img'), `QR rejected at skew ${skew}: ${f.root.textContent}`);
        Date.now = () => serverNow + skew + 86400000;
        f.root.querySelector('[data-qq-login="retry"]').click(); await flush();
        assert.ok(f.root.querySelector('img'), 'changing the wall clock does not expire the QR');
      } finally { f.view.dispose(); }
    }
  } finally { Date.now = realNow; }
});

test('monotonic expiry subtracts request latency and cannot renew an unchanged QR', async () => {
  const savedSet = globalThis.setTimeout, savedClear = globalThis.clearTimeout;
  const timers = new Map(); let sequence = 0, tick = 1000;
  globalThis.setTimeout = (fn, ms) => { const id = ++sequence; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const data = qr();
  const f = setup(async () => { tick += 4000; return data; }, { now: () => tick });
  try {
    await f.view.activate();
    assert.ok(f.root.querySelector('img'));
    assert.equal([...timers.values()].find(item => item.ms > 3000).ms, 56000);
    tick += 1000;
    f.root.querySelector('[data-qq-login="retry"]').click(); await flush();
    assert.equal([...timers.values()].find(item => item.ms > 3000).ms, 51000);
    const expiry = [...timers.values()].find(item => item.ms > 3000);
    expiry.fn(); assert.equal(f.root.querySelector('img'), null);
    assert.match(f.root.textContent, /二维码已失效/);
  } finally { f.view.dispose(); globalThis.setTimeout = savedSet; globalThis.clearTimeout = savedClear; }
  tick = 1000;
  const slow = setup(async () => { tick += 3000; return { ...qr(), qr_remaining_seconds: 2 }; }, { now: () => tick });
  try {
    await slow.view.activate();
    assert.equal(slow.root.querySelector('img'), null);
    assert.match(slow.root.textContent, /二维码已失效/);
    assert.ok(slow.root.querySelector('[data-qq-login="refresh"]'));
  } finally { slow.view.dispose(); }
});

test('real config login updates preserve unsaved settings inputs and stop at API tab', async () => {
  const page = (await load('pages/config.js')).default;
  page.unmount(); let login = qr(); const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname; calls.push({ path, opts });
    if (path.endsWith('/qqbot/login')) return response(login);
    if (path.endsWith('/qqbot/settings')) return response({ enabled: true, proactive_enabled: false, writable: true,
      configured: true, proactive_configured: true, running: true, connected: false, daily_limit: 30,
      timezone: 'Asia/Shanghai', active_start: '08:00', active_end: '24:00', error: '' });
    return response({});
  };
  const root = document.createElement('div'); document.body.appendChild(root);
  try {
    await page.mount(root); await flush();
    const limit = root.querySelector('#qqbot-daily-limit-input'), start = root.querySelector('#qqbot-active-start-input');
    limit.value = '55'; start.value = '09:30';
    login = state('connected'); await page.qqLoginView.reload();
    assert.equal(root.querySelector('#qqbot-daily-limit-input'), limit); assert.equal(limit.value, '55');
    assert.equal(root.querySelector('#qqbot-active-start-input'), start); assert.equal(start.value, '09:30');
    const switching = page.switchConfigTab('api'); await flush();
    assert.equal(root.querySelector('[data-qq-login-panel]').textContent, ''); await switching;
    await page.switchConfigTab('general'); await flush();
    assert.match(root.querySelector('[data-qq-login-panel]').textContent, /已连接/);
    assert.equal(calls.filter(call => call.path.endsWith('/qqbot/settings') && call.opts.method === 'PUT').length, 0);
  } finally { page.unmount(); }
});
