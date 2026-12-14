import { gw } from '../api.js?v=20261029-qq-planning-r2';
import { esc, icon } from '../ui.js?v=20261029-qq-planning-r2';
import { toShanghaiInput } from './planning_time.js?v=20261029-qq-planning-r2';
import { closeRetroTimePop, openRetroTimePop } from './retro_time.js?v=20261029-qq-planning-r2';

const AUTOSAVE_DELAY = 800;
const REQUEST_TIMEOUT = 15000;
const DAY_MS = 86400000;
const planningDay = () => toShanghaiInput(Date.now() - 6 * 3600000).slice(0, 10);
const drafts = new Map();
const pendingWrites = new Map();
const draftChanges = new EventTarget();
const draftKey = path => `qi-goal-daily-note:${path}`;

function getDraft(path) {
  if (drafts.has(path)) return drafts.get(path);
  try {
    const value = JSON.parse(sessionStorage.getItem(draftKey(path)));
    if (typeof value?.body === 'string' && Number.isSafeInteger(value.revision)) return value;
  } catch { /* The editor still keeps its in-memory draft. */ }
  return null;
}

function recordDraft(path, draft) {
  if (draft) drafts.set(path, draft); else drafts.delete(path);
  try {
    if (draft) sessionStorage.setItem(draftKey(path), JSON.stringify(draft));
    else sessionStorage.removeItem(draftKey(path));
    return true;
  } catch { return false; }
}

function otherDraftDays(endpoint, selectedDay, today) {
  const pathPrefix = `${endpoint}/`;
  const storagePrefix = draftKey(pathPrefix);
  const paths = new Set(drafts.keys());
  try {
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index);
      if (key?.startsWith(storagePrefix)) paths.add(pathPrefix + key.slice(storagePrefix.length));
    }
  } catch { /* In-memory drafts are available if browser storage is blocked. */ }
  const days = [];
  for (const path of paths) {
    if (!path.startsWith(pathPrefix) || pendingWrites.has(path)) continue;
    const day = path.slice(pathPrefix.length);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day !== selectedDay && day <= today && getDraft(path)) days.push(day);
  }
  return days.sort().reverse();
}

const request = (path, options) => gw(path, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });

