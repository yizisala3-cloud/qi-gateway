import { gw } from '../api.js?v=20261029-qq-planning-r2';
import { modal, confirm, toast, esc, icon, loading, empty, errorBlock } from '../ui.js?v=20261029-qq-planning-r2';
import { createRetroTimeField } from './retro_time.js?v=20261029-qq-planning-r2';
import { createRetroSelectField } from './retro_select.js?v=20261029-qq-planning-r2';
import { toShanghaiInput, fromShanghaiInput } from './planning_time.js?v=20261029-qq-planning-r2';

const BASE = '/admin/api/qqbot/reminders';
const repeats = { once: '单次', daily: '每天', weekly: '每周' };
const states = { active: '启用中', paused: '已暂停', cancelled: '已取消', completed: '已结束' };
const outcomes = { confirmed: '已确认发送', unknown: '投递结果未知，请在QQ核实', failed: '未发送', missed: '已错过', queued:'等待发送', in_flight:'正在发送', completed:'已结束', cancelled:'已取消' };
const HISTORY_MS = 72*3600000;
// Requests outlive their editor and planning page. Keep unknown requests in
// memory so reopening the page can verify the same operation identity.
const saveOperations = new Map();
const saveObservers = new Set();
// Keep version/terminal facts after an item leaves plans or its history expires.
// No reminder content or historical snapshot is retained in this index.
const knownReminders = new Map();
const notifySave = (kind, operation) => saveObservers.forEach(observer => observer(kind,operation));
const archived = row => ['completed','cancelled'].includes(row.state);
const fmt = value => value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value)) : '—';
const fullTime = value => value ? new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai',
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23' })
  .format(new Date(typeof value === 'number' ? value*1000 : value)) : '—';
const eventKey = item => item.key || `${item.source || 'history'}:${item.reminder_id || item.task_id || ''}:${item.at}`;
const sourceLabel = item => item.source === 'followup' ? 'AI跟进' : item.source === 'planning'
  ? `待办${item.kind === 'start' ? '开始' : '结束'}${item.advance ? '前5分钟' : ''}` : '独立提醒';
const heading = (label, name) => `<h4 class="plan-detail-section-title">${icon(name)}<span>${label}</span><span class="plan-detail-rule" aria-hidden="true"></span></h4>`;
const field = (label, value) => `<div class="kv"><span class="k">${label}</span><span class="v copyable-text">${esc(value)}</span></div>`;
const button = (action, title, id = '', disabled = false) => `<button class="btn btn-secondary btn-sm" data-reminder-act="${action}" data-id="${esc(id)}" ${disabled ? 'disabled' : ''}>${title}</button>`;
const uncertainResult = error => error.resultUnknown || !error.status || error.status >= 500;
const failureReason = error => [401,403].includes(error.status) ? '登录已失效或权限不足，请重新登录后重试'
  : error.status === 404 ? '提醒已不存在或已被清理，请重新读取列表'
  : error.message.replace(/^\d{3}\s+[^:]*:\s*/, '');

async function reminderRequest(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),20000);
  try {
    return await gw(path,{...options,signal:controller.signal});
  } catch (error) {
    if (controller.signal.aborted) throw new Error('请求超时，请检查网络后重试');
    if (error.resultUnknown && (!options.method || options.method === 'GET')) throw new Error('未收到完整的读取结果，请重试');
    throw error;
  } finally { clearTimeout(timeout); }
}

function checkSaved(result, row = null, action = null) {
  const saved = result?.reminder;
  if (result?.ok !== true || result.saved !== true || !saved || typeof saved.id !== 'string' || !saved.id
      || typeof saved.content !== 'string' || !Number.isFinite(Date.parse(saved.at))
      || !Object.hasOwn(states,saved.state) || !Object.hasOwn(repeats,saved.repeat)
      || !Number.isInteger(saved.version) || saved.version < 1 || row && saved.id !== row.id
      || row && saved.version <= row.version
      || action && saved.state !== {pause:'paused',resume:'active',cancel:'cancelled'}[action]) {
    throw new Error('未收到完整的提醒保存结果，无法确认操作是否成功');
  }
}

function checkOverview(result) {
  if (!result || !['plans','events','history'].every(key => Array.isArray(result[key]))
      || result.all_events != null && !Array.isArray(result.all_events)
      || result.server_now != null && !Number.isFinite(Date.parse(result.server_now))
      || ['plans','events','history','all_events'].some(key => result[key]?.some(item => !item
        || typeof item.content !== 'string' || !Number.isFinite(Date.parse(item.at))))
      || result.plans.some(item => !item.id || !Object.hasOwn(states,item.state) || !Object.hasOwn(repeats,item.repeat))) {
    throw new Error('提醒列表响应不完整，请重试');
  }
  if (result.reminder_states != null) {
    if (!Array.isArray(result.reminder_states) || result.reminder_states.some(item => !item
        || typeof item.id !== 'string' || !item.id || !Number.isInteger(item.version) || item.version < 1
        || !Object.hasOwn(states,item.state))) throw new Error('提醒状态摘要不完整，请重试');
    const index = new Map(result.reminder_states.map(item => [item.id,item]));
    const planIds = new Set(result.plans.map(item => item.id));
    if (index.size !== result.reminder_states.length || result.plans.some(item => {
      const state = index.get(item.id);
      return !state || state.version !== item.version || state.state !== item.state;
    }) || result.reminder_states.some(item => !archived(item) && !planIds.has(item.id))) {
      throw new Error('提醒状态摘要与当前计划不一致，请重试');
    }
  }
}

