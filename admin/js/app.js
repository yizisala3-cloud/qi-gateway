// app.js - shell: login, sidebar, routing, theme, mobile drawers
import { NAV, ROUTE_INDEX } from './routes.js?v=20261029-qq-planning-r2';
import { loading, errorBlock, icon, esc } from './ui.js?v=20261029-qq-planning-r2';
import { gw, getToken, setToken, clearToken } from './api.js?v=20261029-qq-planning-r2';
import { initHeaderDivider } from './lib/header_divider.js?v=20261029-qq-planning-r2';
import { initRetroSelects } from './lib/retro_select.js?v=20261029-qq-planning-r2';
import { initRetroTooltips } from './lib/retro_tooltip.js?v=20261029-qq-planning-r2';
import { initHelpNotes } from './lib/help_notes.js?v=20261106-help-inline-r1';
import { initScrollbars } from './lib/scrollbars.js?v=20261029-qq-planning-r2';

const DEFAULT_ROUTE = 'planning';
const ASSET_VERSION = '20261029-qq-planning-r2';
const PERSONA_ASSET_VERSION = '20261028-persona-fixes-r1';

function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('qi-theme', t);
  const btn = document.getElementById('theme-btn');
  if (btn) btn.innerHTML = icon(t === 'night' ? 'sun' : 'moon');
}
function initTheme() { applyTheme(localStorage.getItem('qi-theme') === 'night' ? 'night' : 'day'); }

// 页眉分隔线：紫藤花枝（缺省）/ 铃兰花枝 / 直线，选择持久化在 localStorage，
// 由配置页的「页眉花饰」卡片循环切换。规则元素在 index.html 静态区，每页共享。
const DIVIDER_VARIANTS = ['wisteria', 'lily3', 'straight'];
function applyDivider(v) {
  localStorage.setItem('qi-divider', v);
  const el = document.querySelector('.page-head-rule');
  if (el) el.dataset.variant = v;
  return v;
}
function initDivider() {
  const saved = localStorage.getItem('qi-divider');
  applyDivider(DIVIDER_VARIANTS.includes(saved) ? saved : 'wisteria');
}
function isAuthed() { return !!getToken(); }
function isUnauthorized(error) { return error.status === 401 || error.status === 403; }

async function authenticate() {
  const result = await gw('/admin/api/auth');
  if (result.authenticated !== true) throw new Error('管理鉴权响应无效，请稍后重试。');
}

function showLogin(message = '') {
  document.getElementById('login-page').style.display = 'flex';
  document.getElementById('layout').style.display = 'none';
  document.getElementById('login-error').textContent = message;
}
function showApp() {
  document.getElementById('login-page').style.display = 'none';
  document.getElementById('layout').style.display = 'flex';
}

async function tryLogin(token, saved = false) {
  setToken(token);
  try {
    await authenticate();
    showApp(); renderSidebar();
    if (!location.hash) location.hash = '#/' + DEFAULT_ROUTE;
    await route(); refreshStatus(true);
  } catch (e) {
    // A connection or service failure is not evidence that this token is invalid.
    if (isUnauthorized(e)) clearToken();
    const message = isUnauthorized(e)
      ? (saved ? '已保存的 Token 被拒绝' : '登录失败')
      : '暂时无法验证登录，请重试';
    showLogin(`${message}：${e.message}`);
  }
}

function renderSidebar() {
  const nav = document.getElementById('sidebar-nav');
  nav.innerHTML = NAV.map(grp => `
    ${grp.title ? `<div class="nav-group-title">${esc(grp.title)}</div>` : ''}
    <div class="nav-group">${grp.items.map(it => `
      <a class="nav-item" href="#/${it.key}" data-key="${it.key}" draggable="false">
        ${icon(it.icon)}<span class="nav-label">${esc(it.label)}</span>
      </a>`).join('')}</div>`).join('');
  nav.querySelectorAll('.nav-item').forEach(a => {
    a.addEventListener('click', () => closeSidebar());
  });
}