export function createGoalDailyNotes(goalId, onSaved = () => {}) {
  const endpoint = `/admin/api/planning/goals/${goalId}/notes`;
  const element = document.createElement('section');
  element.className = 'goal-daily-notes';
  element.setAttribute('aria-label', '每日完成备注');
  element.innerHTML = `<div class="goal-notes-title"><strong>每日完成备注</strong><span class="muted text-sm">上海时间 06:00 换日</span></div>
    <div class="goal-notes-dates">
      <input type="hidden" data-note-date>
      <button type="button" class="retro-time-field" data-note-calendar aria-label="备注日期" aria-haspopup="dialog" aria-expanded="false" disabled>
        <span data-note-date-label>选择日期</span>${icon('calendar')}
      </button>
      <button type="button" class="btn btn-quiet btn-sm" data-note-today disabled>今天</button>
      <select aria-label="最近备注" disabled><option value="">最近备注</option></select>
    </div>
    <div class="goal-notes-unsaved" data-note-unsaved aria-live="polite" hidden></div>
    <textarea aria-label="每日完成备注" rows="3" maxlength="50000" placeholder="记录这次完成情况…" disabled></textarea>
    <p class="muted text-sm goal-notes-status" role="status">正在读取备注…</p>
    <div class="goal-notes-dates">
      <button type="button" class="btn btn-secondary btn-sm" data-note-retry hidden>重试</button>
      <button type="button" class="btn btn-secondary btn-sm" data-note-remote hidden>使用已保存内容</button>
      <button type="button" class="btn btn-secondary btn-sm" data-note-draft hidden>保存我的草稿</button>
    </div>`;
  const date = element.querySelector('[data-note-date]');
  const dateButton = element.querySelector('[data-note-calendar]');
  const dateLabel = element.querySelector('[data-note-date-label]');
  const todayButton = element.querySelector('[data-note-today]');
  const recent = element.querySelector('select');
  const unsaved = element.querySelector('[data-note-unsaved]');
  const input = element.querySelector('textarea');
  const status = element.querySelector('[role="status"]');
  const retry = element.querySelector('[data-note-retry]');
  const remote = element.querySelector('[data-note-remote]');
  const draft = element.querySelector('[data-note-draft]');
  let today, dates = [], entry = null, read = 0, disposed = false;
  let clockDay = planningDay(), followsToday = true, clockTimer, calendar;
  let shownDraftDays = '';

  function paintDates() {
    recent.innerHTML = '<option value="">最近备注</option>' + dates.map(day => `<option value="${esc(day)}">${esc(day)}</option>`).join('');
    recent.disabled = !dates.length;
  }

  function paint(message, { canRetry = false, conflict = false } = {}) {
    status.textContent = message;
    retry.hidden = !canRetry;
    remote.hidden = draft.hidden = !conflict;
  }

  function paintOtherDrafts() {
    if (!today) return;
    const days = otherDraftDays(endpoint, date.value, today);
    const signature = days.join(',');
    if (signature === shownDraftDays) return;
    shownDraftDays = signature;
    unsaved.hidden = !days.length;
    unsaved.innerHTML = days.map(day => `<div class="goal-notes-dates">
      <span class="text-sm">${esc(day)} 的备注尚未确认保存，草稿已保留。</span>
      <button type="button" class="btn btn-secondary btn-sm" data-note-recover="${esc(day)}" aria-label="${esc(day)} 恢复并重试">恢复并重试</button>
    </div>`).join('');
  }

  function remember(state) {
    const dirty = state.text !== state.base.body || state.saving || state.conflict || state.failed;
    state.stored = recordDraft(state.path, dirty ? { body: state.text, revision: state.base.revision } : null);
  }

  function updateDates(state) {
    if (disposed) return;
    dates = dates.filter(day => day !== state.day);
    if (state.base.body.trim()) dates.push(state.day);
    dates = dates.sort().reverse().slice(0, 30);
    paintDates();
  }

  function save(state) {
    clearTimeout(state.timer);
    if (state.saving || state.conflict || (!state.failed && state.text === state.base.body)) return;
    state.failed = false;
    const body = state.text, revision = state.base.revision;
    if (entry === state) paint('正在保存…');
    // Waiters on the same date must see both the response and draft bookkeeping.
    const work = Promise.resolve().then(async () => {
      try {
        state.base = await request(state.path, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body, revision }) });
        updateDates(state);
        onSaved();
      } catch (error) {
        if (error.status === 409) {
          try {
            const latest = await request(state.path);
            if (latest.body === state.text) { state.base = latest; updateDates(state); }
            else state.conflict = latest;
          } catch { state.failed = true; }
        } else state.failed = true;
      } finally {
        state.saving = null;
        if (pendingWrites.get(state.path) === work) pendingWrites.delete(state.path);
        remember(state);
        if (entry === state) {
          if (state.conflict) paint('这天的备注已有更新，草稿已保留。', { conflict: true });
          else if (state.failed) paint(state.stored ? '未能确认保存，草稿已保留。' : '未能确认保存，请保留当前页面。', { canRetry: true });
          else paint(state.text === state.base.body ? '已保存' : '等待自动保存…');
        }
        if (!state.failed && !state.conflict && state.text !== state.base.body) {
          if (entry === state) schedule(state);
          else save(state);
        }
        // A save can finish after its editor changed dates or was reopened.
        draftChanges.dispatchEvent(new Event(endpoint));
      }
    });
    state.saving = work;
    pendingWrites.set(state.path, work);
  }

  function schedule(state) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => save(state), AUTOSAVE_DELAY);
  }

  function leaveEntry() {
    const previous = entry;
    entry = null;
    if (previous && !previous.failed) save(previous);
  }

  async function open(day, { restoreFocus = false } = {}) {
    if (!day || day > today) return;
    followsToday = day === today;
    leaveEntry();
    const version = ++read, path = `${endpoint}/${encodeURIComponent(day)}`;
    date.value = dateLabel.textContent = day;
    dateButton.setAttribute('aria-label', `备注日期：${day}`);
    input.disabled = true; input.value = '';
    paint('正在读取备注…');
    paintOtherDrafts();
    try {
      while (pendingWrites.has(path)) await pendingWrites.get(path);
      const base = await request(path);
      if (disposed || version !== read) return;
      const local = getDraft(path);
      const state = { day, path, base, text: local?.body ?? base.body };
      entry = state;
      input.value = state.text; input.disabled = false;
      if (state.text !== base.body && local.revision !== base.revision) {
        // Keep the original draft revision until the user resolves the conflict.
        state.conflict = base;
        state.base = { revision: local.revision, body: base.body };
        paint('这天的备注已有更新，草稿已保留。', { conflict: true });
      } else if (state.text !== base.body) {
        paint('已恢复草稿，等待自动保存…'); schedule(state);
      } else {
        remember(state);
        paint(base.body ? '已保存' : '输入后自动保存');
      }
      if (restoreFocus && (document.activeElement === document.body || document.activeElement === input)) {
        input.focus({ preventScroll: true });
      }
    } catch {
      if (!disposed && version === read) paint('无法读取这天的备注。', { canRetry: true });
    }
  }

  function showCalendar() {
    calendar = openRetroTimePop(dateButton, date, day => {
      checkDay();
      if (day && day !== date.value) void open(day);
    }, 'date', 'left', 'shanghai', { maxDate: today, todayDate: today });
  }

  function checkDay() {
    if (!today || disposed) return;
    const next = planningDay();
    if (next !== clockDay) {
      const calendarWasOpen = calendar?.isConnected;
      if (calendarWasOpen) closeRetroTimePop();
      clockDay = today = next;
      // Keep explicitly selected history on its own date. The old editor's
      // pending text is saved using its original path before opening today.
      if (followsToday) void open(today, { restoreFocus: document.activeElement === input });
      if (calendarWasOpen) showCalendar();
    }
    clearTimeout(clockTimer);
    const nextBoundary = Date.parse(`${next}T06:00:00+08:00`) + DAY_MS;
    clockTimer = setTimeout(checkDay, Math.max(1, nextBoundary - Date.now()));
  }

  async function start() {
    paint('正在读取备注…');
    try {
      const result = await request(endpoint);
      if (disposed) return;
      today = result.today; dates = result.dates;
      dateButton.disabled = todayButton.disabled = false;
      paintDates();
      checkDay();
      if (!date.value) void open(today);
    } catch {
      if (!disposed) paint('无法读取每日备注。', { canRetry: true });
    }
  }

  dateButton.onclick = () => {
    checkDay();
    if (calendar?.isConnected) closeRetroTimePop(true);
    else showCalendar();
  };
  todayButton.onclick = () => {
    checkDay();
    if (date.value !== today || (!entry && !retry.hidden)) void open(today);
  };
  recent.onchange = () => {
    checkDay();
    if (recent.value && recent.value !== date.value) void open(recent.value);
    recent.value = '';
  };
  unsaved.onclick = event => {
    const day = event.target.closest('[data-note-recover]')?.dataset.noteRecover;
    if (!day) return;
    checkDay();
    void open(day);
  };
  retry.onclick = () => { if (entry) save(entry); else if (today) void open(date.value); else void start(); };
  input.onfocus = checkDay;
  input.onbeforeinput = event => {
    checkDay();
    if (!entry) event.preventDefault();
  };
  input.oninput = () => {
    checkDay();
    if (!entry) { input.value = ''; return; }
    entry.text = input.value;
    remember(entry);
    if (entry.conflict) return;
    if (entry.saving) return;
    paint(!entry.failed && entry.text === entry.base.body ? '已保存' : '等待自动保存…');
    schedule(entry);
  };
  remote.onclick = () => {
    if (!entry?.conflict) return;
    entry.base = entry.conflict; entry.conflict = null;
    entry.text = input.value = entry.base.body;
    remember(entry); updateDates(entry); paint('已载入保存的内容');
  };
  draft.onclick = () => {
    if (!entry?.conflict) return;
    entry.base = entry.conflict; entry.conflict = null;
    remember(entry);
    if (entry.text === entry.base.body) paint('已保存'); else save(entry);
  };
  window.addEventListener('focus', checkDay);
  document.addEventListener('visibilitychange', checkDay);
  draftChanges.addEventListener(endpoint, paintOtherDrafts);
  void start();
  return { element, dispose() {
    disposed = true; ++read;
    clearTimeout(clockTimer);
    window.removeEventListener('focus', checkDay);
    document.removeEventListener('visibilitychange', checkDay);
    draftChanges.removeEventListener(endpoint, paintOtherDrafts);
    if (calendar?.isConnected) closeRetroTimePop();
    leaveEntry();
  } };
}