function saveFailure(operation) {
  return `“${operation.payload.content}”${operation.uncertain ? '保存结果未确认' : '保存失败'}${operation.verificationFailed ? '；本次核实未完成' : ''}：${failureReason(operation.error)}。${operation.uncertain
    ? '请核实原请求后再决定是否新建提醒。' : '请核对后再操作。'}`;
}

function executeSave(operation) {
  if (operation.pending) return operation.promise;
  const wasUncertain = operation.uncertain === true;
  operation.pending = true; operation.error = null;
  saveOperations.set(operation.key,operation); notifySave('change',operation);
  operation.promise = (async () => {
    try {
      const result = await reminderRequest(operation.row ? `${BASE}/${operation.row.id}` : BASE, {
        method:operation.row ? 'PATCH' : 'POST',
        headers:{'Content-Type':'application/json','Idempotency-Key':operation.key},body:JSON.stringify(operation.payload),
      });
      checkSaved(result,operation.row);
      operation.result = result; operation.superseded = false;
      saveOperations.delete(operation.key); notifySave('saved',operation);
      toast(operation.awaitingState ? '原操作已保存；当前列表已不包含这条提醒，正在核对最新状态'
        : operation.superseded ? '提醒已保存；当前提醒已有后续修改，已保留最新状态' : '提醒已保存');
      return {result};
    } catch (error) {
      operation.error = error;
      // A rejected verification describes this attempt, not the original write.
      operation.uncertain = wasUncertain || uncertainResult(error);
      operation.verificationFailed = wasUncertain;
      if (!operation.detached && !operation.uncertain) saveOperations.delete(operation.key);
      notifySave('change',operation);
      if (operation.detached) toast(saveFailure(operation),'err');
      return {error};
    } finally {
      operation.pending = false; notifySave('change',operation);
    }
  })();
  return operation.promise;
}

function rememberReminder(id, version, terminal) {
  if (!id || !Number.isInteger(version) || version < 1) return;
  const previous = knownReminders.get(id);
  if (!previous || version > previous.version) knownReminders.set(id,{version,terminal});
  else if (version === previous.version && terminal) previous.terminal = true;
}

function rememberOverview(result) {
  const currentIds = new Set(result.plans.map(row => row.id));
  const stateIds = new Set((result.reminder_states || []).map(row => row.id));
  result.reminder_states?.forEach(row => rememberReminder(row.id,row.version,archived(row)));
  result.plans.forEach(row => rememberReminder(row.id,row.version,archived(row)));
  result.history.forEach(row => rememberReminder(row.reminder_id,row.version,
    ['cancelled','completed'].includes(row.status) || row.archived_plan === true
      || !currentIds.has(row.reminder_id) && row.repeat === 'once'
        && ['confirmed','unknown','failed','missed'].includes(row.status)));
  knownReminders.forEach((known,id) => {
    known.absent = !currentIds.has(id);
    known.inStateIndex = stateIds.has(id);
  });
}

