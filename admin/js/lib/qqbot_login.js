// Login polling owns only this panel; settings inputs keep their current edits.
import { gw, esc } from '../api.js?v=20261027-note-latency-r3';

const LABELS = {
  disabled: '已关闭', unknown: '状态未知', unconfigured: '扫码恢复未配置', connected: '已连接',
  reconnecting: '正在重连', login_required: '需要扫码登录', scanned: '正在登录', connecting: '等待网关连接',
  account_mismatch: '登录账号不符', qr_unavailable: '等待二维码', qr_expired: '二维码已失效',
  login_failed: '登录失败', verification_required: '需要安全验证', service_unavailable: '登录服务不可用',
  auth_failed: '管理鉴权失败', two_factor_required: '管理服务需要验证', protocol_error: '登录接口异常',
  timeout: '读取超时', refresh_throttled: '请稍候再刷新',
};

function validStatus(data) {
  return data && Object.hasOwn(LABELS, data.state) && typeof data.message === 'string' && data.message.length <= 300
    && typeof data.can_refresh === 'boolean' && Number.isInteger(data.retry_after) && data.retry_after >= 0 && data.retry_after <= 30
    && typeof data.qr_image === 'string' && data.qr_image.length <= 200000
    && Number.isFinite(data.qr_expires_at)
    && Number.isFinite(data.qr_remaining_seconds)
    && (data.state === 'login_required'
      ? /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(data.qr_image)
        && data.qr_remaining_seconds > 0 && data.qr_remaining_seconds <= 90
      : data.qr_image === '' && data.qr_expires_at === 0 && data.qr_remaining_seconds === 0);
}