function highlight(key) {
  document.querySelectorAll('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.key === key));
}

let currentMod = null;
let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  const raw = location.hash.replace(/^#\/?/, '');
  const [key, qs] = raw.split('?');
  const params = Object.fromEntries(new URLSearchParams(qs || ''));
  const meta = ROUTE_INDEX[key];
  const content = document.getElementById('content');
  const root = document.getElementById('page-root');
  if (!meta) { location.hash = '#/' + DEFAULT_ROUTE; return; }
  highlight(key);
  // 花饰定位器按本页按钮的实际位置寻找空位。
  document.querySelector('.page-head-rule')?.setAttribute('data-page', key);
  document.getElementById('page-crumb').textContent = meta.group || 'qi-dashboard';
  document.getElementById('page-title').textContent = meta.label;
  document.getElementById('page-desc').textContent = meta.desc || '';
  document.title = `${meta.label} - qi-dashboard`;
  content.scrollTop = 0;
  root.innerHTML = loading();
  try { currentMod?.unmount?.(); } catch {}
  currentMod = null;
  try {
    const pageVersion = key === 'persona' ? PERSONA_ASSET_VERSION
      : key === 'planning' ? '20261112-goals-r12'
      : key === 'config' ? '20261110-memory-mcp-r1'
      : key === 'memories' ? '20261029-paper-r1' : ASSET_VERSION;
    const mod = (await import(`./pages/${key}.js?v=${pageVersion}`)).default;
    if (seq !== routeSeq) return;
    currentMod = mod;
    root.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'fade-in';
    root.appendChild(wrap);
    await mod.mount(wrap, params);
    if (seq === routeSeq) document.dispatchEvent(new CustomEvent('qi-page-ready', { detail: { key } }));
  } catch (e) {
    if (seq !== routeSeq) return;
    if (isUnauthorized(e)) {
      clearToken(); showLogin('登录已过期，请重新输入网关 Token。');
      return;
    }
    console.error(e);
    root.innerHTML = errorBlock(`页面加载失败：${esc(e.message)}`);
  }
}

async function refreshStatus(authorized = false) {
  const dot = document.getElementById('status-dot');
  if (!dot) return;
  try {
    if (!authorized) await authenticate();
    dot.innerHTML = '<span class="dot dot-green"></span>在线';
    dot.className = 'status-chip online';
  } catch (e) {
    dot.innerHTML = `<span class="dot dot-red"></span>${isUnauthorized(e) ? '未授权' : '连接异常'}`;
    dot.className = 'status-chip offline';
    if (isUnauthorized(e)) {
      clearToken(); showLogin('登录已过期，请重新输入网关 Token。');
    }
  }
}

function closeSidebar() {
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-backdrop')?.classList.remove('show');
}

async function boot() {
  initTheme();
  initDivider();
  initHeaderDivider();
  initRetroSelects();
  initRetroTooltips();
  initHelpNotes();
  initScrollbars();
  document.getElementById('theme-btn')?.addEventListener('click', () => {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'night' ? 'day' : 'night');
  });
  document.getElementById('login-btn')?.addEventListener('click', () => {
    const val = document.getElementById('login-input').value.trim(); if (val) tryLogin(val);
  });
  document.getElementById('login-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { const val = e.target.value.trim(); if (val) tryLogin(val); }
  });
  document.getElementById('menu-btn')?.addEventListener('click', () => {
    document.getElementById('sidebar')?.classList.add('open');
    document.getElementById('sidebar-backdrop')?.classList.add('show');
  });
  document.getElementById('sidebar-backdrop')?.addEventListener('click', closeSidebar);
  window.addEventListener('hashchange', route);
  if (isAuthed()) {
    await tryLogin(getToken(), true);
  } else showLogin();
}
boot();