export function createActiveReminders({ getDetail = () => null, beginDetail = () => null,
  isDetailCurrent = () => false, clearDetail = () => {} } = {}) {
  let root = null, shown = false, epoch = 0, read = 0, timer = null, data = null, editor = null, busy = false, reading = false;
  let readError = '', operationError = '';
  let pendingControl = null;
  let mode = 'today', selected = null, owner = null, detailHost = null, detailSignature = '', expiryTimer = null;
  let clockBasis = null;
  const nowMs = () => clockBasis ? clockBasis.server + Math.max(0,
    performance.now()-clockBasis.monotonic,Date.now()-clockBasis.local) : Date.now();
  const alive = token => root?.isConnected && token === epoch;
  const matches = (kind,key) => selected?.kind === kind && selected.key === key;
  const cardAttrs = (kind,key) => `data-reminder-select="${kind}" data-key="${esc(key)}" role="button" tabindex="0" aria-pressed="${matches(kind,key)}"`;
  const actionButton = (action,title,row) => button(action,pendingControl?.id === row.id && pendingControl.action === action
    ? `${{pause:'暂停',resume:'恢复',cancel:'取消'}[action]}中…` : title,row.id,!!pendingControl);

  const rowKey = row => row.kind === 'plan' ? row.item.id : eventKey(row.item);
  const rowTime = row => Date.parse(row.kind === 'plan'
    ? row.item.next_valid_at ? new Date(row.item.next_valid_at*1000).toISOString() : row.item.at : row.item.at);

  function todayBounds() {
    const day = new Date(nowMs()+8*3600000).toISOString().slice(0,10);
    const start = Date.parse(`${day}T00:00:00+08:00`);
    return [start,start+86400000];
  }

  function allRows() {
    return [...data.plans.filter(item => !archived(item)).map(item => ({kind:'plan',item})),
      ...(data.all_events || data.events).filter(item => item.source !== 'independent')
        .map(item => ({kind:'event',item}))].sort((a,b) => rowTime(a)-rowTime(b));
  }

  function applySaved(saved) {
    const current = data?.plans.find(row => row.id === saved.id);
    const known = knownReminders.get(saved.id);
    // A late acknowledgement cannot replace a later version or a same-version
    // delivery settlement already observed in the authoritative overview.
    if (current && current.version >= saved.version
        || known && (known.version > saved.version || known.version === saved.version && known.terminal)) {
      if (shown) render();
      return (known?.version || current?.version) > saved.version || !!known?.terminal;
    }
    // A complete current-plan read has removed this identity, but a legacy or
    // expired summary cannot tell us its current version. A receipt acknowledges
    // the original write; it does not establish that this is still a current plan.
    if (known?.absent && !known.inStateIndex) {
      if (shown) render();
      return 'absent';
    }
    rememberReminder(saved.id,saved.version,archived(saved));
    // A read started before the write must not undo an acknowledged receipt.
    read++; reading = false;
    if (!data) return;
    const now = Number.isFinite(saved.updated) ? saved.updated : nowMs()/1000, anchor = Date.parse(saved.at)/1000;
    let due = Number.isFinite(saved.next_at) ? saved.next_at : anchor;
    if (due < now) {
      const step = saved.repeat === 'daily' ? 86400 : 7*86400;
      due = saved.repeat === 'once' ? null : anchor+Math.ceil((now-anchor)/step)*step;
    }
    const plan = {...saved,next_valid_at:due};
    const exists = data.plans.some(row=>row.id===saved.id);
    data.plans = exists ? data.plans.map(row=>row.id===saved.id ? plan : row) : [plan,...data.plans];
    const event = saved.state === 'active' && due != null ? {
      key:`reminder:${saved.id}:${saved.version}:${Number.isInteger(due) ? due.toFixed(1) : due}`,reminder_id:saved.id,version:saved.version,
      content:saved.content,repeat:saved.repeat,task_id:saved.task_id,source:'independent',
      at:new Date(due*1000).toISOString(),due,all_day:saved.all_day,
    } : null;
    for (const key of ['events','all_events']) {
      if (!data[key]) continue;
      data[key] = data[key].filter(item=>item.reminder_id!==saved.id);
      if (event && (key === 'all_events' || due < now+(data.days || 7)*86400)) data[key].push(event);
      data[key].sort((left,right)=>Date.parse(left.at)-Date.parse(right.at));
    }
    if (shown) render();
    return false;
  }

  function mergeOverview(result) {
    rememberOverview(result);
    const excluded = new Set(), retained = new Set();
    result.plans = result.plans.flatMap(row => {
      const known = knownReminders.get(row.id);
      if (known && (known.version > row.version || known.version === row.version && known.terminal && !archived(row))) {
        const current = data?.plans.find(item => item.id === row.id && item.version === known.version);
        if (!known.terminal && current) { retained.add(row.id); return [current]; }
        excluded.add(row.id); return [];
      }
      return [row];
    });
    for (const key of ['events','all_events']) {
      if (!result[key]) continue;
      result[key] = result[key].filter(event => {
        const known = knownReminders.get(event.reminder_id);
        return !excluded.has(event.reminder_id) && !retained.has(event.reminder_id)
          && !(known?.terminal && (!Number.isInteger(event.version) || event.version <= known.version));
      });
      result[key].push(...(data?.[key] || []).filter(event => retained.has(event.reminder_id)));
      result[key].sort((left,right) => Date.parse(left.at)-Date.parse(right.at));
    }
    return result;
  }

  function saveChanged(kind, operation) {
    if (!root?.isConnected) return;
    if (kind === 'saved') {
      const superseded = applySaved(operation.result.reminder);
      operation.awaitingState = superseded === 'absent';
      operation.superseded = operation.superseded || superseded === true;
      void refresh();
    } else if (shown) {
      if (data) render();
      else if (operation.detached) void refresh();
    }
  }

  function saveFeedback() {
    return [...saveOperations.values()].filter(operation => operation.detached).map(operation => `
      <div data-reminder-operation-feedback role="${operation.error ? 'alert' : 'status'}">
        ${operation.error ? errorBlock(esc(saveFailure(operation))) : `<p class="muted">${esc(`“${operation.payload.content}”正在保存…`)}</p>`}
        ${operation.uncertain ? button('verify-save',operation.pending ? '核实中…' : '核实原请求',operation.key,operation.pending)
          : operation.error ? button('dismiss-save','关闭提示',operation.key) : ''}
      </div>`).join('');
  }

  const historyExpiry = item => item.expires_at ? Date.parse(item.expires_at) : Date.parse(item.at)+HISTORY_MS;
  function historyRows() {
    const events = new Map(data.history.map(item => [eventKey(item),item]));
    // Compatibility for an older response or a plan with no delivery receipt.
    for (const plan of data.plans.filter(archived)) {
      const at = plan.archived_at != null ? new Date(plan.archived_at*1000).toISOString()
        : plan.state === 'cancelled' && plan.updated ? new Date(plan.updated*1000).toISOString() : plan.at;
      if (plan.state === 'completed' && [...events.values()].some(event => event.reminder_id === plan.id
          && Date.parse(event.at) === Date.parse(at) && event.status !== 'cancelled')) continue;
      const item = {key:`archive:${plan.id}:${plan.version}`,reminder_id:plan.id,content:plan.content,
        at,scheduled_at:plan.at,repeat:plan.repeat,task_id:plan.task_id,source:'independent',
        status:plan.state,archived_plan:true};
      if (!events.has(item.key)) events.set(item.key,item);
    }
    const recorded = new Set([...events.values()].filter(item => !item.archived_plan && item.status !== 'cancelled')
      .map(item => `${item.reminder_id}:${Date.parse(item.at)}`));
    return [...events.values()].filter(item => nowMs()<historyExpiry(item)
      && !(item.archived_plan && item.status === 'completed' && recorded.has(`${item.reminder_id}:${Date.parse(item.at)}`)))
      .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  }

  function visibleRows(view = mode) {
    if (view === 'all') return allRows();
    if (view === 'history') return historyRows().map(item => ({kind:'history',item}));
    const [start,end] = todayBounds();
    const rows = new Map(data.events.map(item => [eventKey(item),{kind:'event',item}]));
    // Keep pending deliveries, but a final receipt removes the matching projection.
    historyRows().forEach(item => {
      if (['queued','in_flight'].includes(item.status)) rows.set(eventKey(item),{kind:'history',item});
      else rows.delete(eventKey(item));
    });
    return [...rows.values()].filter(row => rowTime(row)>=start && rowTime(row)<end)
      .sort((a,b) => rowTime(a)-rowTime(b));
  }

  function renderCard({kind,item}) {
    const key = kind === 'plan' ? item.id : eventKey(item);
    const tags = kind === 'plan'
      ? `<span class="tag tag-muted">${repeats[item.repeat]}</span><span class="tag tag-muted">${states[item.state]}</span>`
      : `${item.source === 'planning' ? `<span class="tag tag-muted">${sourceLabel(item)}</span>` : ''}${kind === 'history' ? `<span class="tag tag-muted">${esc(outcomes[item.status] || item.status)}</span>` : ''}`;
    const schedule = kind === 'plan'
      ? `${repeats[item.repeat]} · ${fmt(item.next_valid_at ? new Date(item.next_valid_at*1000).toISOString() : item.at)} · 北京时间 · ${item.source === 'web' ? '网页设置' : 'QQ设置'}`
      : `${fmt(item.at)} · 北京时间 · ${kind === 'history' ? outcomes[item.status] || esc(item.status) : item.all_day ? '已确认时间 · 全天可发' : item.blocked_by_window ? '时段外，不会发送' : '遵守发送时段'}`;
    return `<div class="plan-item reminder-item ${matches(kind,key) ? 'selected' : ''}" ${cardAttrs(kind,key)}><div class="reminder-item-main">
      <div class="reminder-item-title"><strong>${esc(item.content)}</strong>${tags}</div>
      <p class="muted text-sm">${schedule}${item.task_id ? ` · 关联待办 #${esc(item.task_id)}` : ''}</p>
      ${kind === 'plan' && ['active','paused'].includes(item.state) ? `<div class="reminder-actions">${actionButton('edit','编辑',item)}${actionButton(item.state === 'paused' ? 'resume' : 'pause',item.state === 'paused' ? '恢复' : '暂停',item)}${actionButton('cancel','取消提醒',item)}</div>` : ''}
    </div></div>`;
  }

  function render() {
    if (!root || !data) return;
    const expirations = historyRows().map(historyExpiry);
    const rows = visibleRows();
    const todayRows = mode === 'today' ? rows : visibleRows('today');
    const remaining = todayRows.filter(row => !row.item.blocked_by_window);
    const now = nowMs();
    const next = remaining.find(row => row.kind === 'event' && rowTime(row) >= now);
    const nextTime = next ? toShanghaiInput(next.item.at).slice(11, 16) : '';
    const summary = data.warning || data.planning_truncated
      ? `已查到 ${remaining.length} 条待发` : `今日还有 ${remaining.length} 条`;
    root.innerHTML = `
      ${readError ? `<div role="alert">${errorBlock(esc(readError))}${button('refresh',reading ? '读取中…' : '重试','',reading)}</div>` : ''}
      ${operationError ? `<div role="alert" data-reminder-operation-feedback>${errorBlock(esc(operationError))}</div>` : ''}
      ${saveFeedback()}
      ${data.warning ? `<div class="banner banner-danger">${esc(data.warning)}</div>` : ''}
      ${data.planning_truncated ? '<div class="banner">待办提醒读取未完整，当前为部分结果。</div>' : ''}
      <div class="subtabs">
        <button class="subtab ${mode === 'today' ? 'active' : ''}" data-reminder-act="today">今日提醒
          <span class="plan-count reminder-today-count" title="${summary}">${remaining.length}</span>
        </button>
        <button class="subtab ${mode === 'all' ? 'active' : ''}" data-reminder-act="all">全部提醒</button>
        <button class="subtab ${mode === 'history' ? 'active' : ''}" data-reminder-act="history">历史记录</button>
      </div>
      ${mode === 'today' ? `<p class="reminder-next-time muted text-sm">
        ${nextTime ? `下条 ${nextTime} · 北京时间` : '北京时间 00:00–24:00'}
      </p>` : ''}
      <div class="plan-list">${rows.length ? rows.map(renderCard).join('') : empty(mode === 'today' ? '今日暂无提醒' : mode === 'history' ? '暂无发送记录' : '暂无提醒')}</div>`;
    renderDetail();
    clearTimeout(expiryTimer);
    const nextExpiry = Math.min(todayBounds()[1],...expirations);
    expiryTimer = Number.isFinite(nextExpiry) && shown
      ? setTimeout(() => { if (root?.isConnected && shown) render(); },Math.max(1,nextExpiry-nowMs())) : null;
  }

  function syncReadFeedback() {
    root?.querySelectorAll('[data-reminder-act="refresh"]').forEach(button=>{
      button.disabled = reading; button.textContent = reading ? '读取中…' : '重试';
    });
  }

  function clearSelection() {
    selected = null; owner = null; detailSignature = '';
    root?.querySelectorAll('[data-reminder-select]').forEach(card => {
      card.classList.remove('selected'); card.setAttribute('aria-pressed','false');
    });
  }

  function selectDetail(kind, key) {
    const nextOwner = beginDetail(`${kind}:${key}`);
    selected = {kind,key}; owner = nextOwner; detailSignature = '';
    root.querySelectorAll('[data-reminder-select]').forEach(card => {
      const active = matches(card.dataset.reminderSelect,card.dataset.key);
      card.classList.toggle('selected',active); card.setAttribute('aria-pressed',String(active));
    });
    renderDetail(true);
  }

  function renderDetail(force = false) {
    if (!shown || !data || !selected || !isDetailCurrent(owner)) return;
    const item = visibleRows().find(row => row.kind === selected.kind && rowKey(row) === selected.key)?.item;
    if (!item) {
      clearDetail(); return;
    }
    const panel = getDetail();
    if (!panel) return;
    if (!force && (panel.el.closest('.page-with-detail')?.classList.contains('detail-collapsed')
        || window.matchMedia('(max-width: 1100px)').matches && !panel.isOpenMobile())) return;
    const historical = selected.kind === 'history';
    // A receipt is a versioned snapshot; never enrich it with today's mutable plan.
    const plan = historical ? null : selected.kind === 'plan' ? item : data.plans.find(row => row.id === item.reminder_id);
    const related = historical ? [item] : plan ? historyRows().filter(event => event.reminder_id === plan.id) : [];
    const signature = JSON.stringify([selected,item,plan,related,data.enabled,data.connected,data.active_window,pendingControl]);
    if (!force && signature === detailSignature) return;
    detailSignature = signature;
    const allDay = selected.kind === 'plan' ? plan.all_day : item.all_day;
    const repeat = plan?.repeat || item.repeat;
    const taskId = historical ? item.task_id : item.task_id ?? plan?.task_id;
    const association = taskId != null ? `#${taskId}` : historical && taskId === undefined ? '未记录' : '无关联待办';
    const reminderId = plan?.id || item.reminder_id;
    const time = selected.kind === 'plan' ? plan.next_at || plan.at : item.at;
    const status = selected.kind === 'history' ? outcomes[item.status] || item.status
      : selected.kind === 'plan' ? states[plan.state] : item.blocked_by_window ? '时段外，不会发送' : '等待提醒';
    const origin = selected.kind === 'plan' ? '独立提醒' : sourceLabel(item);
    const editable = selected.kind !== 'history' && plan && ['active','paused'].includes(plan.state);
    const delivery = !data.enabled ? '主动提醒已关闭' : !data.connected ? 'QQ尚未连接'
      : allDay ? '已确认时间 · 全天可发' : `遵守 ${data.active_window} 时段`;
    const frequency = repeat === 'weekly' ? `每周${new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',weekday:'long'}).format(new Date(plan?.at || item.at)).replace('星期','')}`
      : repeats[repeat] || (historical ? '未记录' : '随待办安排');
    panel.render({
      title:`<span class="copyable-text">${esc(item.content)}</span>`,
      badges:`${item.source === 'planning' && selected.kind !== 'plan' ? `<span class="tag tag-gold">${esc(origin)}</span>` : ''}<span class="tag tag-muted">${esc(status)}</span>`,
      html:`<div data-reminder-detail="${selected.kind}">
        <section class="plan-detail-section" aria-label="提醒安排">${heading('提醒安排','clock')}
          <div class="plan-detail-times">
            <div class="plan-detail-time"><span>${historical ? item.status === 'cancelled' ? '取消时间' : '计划发送时间' : '提醒时间'} · 北京时间</span><strong>${fullTime(time)}</strong></div>
            <div class="plan-detail-time"><span>重复规则</span><strong>${esc(frequency)}</strong></div>
          </div>
          ${field(historical ? '当次状态' : '当前状态',status)}${field('投递状态',historical ? outcomes[item.status] || item.status : delivery)}
          ${plan && repeat !== 'once' ? field('首次安排',fullTime(plan.at)) : ''}
          ${item.archived_plan && item.scheduled_at && item.scheduled_at !== item.at ? field('原提醒时间',fullTime(item.scheduled_at)) : ''}
        </section>
        <section class="plan-detail-section" aria-label="提醒信息">${heading('提醒信息','journal')}
          ${field('提醒来源',plan ? plan.source === 'web' ? '网页设置' : 'QQ设置' : origin)}
          ${field('关联待办',association)}
          ${reminderId ? field('提醒编号',reminderId) : ''}
          ${plan?.created ? field('创建时间',fullTime(plan.created)) : ''}
        </section>
        ${related.length ? `<section class="plan-detail-section" aria-label="发送记录">${heading('发送记录','clock')}${related.slice(0,5).map(event => field(fullTime(event.at),outcomes[event.status] || event.status)).join('')}</section>` : ''}
      </div>`,
      actions:editable ? `<div class="plan-detail-actions">${actionButton('edit','编辑',plan)}${actionButton(plan.state === 'paused' ? 'resume' : 'pause',plan.state === 'paused' ? '恢复' : '暂停',plan)}${actionButton('cancel','取消提醒',plan)}</div>` : '',
    });
  }

  async function refresh(silent = false) {
    if (!root || !shown || reading) return;
    const token = epoch, request = ++read;
    reading = true;
    syncReadFeedback();
    const started = {monotonic:performance.now(),local:Date.now()};
    if (!data && !silent) root.innerHTML = loading();
    try {
      const result = await reminderRequest(BASE);
      if (!alive(token) || request !== read || !shown) return;
      checkOverview(result);
      const monotonic = performance.now(), local = Date.now();
      const elapsed = Math.max(0,monotonic-started.monotonic,local-started.local);
      clockBasis = result.server_now ? {server:Math.max(Date.parse(result.server_now)+elapsed,
        clockBasis ? nowMs() : -Infinity),monotonic,local} : null;
      readError = ''; data = mergeOverview(result); render();
    } catch (error) {
      if (alive(token) && request === read && shown) {
        if (selected) clearDetail();
        readError = `提醒读取失败：${failureReason(error)}`;
        if (data) render();
        else root.innerHTML = `<div role="alert">${errorBlock(esc(readError))}${button('refresh', '重试')}</div>${saveFeedback()}`;
      }
    } finally { if (request === read) { reading = false; syncReadFeedback(); } }
  }

  function openEditor(row = null) {
    if (editor || !root) return;
    const token = epoch, key = crypto.randomUUID();
    let submitted = null, saving = false, uncertain = false, operation = null;
    const view = modal({ title: row ? '编辑主动提醒' : '新建主动提醒', body: `
      <div class="field"><label for="active-reminder-content">提醒内容</label><textarea id="active-reminder-content" rows="3" maxlength="1000">${esc(row?.content || '')}</textarea></div>
      <div class="field"><label>提醒时间（北京时间）</label><span class="retro-time" data-reminder-time></span><p class="field-hint" data-help-note="重复提醒时间">重复提醒从此日期开始，每天或每周同一时间发送。</p></div>
      <div class="field"><label>重复</label><span class="retro-select" data-reminder-repeat></span></div>
      <div class="field"><label>关联待办（可选）</label><span class="retro-select" data-reminder-task></span><p class="field-hint" data-help-note="提醒关联待办">仅关联资料，不改变待办的安排或状态。</p></div>
      <p data-reminder-task-feedback role="status" hidden></p>
      <p class="muted text-sm">保存即确认上述时间或重复规则，可在凌晨等任何时段发送。</p>
      <p id="active-reminder-feedback" data-reminder-feedback role="status"></p>`,
      footer: '<button class="btn btn-secondary" data-reminder-close>关闭</button><button class="btn btn-primary" data-reminder-save>保存</button>',
      onDismiss: () => {
        if (editor === view) editor = null;
        if (operation && saveOperations.has(key)) {
          operation.detached = true; notifySave('change',operation);
        }
      } });
    editor = view;
    const close = () => { view.close(); if (editor === view) editor = null; };
    view.root.querySelector('[data-reminder-close]').onclick = close;
    const scheduledAt = row?.next_valid_at ? new Date(row.next_valid_at * 1000).toISOString()
      : row?.at && Date.parse(row.at) > Date.now() ? row.at : null;
    const initialAt = scheduledAt || new Date(Date.now() + 3600000).toISOString();
    const time = createRetroTimeField(view.root.querySelector('[data-reminder-time]'), {
      id: 'active-reminder-time', value: toShanghaiInput(initialAt), label: '提醒时间（北京时间）' });
    const repeat = createRetroSelectField(view.root.querySelector('[data-reminder-repeat]'), {
      id: 'active-reminder-repeat', value: row?.repeat || 'once', options: Object.entries(repeats).map(([value,label]) => ({value,label})) });
    const task = createRetroSelectField(view.root.querySelector('[data-reminder-task]'), {
      id: 'active-reminder-task', value: row?.task_id ? String(row.task_id) : '',
      options: [{value:'',label:'无关联待办'}, ...(row?.task_id ? [{value:String(row.task_id),label:`待办 #${row.task_id}`}] : [])] });
    void reminderRequest('/admin/api/planning/tasks?include_inactive=false').then(tasks => {
      if (!alive(token) || editor !== view || saving || uncertain) return;
      if (!Array.isArray(tasks)) throw new Error('关联待办列表响应不完整');
      createRetroSelectField(view.root.querySelector('[data-reminder-task]'), {
        id:'active-reminder-task-options', value: task.value,
        options:[{value:'',label:'无关联待办'}, ...tasks.map(t => ({value:String(t.id),label:`#${t.id} ${t.content}`}))] });
    }).catch(error => {
      if (alive(token) && editor === view) {
        const warning = view.root.querySelector('[data-reminder-task-feedback]');
        warning.hidden = false; warning.className = 'banner';
        warning.textContent = `关联待办暂时无法读取：${failureReason(error)}。可保留当前选择或选择无关联待办继续填写。`;
      }
    });
    const save = view.root.querySelector('[data-reminder-save]');
    const disableFields = disabled => view.root.querySelectorAll('textarea, .retro-time-field, .retro-select-field')
      .forEach(el=>{el.disabled=disabled;});
    const fieldSelectors = {
      content: '#active-reminder-content',
      at: '[data-reminder-time] input, [data-reminder-time] button',
      repeat: '[data-reminder-repeat] input, [data-reminder-repeat] button',
      task_id: '[data-reminder-task] input, [data-reminder-task] button',
    };
    const fieldControls = field => [...view.root.querySelectorAll(fieldSelectors[field] || ':not(*)')];
    const clearInvalid = () => view.root.querySelectorAll('[aria-invalid="true"]').forEach(el => {
      el.removeAttribute('aria-invalid'); el.removeAttribute('aria-errormessage');
    });
    const invalid = (message, field) => Object.assign(new Error(message), {status:400,details:{field}});
    save.onclick = async () => {
      if (saving || !alive(token) || editor !== view) return;
      saving = true; save.disabled = true; save.textContent = '保存中…'; disableFields(true);
      let writeStarted = false, correction = null;
      clearInvalid();
      const feedback = view.root.querySelector('[data-reminder-feedback]');
      feedback.className = 'muted'; feedback.setAttribute('role','status'); feedback.textContent = '正在保存…';
      try {
        if (!submitted) {
          const content = view.root.querySelector('#active-reminder-content').value.trim();
          if (!content || content.length > 1000) throw invalid('提醒内容须为1到1000字', 'content');
          if (!time.value) throw invalid('请选择提醒日期和时间', 'at');
          let at;
          try { at = fromShanghaiInput(time.value); }
          catch (error) { throw invalid('提醒时间格式无效，请重新选择日期和时间', 'at'); }
          if (toShanghaiInput(at) !== time.value) throw invalid('提醒时间格式无效，请重新选择日期和时间', 'at');
          if (!Object.hasOwn(repeats,repeat.value)) throw invalid('请选择单次、每天或每周的重复规则', 'repeat');
          const selectedTask = view.root.querySelector('[data-reminder-task] input, [data-reminder-task] select')?.value || '';
          const unchangedSchedule = row && scheduledAt && time.value === toShanghaiInput(initialAt) && repeat.value === row.repeat;
          if (!unchangedSchedule && Date.parse(at) <= nowMs()) throw invalid('提醒时间已过去，请选择未来时间', 'at');
          submitted = {content, at:unchangedSchedule ? row.at : at, repeat:repeat.value,
            task_id:selectedTask ? Number(selectedTask) : null, ...(row ? {id:row.id,version:row.version} : {})};
        }
        writeStarted = true;
        operation ||= {key,row,payload:submitted,detached:false};
        const outcome = await executeSave(operation);
        if (outcome.error) throw outcome.error;
        if (alive(token) && editor === view) close();
      } catch (error) {
        if (!alive(token) || editor !== view) return;
        const wasUncertain = uncertain;
        uncertain = writeStarted && (wasUncertain || operation?.uncertain || uncertainResult(error));
        feedback.className = 'banner banner-danger'; feedback.setAttribute('role','alert');
        if (uncertain) {
          feedback.textContent = `保存结果未确认：${wasUncertain ? '原请求未能核实，本次核实未完成；' : ''}${failureReason(error)}。再次点击仅核实并重试原请求；如需修改内容，请先关闭并重新读取列表核实。`;
          save.textContent = '核实原请求';
          disableFields(true);
        } else if (wasUncertain || [401,403,404,409].includes(error.status)) {
          feedback.textContent = `${wasUncertain ? '原请求未能核实' : '保存失败'}：${failureReason(error)}。请关闭并重新读取列表后再操作。`;
          save.hidden = true;
        } else {
          feedback.textContent = `保存失败：${failureReason(error)}${error.details?.field ? '' : '。请修改后再保存。'}`;
          const controls = fieldControls(error.details?.field);
          controls.forEach(el => { el?.setAttribute('aria-invalid','true'); el?.setAttribute('aria-errormessage','active-reminder-feedback'); });
          correction = controls.find(el => el && el.type !== 'hidden');
          submitted = null;
          operation = null;
        }
      } finally {
        saving = false;
        if (alive(token) && editor === view) {
          save.disabled = false;
          if (!uncertain && !save.hidden) { save.textContent = '保存'; disableFields(false); }
          correction?.focus();
        }
      }
    };
  }

  async function control(action, row) {
    if (busy) return;
    const token = epoch;
    busy = true;
    try {
      if (action === 'cancel' && !await confirm(`取消“${row.content}”的提醒？`, {title:'取消提醒'})) return;
      if (!alive(token)) return;
      operationError = '';
      pendingControl = {id:row.id,action}; render();
      const result = await reminderRequest(`${BASE}/${row.id}`, {method:'PATCH',headers:{'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
        body:JSON.stringify({version:row.version,action})});
      if (alive(token)) {
        checkSaved(result,row,action); pendingControl = null;
        const superseded = applySaved(result.reminder);
        toast(superseded === 'absent' ? '原操作已成功；当前列表已不包含这条提醒，正在核对最新状态'
          : superseded ? '原操作已成功；当前提醒已有后续修改，已保留最新状态' : '提醒已更新'); void refresh();
      }
    } catch (error) {
      if (alive(token)) {
        const label = {pause:'暂停',resume:'恢复',cancel:'取消'}[action];
        operationError = `${label}${uncertainResult(error) ? '结果未确认' : '失败'}：${failureReason(error)}。请核对重新读取的列表后再操作。`;
        pendingControl = null; toast(operationError,'err'); render(); void refresh();
      }
    } finally { busy = false; pendingControl = null; }
  }

  function click(event) {
    const target = event.target.closest('[data-reminder-act]');
    if (!target) {
      const card = event.target.closest('[data-reminder-select]');
      if (card && shown) selectDetail(card.dataset.reminderSelect,card.dataset.key);
      return;
    }
    if (!shown || detailHost?.contains(target) && !isDetailCurrent(owner)) return;
    const action = target.dataset.reminderAct;
    if (action === 'verify-save' || action === 'dismiss-save') {
      const operation = saveOperations.get(target.dataset.id);
      if (!operation || operation.pending) return;
      if (action === 'verify-save' && operation.uncertain) void executeSave(operation);
      else if (action === 'dismiss-save' && !operation.uncertain) { saveOperations.delete(operation.key); render(); }
      return;
    }
    if (action === 'refresh') { void refresh(); return; }
    if (['today','all','history'].includes(action)) { if (selected) clearDetail(); mode = action; render(); return; }
    const row = data?.plans.find(r => r.id === target.dataset.id);
    if (!row) return;
    if (action === 'edit') openEditor(row);
    else void control(action, row);
  }
  function keydown(event) {
    if (['Enter',' '].includes(event.key) && event.target.matches('[data-reminder-select]')) {
      event.preventDefault(); selectDetail(event.target.dataset.reminderSelect,event.target.dataset.key);
    }
  }
  function restoreVisible() { if (shown && data && !document.hidden) render(); }
  return {
    mount(host) { root = host; epoch++; saveObservers.add(saveChanged); root.addEventListener('click',click); root.addEventListener('keydown',keydown);
      document.addEventListener('visibilitychange',restoreVisible); window.addEventListener('focus',restoreVisible);
      detailHost = getDetail()?.el; detailHost?.addEventListener('click',click); },
    show() { shown = true; if (data) render(); void refresh(); clearInterval(timer); timer = setInterval(() => { if (!document.hidden) void refresh(true); },15000); },
    hide() { shown = false; read++; reading = false; clearInterval(timer); clearTimeout(expiryTimer); expiryTimer = null; timer = null; },
    openEditor,
    clearSelection,
    dispose() { epoch++; shown = false; clearInterval(timer); saveObservers.delete(saveChanged); editor?.close(); editor = null;
      clearTimeout(expiryTimer); document.removeEventListener('visibilitychange',restoreVisible); window.removeEventListener('focus',restoreVisible);
      detailHost?.removeEventListener('click',click); detailHost = null;
      root?.removeEventListener('click',click); root?.removeEventListener('keydown',keydown); clearSelection(); root = null; },
  };
}