export function createQQLogin(root, { isCurrent, getSettings, request = gw, now = () => performance.now() }) {
  let active = false, disposed = false, epoch = 0, timer = null, expiryTimer = null;
  let controller = null, status = null, busy = false, rendered = null;
  const current = id => !disposed && active && !document.hidden && isCurrent() && epoch === id;

  function clearTimers() {
    clearTimeout(timer); clearTimeout(expiryTimer);
    timer = expiryTimer = null;
  }

  function cancel() {
    epoch++;
    clearTimers();
    controller?.abort();
    controller = null;
    status = null;
    busy = false;
  }

  function render() {
    if (disposed || !isCurrent()) return;
    const code = status?.state || 'unknown';
    const tone = code === 'connected' ? 'green' : ['disabled', 'unknown', 'unconfigured'].includes(code) ? 'muted' : 'amber';
    const qr = status?.qr_image || '';
    const canRetry = !['disabled', 'unknown', 'unconfigured', 'connected'].includes(code);
    const html = `<div class="kv"><span class="k">连接状态</span><span class="v"><span id="qqbot-runtime-tag" class="tag tag-${tone}">${LABELS[code]}</span></span></div>
      <p class="qq-login-note muted text-sm" role="status" aria-live="polite">${esc(status?.message || '正在读取QQ登录状态…')}</p>
      ${qr ? `<div class="qq-login-qr"><img src="${esc(qr)}" alt="机器人QQ登录二维码" width="232" height="232"><p class="muted text-sm">请使用机器人QQ账号扫码，并在手机QQ中确认登录。二维码失效后请刷新。</p></div>` : ''}
      <div class="qq-login-actions">
        ${status?.can_refresh ? `<button type="button" class="btn btn-secondary btn-sm" data-qq-login="refresh" ${busy ? 'disabled' : ''}>${busy ? '正在刷新…' : '刷新二维码'}</button>` : ''}
        ${canRetry ? `<button type="button" class="btn btn-secondary btn-sm" data-qq-login="retry" ${busy ? 'disabled' : ''}>重新检测</button>` : ''}
      </div>`;
    if (html !== rendered) { root.innerHTML = html; rendered = html; }
  }

  function localStatus() {
    const settings = getSettings();
    if (!settings || typeof settings.enabled !== 'boolean') {
      return { state: 'unknown', message: 'QQBot设置读取失败，请重新进入配置页后重试。' };
    }
    if (!settings.enabled) return { state: 'disabled', message: 'QQBot已关闭。' };
    return null;
  }

  function armExpiry(id) {
    clearTimeout(expiryTimer);
    if (status?.qr_image) {
      expiryTimer = setTimeout(() => {
        if (!current(id)) return;
        status = { state: 'qr_expired', message: '二维码已失效，请刷新二维码后重新扫码。', can_refresh: true, retry_after: 3 };
        render();
      }, Math.max(0, status.qrDeadline - now()));
    }
  }

  function schedule(id) {
    if (!current(id)) return;
    armExpiry(id);
    if (status?.retry_after) timer = setTimeout(() => read(), status.retry_after * 1000);
  }

  async function read(refresh = false) {
    if (!current(epoch) || busy) return;
    clearTimeout(timer); timer = null;
    const id = ++epoch;
    const local = localStatus();
    if (local) { status = local; render(); return; }
    const previous = status;
    busy = true;
    if (refresh) {
      clearTimeout(expiryTimer);
      status = { state: 'qr_unavailable', message: '正在刷新二维码…', can_refresh: true };
      render();
    }
    else armExpiry(id);
    const abort = controller = new AbortController();
    const startedAt = now();
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; abort.abort(); }, 15000);
    try {
      const data = await request('/admin/api/qqbot/login' + (refresh ? '/refresh' : ''), {
        method: refresh ? 'POST' : 'GET', signal: abort.signal, cache: 'no-store',
      });
      if (!current(id)) return;
      if (!validStatus(data)) throw new Error('invalid_login_state');
      if (data.qr_image) {
        // Subtract the whole request duration conservatively. Neither machine's
        // wall clock participates, and repeated reads cannot renew the same QR.
        const qrDeadline = Math.min(startedAt + data.qr_remaining_seconds * 1000,
          previous?.qr_image === data.qr_image ? previous.qrDeadline : Infinity);
        status = qrDeadline > now() ? { ...data, qrDeadline }
          : { state: 'qr_expired', message: '二维码已失效，请刷新二维码后重新扫码。', can_refresh: true, retry_after: 3 };
      } else status = data;
    } catch (error) {
      if (!current(id)) return;
      status = { state: timedOut ? 'timeout' : 'service_unavailable',
        message: error.status === 401 ? '管理登录已失效，请重新登录控制台。' : timedOut ? '读取QQ登录状态超时，请重试。' : 'QQ登录状态读取失败，请重新检测。',
        can_refresh: false, retry_after: error.status === 401 ? 0 : 5 };
    } finally {
      clearTimeout(deadline);
      if (current(id)) {
        controller = null; busy = false;
        // A setting may have changed while a request was in flight.
        status = localStatus() || status;
        render(); schedule(id);
      }
    }
  }

  const click = event => {
    const button = event.target.closest('[data-qq-login]');
    if (!button || !root.contains(button) || button.disabled) return;
    void read(button.dataset.qqLogin === 'refresh');
  };
  const visibility = () => {
    cancel();
    // QR data is removed from both DOM and memory while the document is hidden.
    root.innerHTML = '';
    rendered = null;
    if (active && !document.hidden && isCurrent()) void read();
  };
  root.addEventListener('click', click);
  document.addEventListener('visibilitychange', visibility);

  return {
    activate() { if (disposed) return; active = true; cancel(); render(); return read(); },
    reload() { if (disposed) return; cancel(); if (active && !document.hidden) { render(); return read(); } },
    deactivate() { active = false; cancel(); root.innerHTML = ''; rendered = null; },
    dispose() {
      disposed = true; active = false; cancel(); root.innerHTML = '';
      root.removeEventListener('click', click);
      document.removeEventListener('visibilitychange', visibility);
    },
  };
}
