import { gw } from '../api.js?v=20261029-qq-planning-r2';
import { empty, errorBlock, esc, icon, loading, modal } from '../ui.js?v=20261029-qq-planning-r2';
import { formatLoggedDuration } from './planning_display.js?v=20261029-qq-planning-r2';
import { toShanghaiInput } from './planning_time.js?v=20261029-qq-planning-r2';
import { closeRetroTimePop, openRetroTimePop } from './retro_time.js?v=20261029-qq-planning-r2';

const API = '/admin/api/planning/summaries';
const LABELS = { day: '日记', week: '周记', month: '月记' };
const CATEGORIES = { completed: ['已完成', 'check'], unfinished: ['未完成', 'clock'], skipped: ['此次不执行'] };
const INITIAL = { title: '', body: '', revision: 0 };
const AUTOSAVE_DELAY = 800;
const ENTRY_REQUEST_TIMEOUT = 15000;
const MAX_SUBMITTED_WRITES = 64;
const MAX_SUBMITTED_TEXTS = 2;
const pendingWrites = new Map();
const localToday = () => toShanghaiInput(new Date(Date.now() - 6 * 3600000)).slice(0, 10);
const sameText = (a, b) => a.title === b.title && a.body === b.body;
const sameDraft = (a, b) => a && b && a.revision === b.revision && sameText(a, b);
const countBodyCharacters = (body) => body.match(/\S/gu)?.length ?? 0;
// Match Python str.strip() in the summary API, including U+0085 and excluding U+FEFF.
const SUMMARY_SPACE = String.raw`\x09-\x0d\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const OUTER_SUMMARY_SPACE = new RegExp(`^[${SUMMARY_SPACE}]+|[${SUMMARY_SPACE}]+$`, 'g');
const SUMMARY_NONSPACE = new RegExp(`[^${SUMMARY_SPACE}]`);
const stripSummaryTitle = (title) => title.replace(OUTER_SUMMARY_SPACE, '');
const matchesEntry = (draft, entry) => stripSummaryTitle(draft.title) === entry.title && draft.body === entry.body;
const mayApply = (entry, submitted) => submitted.some(write => entry.revision === write.revision);
const summaryDraftKey = (kind, start) => `qi-planning-summary-draft:${kind}:${start}`;
const resolvedLegacyKey = (key) => key + ':resolved-legacy';

async function fingerprint(text) {
  if (!crypto.subtle) return null;
  const content = new TextEncoder().encode(JSON.stringify([stripSummaryTitle(text.title), text.body]));
  try {
    const digest = await crypto.subtle.digest('SHA-256', content);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    console.warn({ location: 'planning_summaries.fingerprint', stack: error.stack });
    return null;
  }
}

async function submittedWrite(payload) {
  const digest = await fingerprint(payload);
  if (!digest) return payload;
  return { revision: payload.revision, advance_revision: payload.advance_revision, digest };
}

function sameSubmittedWrite(first, second) {
  if (first.revision !== second.revision || first.advance_revision !== second.advance_revision) return false;
  if (first.digest || second.digest) return first.digest === second.digest;
  return typeof first.body === 'string' && sameText(first, second);
}

function limitSubmittedWrites(writes) {
  const recent = [];
  const untrackedRevisions = new Set();
  let storedTexts = 0;
  for (let index = writes.length - 1; index >= 0; index -= 1) {
    const write = writes[index];
    const hasText = typeof write.body === 'string';
    if (recent.length >= MAX_SUBMITTED_WRITES || (hasText && storedTexts >= MAX_SUBMITTED_TEXTS)
        || (!hasText && !write.digest)) {
      untrackedRevisions.add(write.revision);
      continue;
    }
    if (hasText) storedTexts += 1;
    recent.push(write);
  }
  // Keep the revision of a pruned write so a stale read cannot clear the draft.
  return [...Array.from(untrackedRevisions, revision => ({ revision })), ...recent.reverse()];
}

async function submittedWrites(draft) {
  const stored = draft?.submitted;
  if (!stored) return [];
  let writes = stored;
  if (!Array.isArray(stored)) {
    const { fence, ...write } = stored;
    writes = fence ? [write, { ...fence, revision: write.revision, advance_revision: true }] : [write];
  }
  if (writes.some(write => typeof write.body === 'string')) {
    writes = await Promise.all(writes.map(write => typeof write.body === 'string' ? submittedWrite(write) : write));
  }
  return limitSubmittedWrites(writes);
}

async function confirmsWrite(entry, submitted) {
  const candidates = submitted.filter(write => entry.revision === write.revision + 1);
  if (candidates.some(write => typeof write.body === 'string' && matchesEntry(write, entry))) return true;
  if (!candidates.some(write => write.digest)) return false;
  const digest = await fingerprint(entry);
  return !!digest && candidates.some(write => write.digest === digest);
}

function storedDraft(key, storage = 'sessionStorage') {
  try {
    const draft = JSON.parse(window[storage].getItem(key));
    return draft && typeof draft.body === 'string' && typeof draft.title === 'string'
      && Number.isInteger(draft.revision) ? draft : null;
  } catch (error) {
    console.warn('无法读取每日总结草稿', error.name);
    return null;
  }
}

function restoreDraft(key) {
  const draft = storedDraft(key);
  if (draft?.legacySource) return draft;
  // The legacy draft is a shared source. Every tab can make its own copy.
  const legacy = storedDraft(key, 'localStorage');
  if (draft) return sameDraft(draft, legacy) ? { ...draft, legacySource: legacy } : draft;
  if (!legacy || sameDraft(legacy, storedDraft(resolvedLegacyKey(key), 'localStorage'))) return null;
  const copy = { ...legacy, legacySource: legacy };
  try {
    if (sessionStorage.getItem(key) === 'null') return null;
    sessionStorage.setItem(key, JSON.stringify(copy));
  } catch (error) {
    console.warn({ location: 'planning_summaries.restoreDraft', stack: error.stack });
  }
  return copy;
}

function resolveLegacyDraft(key, source) {
  if (!sameDraft(source, storedDraft(key, 'localStorage'))) return;
  try {
    // Retire this exact source on confirmed save, without deleting the shared data or tab copies.
    localStorage.setItem(resolvedLegacyKey(key), JSON.stringify(source));
  } catch (error) {
    console.warn({ location: 'planning_summaries.resolveLegacyDraft', stack: error.stack });
  }
}

function clearDraft(key, expected) {
  if (!sameDraft(expected, storedDraft(key))) return;
  try {
    // Remember that this tab resolved its copy so the shared draft isn't restored again.
    sessionStorage.setItem(key, 'null');
  } catch (error) {
    console.warn({ location: 'planning_summaries.clearDraft', stack: error.stack });
  }
}

function weekOf(day) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function disclosureTitle(glyph, content) {
  return `<summary>${glyph ? icon(glyph) : ''}<span class="summary-disclosure-label">${content}</span>${icon('chevron-down', 'memory-more-chevron')}</summary>`;
}

function diaryItems(diaries) {
  return diaries.map(entry => `<details class="memory-more" data-summary-open="${esc(entry.period_start)}">
    ${disclosureTitle('journal', `<span>${esc(entry.period_start)} ${esc(entry.title || '日记')}</span>
      <span class="summary-preview summary-diary-preview">${esc(entry.body.trim().slice(0, 120))}</span>
    `)}
    <div class="memory-more-body summary-prose">${esc(entry.body)}</div>
  </details>`).join('');
}

function diaryList(kind, diaries) {
  if (!diaries.length) return '<p class="summary-muted">这段时间还没有日记。</p>';
  if (kind === 'week') return diaryItems(diaries);
  const weeks = new Map();
  for (const diary of diaries) {
    const monday = weekOf(diary.period_start);
    if (!weeks.has(monday)) weeks.set(monday, []);
    weeks.get(monday).push(diary);
  }
  return Array.from(weeks, ([monday, entries]) => `<details class="memory-more" data-summary-open="week-${esc(monday)}">
    ${disclosureTitle('calendar', `${esc(monday)} 起 · ${entries.length} 篇`)}
    <div class="memory-more-body">${diaryItems(entries)}</div>
  </details>`).join('');
}

function statsMarkup(kind, context) {
  const items = context.items;
  const totalSeconds = items.reduce((total, row) => total + (row.seconds || 0), 0);
  const groups = Object.entries(CATEGORIES).map(([id, [label, glyph]]) => {
    const rows = items.filter(row => row.category === id);
    const unit = kind !== 'day' && id === 'unfinished' ? '项次' : '项';
    return `<details class="memory-more" data-summary-open="stats-${id}">
      ${disclosureTitle(glyph, `${label} <span class="summary-stat-value"><strong>${rows.length}</strong> ${unit}</span>`)}
      <div class="memory-more-body">${rows.length ? `<ul>${rows.map(row => `<li>
        ${kind === 'day' ? '' : `<time>${esc(row.day.slice(5))}</time> `}
        ${esc(row.content)}
        ${row.reason ? `<span class="summary-muted"> · ${esc(row.reason)}</span>` : ''}
        ${id === 'completed' ? `<span class="summary-muted"> · ${row.seconds ? esc(formatLoggedDuration(row.seconds)) : '耗时未记录'}</span>` : ''}
      </li>`).join('')}</ul>` : '<p class="summary-muted">暂无记录</p>'}</div>
    </details>`;
  }).join('');
  return `${context.history_incomplete ? '<p class="summary-muted">历史统计不完整，以下仅列可确认的待办。</p>' : ''}
    ${groups}
    <p class="summary-stat-duration">已记录实际耗时 <strong>${totalSeconds ? esc(formatLoggedDuration(totalSeconds)) : '暂无'}</strong></p>`;
}

function updateDetails(host, markup) {
  if (host.dataset.markup === markup) return;
  const focused = host.contains(document.activeElement)
    ? document.activeElement.closest('summary')?.parentElement.dataset.summaryOpen : undefined;
  const scrollPositions = [host.closest('.summary-context'), host.closest('.modal-body')]
    .filter(Boolean).map(el => [el, el.scrollTop]);
  const open = new Set(Array.from(host.querySelectorAll('[data-summary-open][open]'),
    el => el.dataset.summaryOpen));
  host.innerHTML = markup;
  host.dataset.markup = markup;
  for (const el of host.querySelectorAll('[data-summary-open]')) {
    el.open = open.has(el.dataset.summaryOpen);
    if (el.dataset.summaryOpen === focused) el.firstElementChild.focus({ preventScroll: true });
  }
  for (const [el, scrollTop] of scrollPositions) el.scrollTop = scrollTop;
}

export function createPlanningSummaries(host) {
  let kind = 'day';
  let today = localToday();
  let cursor = null;
  let listVersion = 0;
  let dialog = null;
  let datePicker = null;
  let visible = false;

  host.innerHTML = `<div class="card">
    <div class="plan-region-head"><h2 class="plan-region-title">${icon('journal')}每日总结</h2><span class="plan-region-sub">上海时间 06:00 换日</span></div>
    <div class="summary-toolbar">
      <div class="subtabs" role="group" aria-label="记录类型">
        ${Object.entries(LABELS).map(([id, label]) => `<button type="button" class="subtab" data-summary-kind="${id}">${label}</button>`).join('')}
      </div>
    </div>
    <input type="hidden" data-summary-date>
    <div data-summary-list></div>
    <button type="button" class="btn btn-secondary" data-summary-more hidden>加载更早记录</button>
  </div>`;
  const dateInput = host.querySelector('[data-summary-date]');
  const list = host.querySelector('[data-summary-list]');
  const more = host.querySelector('[data-summary-more]');

  async function loadList(append = false) {
    const version = ++listVersion;
    const params = new URLSearchParams({ kind });
    if (append && cursor) params.set('before', cursor);
    if (!append) {
      list.innerHTML = loading('正在读取记录…');
      more.hidden = true;
    }
    more.disabled = true;
    try {
      const data = await gw(`${API}?${params}`);
      if (!visible || version !== listVersion) return;
      today = data.today;
      const cards = data.entries.map(row => `<button type="button" class="plan-item summary-card" data-summary-open-entry="${esc(row.period_start)}">
        <span class="summary-card-meta"><time datetime="${esc(row.period_start)}">${esc(row.period_start)}</time>
          <strong class="plan-item-title">${esc(row.title || LABELS[kind])}</strong></span>
        <span class="summary-preview">${esc(row.preview)}</span>
      </button>`).join('');
      if (append) list.insertAdjacentHTML('beforeend', cards);
      else list.innerHTML = cards || empty('还没有记录。点击「写记录」开始写吧。');
      cursor = data.next_before;
      more.hidden = !cursor;
      more.textContent = '加载更早记录';
    } catch (error) {
      if (!visible || version !== listVersion) return;
      const message = errorBlock(`${esc(error.message)} <button type="button" class="btn btn-secondary btn-sm" data-summary-retry>重试</button>`);
      if (!append) list.innerHTML = message;
      else {
        more.textContent = '读取失败，点击重试';
      }
    } finally {
      if (version === listVersion) more.disabled = false;
    }
  }

  function setKind(next) {
    if (datePicker?.isConnected) closeRetroTimePop();
    kind = next;
    today = localToday();
    more.textContent = '加载更早记录';
    for (const button of host.querySelectorAll('[data-summary-kind]')) {
      const active = button.dataset.summaryKind === kind;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    void loadList();
  }

  function chooseDate(button) {
    if (!visible || dialog) return;
    if (datePicker?.isConnected) {
      closeRetroTimePop(true);
      return;
    }
    dateInput.value = today;
    datePicker = openRetroTimePop(button, dateInput, day => {
      if (visible && day && day <= today) open(day);
    }, 'date', 'left', 'shanghai', { maxDate: today, todayDate: today });
  }

  function open(day) {
    if (dialog || !day) return;
    const openedKind = kind;
    const endpoint = `${API}/${openedKind}/${encodeURIComponent(day)}`;
    const view = modal({
      title: `${LABELS[openedKind]} <span class="summary-period" data-summary-period></span>`,
      wide: true,
      body: `<div class="summary-columns">
          <div class="summary-writing" data-summary-writing>${loading('正在读取正文…')}</div>
          <button type="button" class="btn btn-quiet btn-xs summary-context-toggle" aria-expanded="true">
            <span>收起</span>${icon('chevron-right')}
          </button>
          <div class="summary-context-slot">
            <aside class="summary-context" aria-label="记录回顾">
              <h4 class="summary-context-title">待办回顾</h4>
              <div data-summary-stats>${loading('正在整理待办…')}</div>
              ${openedKind === 'day' ? '' : `<h4 class="summary-context-diaries">${icon('journal')}这段时间的日记</h4><div data-summary-diaries></div>`}
            </aside>
          </div>
        </div>`,
      footer: `<button type="button" class="btn btn-secondary" data-summary-edit hidden>编辑</button>
        <p class="summary-message" data-summary-message role="status"></p>
        <button type="button" class="btn btn-secondary" data-summary-retry-save hidden>重试保存</button>
        <button type="button" class="btn btn-secondary" data-summary-keep-draft hidden>保留草稿并关闭</button>
        <button type="button" class="btn btn-primary" data-summary-done hidden>完成</button>`,
      onMaskClose: () => { void finish(); },
      onDismiss: () => {
        clearTimeout(saveTimer);
        dialog = null;
        if (savedEntry && visible && kind === openedKind) void loadList();
      },
    });
    const { root } = view;
    root.classList.add('summary-dialog');
    const writing = root.querySelector('[data-summary-writing]');
    const stats = root.querySelector('[data-summary-stats]');
    const diaries = root.querySelector('[data-summary-diaries]');
    const actions = root.querySelector('.modal-foot');
    actions.hidden = true;
    const message = root.querySelector('[data-summary-message]');
    const edit = root.querySelector('[data-summary-edit]');
    const done = root.querySelector('[data-summary-done]');
    const retrySave = root.querySelector('[data-summary-retry-save]');
    const keepDraft = root.querySelector('[data-summary-keep-draft]');
    let entry = INITIAL;
    let draftKey;
    let draftRevision;
    let lastDraft;
    let legacySource;
    let submitted = [];
    let editing = false;
    let composing = false;
    let conflicted = false;
    let failed = false;
    let finishing = false;
    let draftStored = true;
    let savedEntry = false;
    let saveAfter = 0;
    let saveTimer;
    let saving;
    let entryPending = false;
    let contextPending = false;
    const active = () => dialog === view;

    function draftText() {
      return { title: writing.querySelector('input').value, body: writing.querySelector('textarea').value };
    }

    function status(text, { retry = false, leave = false } = {}) {
      message.textContent = draftStored ? text : `${text} 浏览器无法保留草稿，请保留当前窗口。`.trim();
      retrySave.hidden = !retry;
      keepDraft.hidden = !(leave || finishing) || !draftStored;
    }

    function remember(text = draftText()) {
      try {
        if (!submitted.length && !conflicted && matchesEntry(text, entry)) {
          clearDraft(draftKey, lastDraft);
          lastDraft = null;
        } else {
          const draft = { ...text, revision: draftRevision, legacySource, submitted: submitted.length ? submitted : null };
          sessionStorage.setItem(draftKey, JSON.stringify(draft));
          lastDraft = draft;
        }
        draftStored = true;
      } catch (error) {
        draftStored = false;
        console.warn({ location: 'planning_summaries.remember', stack: error.stack });
      }
    }

    function renderReader() {
      editing = false;
      actions.hidden = false;
      edit.hidden = false;
      writing.innerHTML = `${entry.title ? `<h4>${esc(entry.title)}</h4>` : ''}
        <button type="button" class="summary-prose summary-read-body" data-summary-read-body title="点击正文编辑">${esc(entry.body)}</button>`;
      const reader = writing.querySelector('[data-summary-read-body]');
      reader.onclick = event => {
        const selection = document.getSelection();
        if (event.detail && selection?.type === 'Range' && reader.contains(selection.anchorNode)) return;
        const position = event.detail && document.caretRangeFromPoint?.(event.clientX, event.clientY);
        const offset = position?.startContainer === reader.firstChild ? position.startOffset : entry.body.length;
        renderEditor(entry, offset);
      };
    }

    function conflict(latest) {
      conflicted = true;
      submitted = [];
      remember();
      status('已暂停自动保存，请核对版本。', { leave: true });
      const panel = writing.querySelector('[data-summary-conflict]');
      panel.hidden = false;
      panel.innerHTML = `<p>这篇记录已更新。请核对已保存的版本，再决定是否用当前草稿保存。</p>
        <details class="memory-more">${disclosureTitle('journal', '查看已保存的正文')}
          <div class="memory-more-body">
          ${latest.title ? `<strong>${esc(latest.title)}</strong>` : ''}
          <div class="summary-prose">${esc(latest.body || '暂无正文')}</div>
          </div>
        </details>
        <button type="button" class="btn btn-secondary btn-sm" data-summary-use-draft>继续使用当前草稿</button>`;
      panel.querySelector('button').onclick = () => {
        entry = latest;
        draftRevision = latest.revision;
        conflicted = false;
        panel.hidden = true;
        remember();
        void flush({ immediate: true });
      };
    }

    function renderEditor(text, offset = text.body.length) {
      editing = true;
      draftRevision = text.revision;
      actions.hidden = false;
      edit.hidden = true;
      done.hidden = false;
      writing.innerHTML = `<div class="field"><label for="summary-entry-title">标题（可选）</label>
          <input id="summary-entry-title" type="text" maxlength="120" spellcheck="false" placeholder="${LABELS[openedKind]}"></div>
        <div class="field"><label for="summary-entry-body">正文</label>
          <textarea id="summary-entry-body" rows="12" maxlength="50000" spellcheck="false" placeholder="记录这段时间的想法…" aria-describedby="summary-entry-count"></textarea>
          <p id="summary-entry-count" class="summary-word-count"></p></div>
        <div class="summary-conflict" data-summary-conflict hidden></div>`;
      writing.querySelector('input').value = text.title;
      const body = writing.querySelector('textarea');
      body.value = text.body;
      updateWordCount(body.value);
      body.focus();
      body.setSelectionRange(offset, offset);
      if (text.revision !== entry.revision) conflict(entry);
    }

    function updateWordCount(body) {
      writing.querySelector('#summary-entry-count').textContent = `${countBodyCharacters(body)} 字`;
    }

    function onInput() {
      const text = draftText();
      updateWordCount(text.body);
      remember(text);
      clearTimeout(saveTimer);
      saveAfter = Date.now() + AUTOSAVE_DELAY;
      if (composing || saving || conflicted || failed) {
        if (conflicted || failed || finishing) keepDraft.hidden = !draftStored;
        return;
      }
      if (submitted.length) {
        scheduleSave();
      } else if (matchesEntry(text, entry)) {
        status(entry.revision ? '已保存' : '');
      } else if (!SUMMARY_NONSPACE.test(text.body)) {
        status('填写正文后会自动保存。');
      } else {
        scheduleSave();
      }
    }

    function scheduleSave() {
      status('等待自动保存…');
      saveTimer = setTimeout(() => { void flush(); }, Math.max(0, saveAfter - Date.now()));
    }

    function acceptWrite(latest) {
      entry = latest;
      draftRevision = latest.revision;
      submitted = [];
      resolveLegacyDraft(draftKey, legacySource);
      legacySource = null;
      savedEntry = true;
    }

    async function requestEntry(options = {}) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), ENTRY_REQUEST_TIMEOUT);
      try {
        return await gw(endpoint, { ...options, signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) throw new Error('网关响应超时，请重试。', { cause: error });
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }

    async function reconcileWrite({ fromConflict = false } = {}) {
      const result = await requestEntry();
      if (!active()) return false;
      const latest = result.entry || INITIAL;
      const confirmed = await confirmsWrite(latest, submitted);
      if (!active()) return false;
      const stillPending = mayApply(latest, submitted);
      if (confirmed || (!stillPending && matchesEntry(draftText(), latest))) {
        acceptWrite(latest);
      } else if (fromConflict && stillPending) {
        throw new Error('上一笔保存仍待确认。');
      } else if (fromConflict || latest.revision !== draftRevision) {
        conflict(latest);
        return false;
      } else if (!stillPending) {
        submitted = [];
      }
      // Reading the old revision leaves its outstanding writes eligible to commit.
      remember();
      return true;
    }

    async function writeSubmitted(payload, attempt) {
      const previous = submitted;
      const newWrite = !previous.some(write => sameSubmittedWrite(write, attempt));
      if (newWrite) {
        submitted = limitSubmittedWrites([...previous, attempt]);
        remember();
      }
      status('正在保存…');
      const write = requestEntry({
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      // Reopening the same period only needs to wait for the PUT to settle.
      const settled = write.then(() => true, () => false);
      pendingWrites.set(draftKey, settled);
      try {
        const result = await write;
        if (!active()) {
          if (visible && kind === openedKind) void loadList();
          return false;
        }
        acceptWrite(result);
        remember();
        return true;
      } catch (error) {
        if (!active()) return false;
        if (error.code === 'summary_conflict') return reconcileWrite({ fromConflict: true });
        if (error.code === 'invalid_payload' && newWrite) {
          submitted = previous;
          remember();
        }
        throw error;
      } finally {
        if (pendingWrites.get(draftKey) === settled) pendingWrites.delete(draftKey);
      }
    }

    async function savePending({ detach }) {
      try {
        if (submitted.length) {
          status('正在核对保存结果…');
          if (!await reconcileWrite()) return false;
        }
        while (active() && !composing) {
          const text = draftText();
          const unchanged = matchesEntry(text, entry);
          const pending = mayApply(entry, submitted);
          if (unchanged && !pending) {
            status(entry.revision ? '已保存' : '');
            return true;
          }
          if (!SUMMARY_NONSPACE.test(text.body)) {
            if (pending) {
              status('上一笔保存仍待确认。填写正文后才能保存。', { retry: true, leave: true });
            } else {
              status('填写正文后会自动保存。', { leave: true });
            }
            return false;
          }
          if (!finishing && Date.now() < saveAfter) {
            scheduleSave();
            return false;
          }
          const payload = { title: stripSummaryTitle(text.title), body: text.body, revision: draftRevision };
          // An unchanged write needs a revision bump to fence earlier writes.
          if (unchanged) payload.advance_revision = true;
          // Route changes dismiss the dialog immediately, so record their first PUT synchronously.
          const attempt = detach ? payload : await submittedWrite(payload);
          if (!active() || composing) break;
          if (!matchesEntry(draftText(), payload) || (!finishing && Date.now() < saveAfter)) continue;
          if (!await writeSubmitted(payload, attempt)) return false;
        }
        if (active() && composing) status('等待输入完成…');
        return false;
      } catch (error) {
        if (active()) {
          failed = true;
          status(`保存未确认。${error.message}`, { retry: true, leave: true });
        }
        return false;
      }
    }

    function flush({ immediate = false, detach = false } = {}) {
      clearTimeout(saveTimer);
      if (!editing || conflicted || composing) return Promise.resolve(false);
      if (immediate) saveAfter = 0;
      if (!saving) {
        failed = false;
        saving = savePending({ detach }).finally(() => { saving = null; });
      }
      return saving;
    }

    async function finish() {
      if (finishing) return;
      if (!editing) {
        view.close();
        return;
      }
      if (composing) {
        status('请先结束输入法组字。');
        return;
      }
      finishing = true;
      done.disabled = true;
      if (saving && draftStored) keepDraft.hidden = false;
      try {
        if (await flush() && active()) view.close();
      } finally {
        finishing = false;
        done.disabled = false;
      }
    }

    async function readContext() {
      if (contextPending || !active() || document.hidden) return;
      contextPending = true;
      try {
        const context = await gw(endpoint + '/context');
        if (!active()) return;
        updateDetails(stats, statsMarkup(openedKind, context));
        if (diaries) updateDetails(diaries, diaryList(openedKind, context.diaries));
      } catch {
        if (active() && stats.dataset.markup === undefined) {
          stats.textContent = '暂时无法读取统计，稍后会自动重试。';
        }
      } finally {
        contextPending = false;
      }
    }

    async function loadEntry() {
      if (entryPending || !active()) return;
      entryPending = true;
      writing.innerHTML = loading('正在读取正文…');
      try {
        // A route change can dismiss the old dialog while its PUT is still in flight.
        const start = openedKind === 'week' ? weekOf(day) : openedKind === 'month' ? day.slice(0, 7) + '-01' : day;
        const pending = pendingWrites.get(summaryDraftKey(openedKind, start));
        if (pending) await pending;
        if (!active()) return;
        const result = await requestEntry();
        if (!active()) return;
        entry = result.entry || INITIAL;
        root.querySelector('[data-summary-period]').textContent = openedKind === 'day'
          ? result.period_start : `${result.period_start} 至 ${result.period_end}`;
        draftKey = summaryDraftKey(openedKind, result.period_start);
        let draft = restoreDraft(draftKey);
        const pendingDraftWrites = await submittedWrites(draft);
        const confirmed = await confirmsWrite(entry, pendingDraftWrites);
        if (!active()) return;
        legacySource = draft?.legacySource;
        if (draft && matchesEntry(draft, entry) && !mayApply(entry, pendingDraftWrites)) {
          resolveLegacyDraft(draftKey, legacySource);
          clearDraft(draftKey, draft);
          legacySource = null;
          draft = null;
        }
        if (draft) {
          lastDraft = draft;
          status('已恢复本地草稿');
          if (confirmed) {
            resolveLegacyDraft(draftKey, legacySource);
            legacySource = null;
            renderEditor({ ...draft, revision: entry.revision });
            remember();
          } else {
            submitted = pendingDraftWrites;
            renderEditor(draft);
            if (submitted.length && !conflicted) {
              remember();
              status('已恢复本地草稿，上一笔保存待确认。', { retry: true, leave: true });
            }
          }
        } else if (result.entry) {
          renderReader();
        } else {
          renderEditor(entry);
        }
      } catch (error) {
        if (!active()) return;
        writing.innerHTML = errorBlock(`${esc(error.message)} <button type="button" class="btn btn-secondary btn-sm" data-summary-retry-entry>重试</button>`);
        const retry = writing.querySelector('[data-summary-retry-entry]');
        retry.onclick = () => { if (retry.isConnected) void loadEntry(); };
      } finally {
        entryPending = false;
      }
    }

    writing.addEventListener('compositionstart', () => {
      composing = true;
      clearTimeout(saveTimer);
    });
    writing.addEventListener('compositionend', () => {
      composing = false;
      onInput();
    });
    writing.addEventListener('input', onInput);
    edit.onclick = () => renderEditor(entry);
    done.onclick = () => { void finish(); };
    retrySave.onclick = () => { void flush({ immediate: true }); };
    keepDraft.onclick = () => { if (draftStored) view.close(); };

    const columns = root.querySelector('.summary-columns');
    const contextPanel = root.querySelector('.summary-context');
    const contextToggle = root.querySelector('.summary-context-toggle');
    contextPanel.id = `${root.getAttribute('aria-labelledby')}-context`;
    contextToggle.setAttribute('aria-controls', contextPanel.id);
    contextToggle.onclick = () => {
      const collapsed = columns.classList.toggle('is-context-collapsed');
      contextPanel.inert = collapsed;
      contextToggle.setAttribute('aria-expanded', String(!collapsed));
      contextToggle.firstElementChild.textContent = collapsed ? '展开回顾' : '收起';
    };
    dialog = view;
    view.refresh = readContext;
    view.flushOnHide = () => { if (!failed) void flush({ immediate: true, detach: true }); };
    void loadEntry();
    void readContext();
  }

  host.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.summaryKind) setKind(button.dataset.summaryKind);
    else if (button.dataset.summaryOpenEntry) open(button.dataset.summaryOpenEntry);
    else if (button === more) void loadList(true);
    else if (button.hasAttribute('data-summary-retry')) void loadList();
  };
  return {
    chooseDate,
    show() { visible = true; setKind(kind); },
    hide() {
      visible = false;
      listVersion += 1;
      if (datePicker?.isConnected) closeRetroTimePop();
      datePicker = null;
      dialog?.flushOnHide();
      dialog?.close();
    },
    refresh() {
      if (!visible) return;
      today = localToday();
      void dialog?.refresh();
    },
    dispose() { this.hide(); host.onclick = null; },
  };
}
