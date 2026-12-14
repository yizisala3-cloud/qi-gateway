// pages/_memory_browser.js - shared library/requests browser with detail panel
import { gw, query, queryPage, update, count, esc } from '../api.js?v=20261029-qq-planning-r2';
import { setInlineStat } from '../lib/inline_stats.js?v=20261029-qq-planning-r2';
import {
  loading, empty, errorBlock, banner, tag, impTag, pagerHtml,
  toast, modal, confirm, delegate, icon, fmtDate, createDetailPanel,
} from '../ui.js?v=20261029-qq-planning-r2';
import { openMemoryForm } from './_memory_form.js?v=20261029-qq-planning-r2';
import { absorbImpactViews, absorbImpactSummary } from '../lib/absorb_display.js?v=20261029-qq-planning-r2';
import { createRecallHistoryView } from './_memory_recall.js?v=20261029-qq-planning-r2';
import { toDatetimeLocal, sameInstant } from './_memory_patch.js?v=20261029-qq-planning-r2';
import { createMemoryMotion } from '../lib/memory_motion.js?v=20261029-paper-r1';

export const ASSET_VERSION = '20261029-qq-planning-r2';

const PAGE_SIZE = 20;
const REQ_FETCH_LIMIT = 100;

export const CONTINUITY_TYPE_LABELS = {
  moment: '近期片段', thread: '未完线索', episode: '共同经历', inside_joke: '内部梗',
  profile: '用户资料', interaction_rule: '互动规则',
};
const MEMORY_FIELDS = 'id,title,content,content_hash,tags,heat,importance,source,verified,is_active,last_recalled_at,recall_count,created_at,memory_key,supersedes_memory_id,superseded_by_memory_id,superseded_at,continuity_id,continuity_type,continuity_schema_version,continuity_data,source_type,thread_state,evidence_start_time,evidence_end_time,evidence_message_ids,source_time,memory_time,time_precision,evidence_time_precision,recall_scene,recall_tags';
const MEMORY_CARD_FIELDS = 'id,title,content,tags,heat,importance,verified,is_active,created_at,memory_key,continuity_type,superseded_by_memory_id';
const REQUEST_FIELDS = 'id,assistant_id,conversation_id,source_message_id,content,title,tags,importance,reason,status,source,memory_id,memory_key,update_mode,related_memory_id,related_request_id,continuity_id,continuity_type,continuity_schema_version,continuity_data,thread_state,confidence,evidence_message_ids,source_time,memory_time,time_precision,digest_run_id,dedupe_state,dedupe_reason,evidence_time_precision,recall_scene,recall_tags,producer_path,absorbed_fast_path_memory_ids,absorbed_fast_path_memory_snapshots,created_at,reviewed_at,reviewed_by,review_note';

export function continuityTypeLabel(value) {
  return CONTINUITY_TYPE_LABELS[value] || value || '未分类历史数据';
}

const SOURCE_LABELS = {
  manual: '用户手工写入',
  ai_tool_request: 'AI 工具申请',
  daily_digest: '自动总结',
  // 历史 DB 值：旧客户端兼容插件已退役，申请仍在，显示映射保留。
  orangechat_plugin: '旧客户端插件',
  mcp_memory: 'MCP 记忆写入',
};
export function sourceLabel(value) {
  return SOURCE_LABELS[value] || value || '-';
}

export function reqStatusMeta(status) {
  return {
    pending: { label: '待审核', tone: 'amber' },
    approved: { label: '已通过', tone: 'green' },
    merged: { label: '已合并', tone: 'gold' },
    rejected: { label: '已拒绝', tone: 'red' },
    conflict: { label: '冲突待处理', tone: 'red' },
    duplicate: { label: '重复', tone: 'muted' },
  }[status] || { label: status || '待审核', tone: 'amber' };
}

function verifiedMeta(memory) {
  if (!memory.is_active) return { label: '已归档', tone: 'muted' };
  return {
    verified: { label: '已确认', tone: 'green' },
    rejected: { label: '已驳回', tone: 'red' },
    pending: { label: '待确认', tone: 'amber' },
  }[memory.verified] || { label: memory.verified || '未知', tone: 'muted' };
}

function typeTag(value) {
  return tag(esc(continuityTypeLabel(value)), 'gold');
}

function memoryHeatTag(heat) {
  return tag(`热度 ${(parseFloat(heat) || 0).toFixed(1)}`, 'muted');
}

function memoryImportanceTag(importance) {
  return tag(`重要性 ${Number(importance) || 0}`, 'muted');
}

// Use the same Shanghai wall clock as the edit form, respecting stored precision.
function memoryTimeLabel(value, precision = 'minute', relative = false) {
  const local = toDatetimeLocal(value);
  if (!local) return '时间未知';
  const [date, time] = local.split('T');
  const day = date.replaceAll('-', '/');
  if (precision === 'day') return day;
  if (precision === 'approximate') return `约 ${day}`;
  if (precision === 'unknown') return `${day} · 精度未知`;
  if (precision === 'hour') return `${day} ${time.slice(0, 2)}时`;
  const today = relative && toDatetimeLocal(new Date().toISOString()).slice(0, 10);
  return `${date === today ? '今天' : day} ${time}`;
}

const memoryDetailHeading = (label, name) => `<h4 class="memory-section-title">${icon(name)}<span>${esc(label)}</span><span class="memory-section-rule" aria-hidden="true"></span></h4>`;

function fmtValue(value) {
  if (value === null || value === undefined || value === '') return '-';
  if (Array.isArray(value)) return value.length ? value.map(item => esc(item)).join('、') : '-';
  if (typeof value === 'object') return `<span class="mono text-sm">${esc(JSON.stringify(value, null, 1))}</span>`;
  return esc(value);
}

function evidenceRange(memory) {
  const start = memory.evidence_start_time || memory.source_time || memory.evidence_end_time;
  const end = memory.evidence_end_time || memory.source_time || start;
  if (!start && !end) return '-';
  const precision = memory.evidence_time_precision || 'minute';
  const range = sameInstant(start, end) ? memoryTimeLabel(start, precision)
    : `${memoryTimeLabel(start, precision)} ～ ${memoryTimeLabel(end, precision)}`;
  return esc(range);
}

function memoryKvRows(m) {
  const recallTags = m.recall_tags || [];
  const hasEvidenceTime = m.evidence_start_time || m.evidence_end_time || m.source_time;
  const threadStates = { open: '进行中', paused: '已暂停', resolved: '已解决', dissolved: '已自然结束', abandoned: '已放弃', unknown: '未知' };
  return `
    <section class="memory-detail-section" aria-label="记忆内容">
      ${memoryDetailHeading('记忆内容', 'scroll')}
      <div class="memory-content copyable-text">${esc(m.content || '-')}</div>
      ${(m.tags || []).length ? `<div class="tag-row memory-content-tags" aria-label="普通标签">${m.tags.map(t => tag(esc(t), 'muted')).join('')}</div>` : ''}
    </section>
    <section class="memory-detail-section" aria-label="时间与召回">
      ${memoryDetailHeading('时间与召回', 'clock')}
      <div class="memory-time-grid">
        <div class="memory-time-card"><span>${icon('clock')}记忆时间</span><strong>${esc(memoryTimeLabel(m.memory_time, m.time_precision || 'unknown'))}</strong></div>
        <div class="memory-time-card"><span>${icon('clock')}最近召回</span><strong>${m.last_recalled_at ? esc(memoryTimeLabel(m.last_recalled_at, 'minute', true)) : '尚未召回'}</strong><small>累计 ${esc(m.recall_count ?? 0)} 次</small></div>
      </div>
      ${m.thread_state ? `<div class="kv"><span class="k">线索状态</span><span class="v">${esc(threadStates[m.thread_state] || m.thread_state)}</span></div>` : ''}
    </section>
    ${m.recall_scene ? `<section class="memory-detail-section" aria-label="召回场景">${memoryDetailHeading('召回场景', 'activity')}<div class="memory-content copyable-text">${esc(m.recall_scene)}</div></section>` : ''}
    ${hasEvidenceTime || recallTags.length ? `<details class="memory-more">
      <summary>${icon('layers')}<span>更多信息</span>${icon('chevron-down', 'memory-more-chevron')}</summary>
      <div class="memory-more-body">
        ${hasEvidenceTime ? `<div class="kv"><span class="k">证据时间</span><span class="v">${evidenceRange(m)}</span></div>` : ''}
        ${recallTags.length ? `<div class="kv"><span class="k">召回标签</span><span class="v">${recallTags.map(t => esc(t)).join('、')}</span></div>` : ''}
      </div>
    </details>` : ''}
  `;
}

function requestKvRows(r) {
  return `
    <div class="kv"><span class="k">申请内容</span></div>
    <div class="kv-block"><span class="v copyable-text">${esc(r.content || '-')}</span></div>
    ${r.reason ? `<div class="kv"><span class="k">申请理由</span></div><div class="kv-block"><span class="v">${esc(r.reason)}</span></div>` : ''}
    ${r.review_note ? `<div class="kv"><span class="k">审核备注</span></div><div class="kv-block"><span class="v">${esc(r.review_note)}</span></div>` : ''}
    <div class="kv"><span class="k">连续感类型</span><span class="v">${esc(continuityTypeLabel(r.continuity_type))}</span></div>
    <div class="kv"><span class="k">重要性 / 置信度</span><span class="v">${esc(r.importance ?? '-')} / ${r.confidence != null ? Number(r.confidence).toFixed(2) : '-'}</span></div>
    <div class="kv"><span class="k">写入方式</span><span class="v">${r.update_mode === 'replace' ? '替换同一可变事实' : '新增独立记忆'}</span></div>
    ${r.memory_key ? `<div class="kv"><span class="k">主题键</span><span class="v mono text-sm">${esc(r.memory_key)}</span></div>` : ''}
    ${(r.tags || []).length ? `<div class="kv"><span class="k">标签</span><span class="v">${r.tags.map(t => esc(t)).join('、')}</span></div>` : ''}
    ${r.thread_state ? `<div class="kv"><span class="k">线索状态</span><span class="v">${esc(r.thread_state)}</span></div>` : ''}
    ${r.dedupe_state ? `<div class="kv"><span class="k">查重状态</span><span class="v">${esc(r.dedupe_state)}${r.dedupe_reason ? ` · ${esc(r.dedupe_reason)}` : ''}</span></div>` : ''}
    ${r.related_memory_id ? `<div class="kv"><span class="k">关联记忆</span><span class="v">memory #${esc(r.related_memory_id)}</span></div>` : ''}
    ${r.related_request_id ? `<div class="kv"><span class="k">相似申请</span><span class="v">#${esc(r.related_request_id)}</span></div>` : ''}
    <div class="kv"><span class="k">原文证据</span><span class="v">${(r.evidence_message_ids || []).map(id => `#${esc(id)}`).join('、') || '-'}</span></div>
    <div class="kv"><span class="k">证据时间</span><span class="v">${evidenceRange(r)}</span></div>
    <div class="kv"><span class="k">记忆时间</span><span class="v">${esc(memoryTimeLabel(r.memory_time, r.time_precision || 'unknown'))}</span></div>
    ${r.recall_scene ? `<div class="kv"><span class="k">召回场景</span></div><div class="kv-block"><span class="v">${esc(r.recall_scene)}</span></div>` : ''}
    ${(r.recall_tags || []).length ? `<div class="kv"><span class="k">召回标签</span><span class="v">${r.recall_tags.map(t => esc(t)).join('、')}</span></div>` : ''}
    <div class="kv"><span class="k">来源消息</span><span class="v">#${esc(r.source_message_id ?? '-')} · 会话 ${esc(r.conversation_id || '-')}</span></div>
    ${r.producer_path === 'rumination' ? `<div class="kv"><span class="k">申请来源</span><span class="v">${tag('反刍路径申请', 'plum')}</span></div>` : ''}
    ${r.digest_run_id ? `<div class="kv"><span class="k">来源总结</span><span class="v">#${esc(r.digest_run_id)}</span></div>` : ''}
    <div id="absorb-targets" data-request-id="${esc(r.id)}"></div>
    <div class="kv"><span class="k">申请时间</span><span class="v">${esc(fmtDate(r.created_at))}</span></div>
    ${r.reviewed_at ? `<div class="kv"><span class="k">审核时间</span><span class="v">${esc(fmtDate(r.reviewed_at))} · ${esc(r.reviewed_by || '-')}</span></div>` : ''}
    ${r.memory_id ? `<div class="kv"><span class="k">结果记忆</span><span class="v">memory #${esc(r.memory_id)}</span></div>` : ''}
  `;
}

/* ---------- 反刍吸收目标展示 ----------
 * 反刍申请通过后会停用其 absorbed_fast_path_memory_ids 列出的快速路径正式
 * 记忆。这里按 ID 拉取每条目标的类型、标题与简短内容，让叶子在审核前看
 * 清楚影响范围；没有吸收目标时明确显示不会停用其他正式记忆。 */
async function hydrateAbsorbTargets(root, request) {
  const box = root.querySelector('#absorb-targets');
  if (!box) return;
  const ids = request.absorbed_fast_path_memory_ids || [];
  if (!ids.length) {
    box.innerHTML = `
      <div class="kv"><span class="k">拟交接目标</span><span class="v muted">无 · 通过后不会停用其他正式记忆</span></div>`;
    return;
  }
  box.innerHTML = `
    <div class="kv"><span class="k">拟交接目标</span><span class="v">${tag(`通过后停用 ${ids.length} 条快速路径记忆`, 'amber')}</span></div>
    <div class="absorb-target-list">${loading()}</div>`;
  const rows = await Promise.all(ids.map(async (id) => {
    try {
      const result = await gw(`/admin/api/data/memories/${encodeURIComponent(id)}`);
      return result.data?.[0] || null;
    } catch { return null; }
  }));
  const views = absorbImpactViews(
    ids, rows, request.absorbed_fast_path_memory_snapshots,
  );
  const items = views.map((view) => {
    const marker = view.changed ? ' · <strong>目标已变化，本次通过会被拒绝</strong>' : '';
    return `<div class="kv"><span class="k">memory</span><span class="v"${view.ok && !view.changed ? '' : ' style="color:var(--red)"'}>${esc(view.label)}${marker}</span></div>`;
  });
  const list = box.querySelector('.absorb-target-list');
  if (list) list.innerHTML = items.join('');
}

/* ---------- 共享弹窗：原文证据 / 版本关系 / 审核记录 ---------- */

export async function fetchEvidenceMessages(ids) {
  const list = (ids || []).slice(0, 8);
  const rows = await Promise.all(list.map(async (id) => {
    try {
      const result = await gw(`/admin/api/data/chat_messages/${encodeURIComponent(id)}`);
      return result.data?.[0] || null;
    } catch {
      return { id, missing: true };
    }
  }));
  return rows.filter(Boolean);
}

export async function showEvidenceModal(ids, subject = '') {
  const { root, close } = modal({
    title: `原文证据${subject ? ` · ${subject}` : ''}`,
    body: `<div id="evidence-body">${loading('正在读取原文消息…')}</div>`,
    footer: '<button class="btn btn-secondary" data-close>关闭</button>',
    wide: true,
  });
  root.querySelector('[data-close]').onclick = close;
  const box = root.querySelector('#evidence-body');
  try {
    const rows = await fetchEvidenceMessages(ids);
    if (!rows.length) { box.innerHTML = empty('这条记录没有原文证据'); return; }
    const roleLabel = { user: '用户', assistant: '助手', system: '系统' };
    box.innerHTML = rows.map((m) => `
      <div class="mem-card" style="cursor:default">
        <div class="card-top">
          <div class="card-main">
            <div class="tag-row">
              ${tag(`#${esc(m.id)}`, 'muted')}
              ${tag(roleLabel[m.role] || esc(m.role || '未知'), 'slate')}
              ${tag(esc(fmtDate(m.created_at)), 'muted')}
            </div>
            <div class="mt8${m.missing ? '' : ' copyable-text'}" style="white-space:pre-wrap">${m.missing ? '<span class="muted">该消息已不存在或读取失败</span>' : esc(m.content || '')}</div>
          </div>
        </div>
      </div>`).join('')
      + ((ids || []).length > 8 ? `<p class="muted text-sm">证据消息共 ${ids.length} 条，此处仅显示前 8 条。</p>` : '');
  } catch (error) {
    box.innerHTML = errorBlock(`读取原文证据失败：${esc(error.message)}`);
  }
}

export async function showVersionModal(memoryId) {
  const { root, close } = modal({
    title: `版本关系 · memory #${memoryId}`,
    body: `<div id="version-body">${loading('正在读取版本链…')}</div>`,
    footer: '<button class="btn btn-secondary" data-close>关闭</button>',
    wide: true,
  });
  root.querySelector('[data-close]').onclick = close;
  const box = root.querySelector('#version-body');
  const fetchOne = async (id) => {
    try {
      const rows = await query('memories', { select: MEMORY_FIELDS, eq: { id: Number(id) }, limit: 1 });
      return rows[0] || null;
    } catch { return null; }
  };
  try {
    const memory = (await fetchOne(memoryId));
    if (!memory) { box.innerHTML = empty('记忆不存在或已被删除'); return; }
    // 版本区域只显示当前版本与直接上一版本，不提供完整历史链。
    const prev = memory.supersedes_memory_id ? await fetchOne(memory.supersedes_memory_id) : null;
    const next = memory.superseded_by_memory_id ? await fetchOne(memory.superseded_by_memory_id) : null;
    const card = (m, note) => `
      <div class="mem-card" style="cursor:default">
        <div class="mem-title">memory #${esc(m.id)} · <span class="copyable-text">${esc(m.title || '(未命名)')}</span></div>
        <div class="mem-snippet">${esc((m.content || '').slice(0, 160))}</div>
        <div class="card-meta">${note ? `${esc(note)} · ` : ''}创建于 ${esc(fmtDate(m.created_at))}${m.superseded_at ? ` · 于 ${esc(fmtDate(m.superseded_at))} 被取代` : ''}</div>
      </div>`;
    box.innerHTML = `
      ${prev ? `<div class="section-title">直接上一版本（被本记忆取代）</div>${card(prev, '上一版本')}` : ''}
      <div class="section-title">当前记忆</div>${card(memory, verifiedMeta(memory).label)}
      ${next ? `<div class="section-title">下游（取代本记忆）</div>${card(next, '下游版本')}` : ''}
      ${!prev && !next ? `<p class="muted">这条记忆没有登记版本替换关系。</p>` : ''}`;
  } catch (error) {
    box.innerHTML = errorBlock(`读取版本关系失败：${esc(error.message)}`);
  }
}

export async function showRequestHistoryModal(requestId) {
  const { root, close } = modal({
    title: `申请 #${requestId} · 审核记录`,
    body: `<div id="review-history">${loading()}</div>`,
    footer: '<button class="btn btn-secondary" data-close>关闭</button>',
  });
  root.querySelector('[data-close]').onclick = close;
  const box = root.querySelector('#review-history');
  try {
    const rows = await query('memory_request_review_events', {
      select: 'id,request_id,action,from_status,to_status,target_memory_id,result_memory_id,reviewed_by,review_note,created_at',
      order: { col: 'created_at', asc: false },
      limit: 100,
      eq: { request_id: Number(requestId) },
    });
    box.innerHTML = rows.length ? rows.map((row) => `
      <div class="mem-card" style="cursor:default">
        <div class="mem-title">${esc(actionLabel(row.action))} · ${esc(row.from_status)} → ${esc(row.to_status)}</div>
        <div class="card-meta">
          ${esc(fmtDate(row.created_at))} · 操作者 ${esc(row.reviewed_by || '-')}
          ${row.target_memory_id ? ` · 目标 memory #${esc(row.target_memory_id)}` : ''}
          ${row.result_memory_id ? ` · 结果 memory #${esc(row.result_memory_id)}` : ''}
        </div>
        ${row.review_note ? `<div class="mt8 text-sm">${esc(row.review_note)}</div>` : ''}
      </div>`).join('') : empty('暂无审核事件', '旧版审核记录仍保留在申请本身');
  } catch (error) {
    box.innerHTML = errorBlock(`读取审核记录失败：${esc(error.message)}`);
  }
}

function actionLabel(action) {
  return {
    approve: '通过', reject: '拒绝', merge: '合并到现有记忆',
    duplicate: '标记为重复', conflict: '标记为冲突',
  }[action] || action;
}

/** 正式记忆的审核轨迹：反查引用它的申请与事件 */
export async function showMemoryTrailModal(memoryId) {
  const { root, close } = modal({
    title: `memory #${memoryId} · 审核记录`,
    body: `<div id="memory-trail">${loading()}</div>`,
    footer: '<button class="btn btn-secondary" data-close>关闭</button>',
  });
  root.querySelector('[data-close]').onclick = close;
  const box = root.querySelector('#memory-trail');
  try {
    const requests = await query('memory_requests', {
      select: 'id,status,created_at,reviewed_at,reviewed_by,review_note',
      order: { col: 'created_at', asc: false },
      limit: 20,
      eq: { memory_id: Number(memoryId) },
    });
    if (!requests.length) { box.innerHTML = empty('没有找到引用这条记忆的审核申请'); return; }
    const blocks = await Promise.all(requests.map(async (r) => {
      let events = [];
      try {
        events = await query('memory_request_review_events', {
          select: 'id,action,from_status,to_status,result_memory_id,reviewed_by,review_note,created_at',
          order: { col: 'created_at', asc: false },
          limit: 20,
          eq: { request_id: r.id },
        });
      } catch { events = []; }
      return `
        <div class="mem-card" style="cursor:default">
          <div class="mem-title">申请 #${esc(r.id)} <span class="tag tag-${reqStatusMeta(r.status).tone}">${esc(reqStatusMeta(r.status).label)}</span></div>
          <div class="card-meta">申请于 ${esc(fmtDate(r.created_at))}${r.reviewed_at ? ` · 审核于 ${esc(fmtDate(r.reviewed_at))} · ${esc(r.reviewed_by || '-')}` : ''}</div>
          ${r.review_note ? `<div class="mt8 text-sm">${esc(r.review_note)}</div>` : ''}
          ${events.length ? `<div class="mt8">${events.map((e) => `
            <div class="text-sm muted">${esc(fmtDate(e.created_at))} · ${esc(actionLabel(e.action))} ${esc(e.from_status)} → ${esc(e.to_status)}</div>`).join('')}</div>` : ''}
        </div>`;
    }));
    box.innerHTML = blocks.join('');
  } catch (error) {
    box.innerHTML = errorBlock(`读取审核记录失败：${esc(error.message)}`);
  }
}

/* ---------- 记忆浏览器工厂 ---------- */
export function createMemoryBrowser({
  host,
  lockedType = null,
  showTypeFilter = true,
  showViewTabs = true,
  showRecallTab = false,
  showStatistics = false,
  defaultView = 'library',
  titlePrefix = '',
}) {
  const LIB_TABS = [
    { key: 'all', label: '全部' },
    { key: 'verified', label: '已确认' },
    { key: 'archived', label: '已归档' },
  ];
  const REQ_STATUSES = [
    { key: 'pending', label: '待审核' },
    { key: 'approved', label: '已通过' },
    { key: 'rejected', label: '已拒绝' },
    { key: 'merged', label: '已合并' },
    { key: 'duplicate', label: '重复' },
    { key: 'conflict', label: '冲突待处理' },
    { key: '', label: '全部状态' },
  ];
  const TYPE_OPTIONS = Object.entries(CONTINUITY_TYPE_LABELS);

  const state = {
    view: defaultView === 'recall' && !showRecallTab ? 'library' : defaultView,
    libTab: 'all',
    type: lockedType || '',
    sort: 'created_at',
    search: '',
    page: 0,
    reqStatus: 'pending',
    reqSearch: '',
    reqPage: 0,
    reqRows: [],
    selected: null, // {kind:'mem'|'req', id}
  };

  host.classList.add('page-with-detail', 'memory-browser');
  host.innerHTML = `
    <div class="page-main">
      ${showViewTabs ? `
      <div class="toolbar" style="margin-bottom:14px">
        <div class="tabs" role="tablist">
          <button class="tab" data-act="view" data-view="library">${icon('book')}记忆库</button>
          <button class="tab" data-act="view" data-view="requests">${icon('inbox')}审核申请</button>
          ${showRecallTab ? `<button class="tab" data-act="view" data-view="recall">${icon('clock')}召回记录</button>` : ''}
        </div>
      </div>` : ''}
      <div id="browser-body">${loading()}</div>
    </div>`;
  const body = host.querySelector('#browser-body');
  let disposed = false;
  let detailSequence = 0;
  let listSequence = 0;
  let pendingCountSequence = 0;
  const panel = createDetailPanel(host, { fitViewport: true, centeredTablet: true, onDismiss: invalidateDetail });
  const motion = createMemoryMotion(host, panel);
  const pwd = host;
  let recallView = null;

  // One identity spans view navigation AND detail loading. A later user action
  // invalidates both awaits, including their failure paths.
  function invalidateDetail() {
    motion.cancelPage();
    ++detailSequence;
    state.selected = null;
  }

  function selectDetail(kind, id) {
    if (disposed) return null;
    motion.beginDetail(id);
    state.selected = { kind, id: Number(id) };
    return ++detailSequence;
  }

  function isCurrentDetail(task) {
    return !disposed && task === detailSequence;
  }

  function isCurrentList(task, list) {
    return !disposed && task === listSequence && body.contains(list);
  }

  /* ----- 渲染：工具栏与列表 ----- */
  function renderShell() {
    if (disposed) return;
    ++listSequence;
    recallView?.dispose();
    recallView = null;
    if (showViewTabs) {
      host.querySelectorAll('.tab[data-view]').forEach((el) => {
        el.classList.toggle('active', el.dataset.view === state.view);
      });
    }
    if (state.view === 'recall') {
      recallView = createRecallHistoryView({ body, panel, onOpenMemory: openMemory,
        onSelectSnapshot: invalidateDetail, typeLabel: continuityTypeLabel,
        renderCards: motion.renderList, onRefresh: refreshWithFeedback });
      return recallView.mount();
    }
    body.innerHTML = state.view === 'library' ? libraryShell() : requestsShell();
    motion.syncTabs();
    wireControls();
    return loadCurrentList();
  }

  function libraryShell() {
    return `
      <div class="subtabs memory-library-tabs">
        ${LIB_TABS.map((t) => `<button class="subtab ${state.libTab === t.key ? 'active' : ''}" data-act="lib-tab" data-tab="${t.key}">${t.label}</button>`).join('')}
        ${showStatistics ? '<span class="inline-stat memory-library-count" data-library-count role="status" hidden></span>' : ''}
      </div>
      <div class="toolbar">
        <div class="search-box">${icon('search')}<input type="search" id="lib-search" placeholder="搜索标题或内容…" value="${esc(state.search)}"></div>
        ${showTypeFilter && !lockedType ? `
        <select id="lib-type" aria-label="连续感类型">
          <option value="">全部类型</option>
          ${TYPE_OPTIONS.map(([k, v]) => `<option value="${k}" ${state.type === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select>` : ''}
        <select id="lib-sort" aria-label="排序">
          <option value="created_at" ${state.sort === 'created_at' ? 'selected' : ''}>按创建时间</option>
          <option value="heat" ${state.sort === 'heat' ? 'selected' : ''}>按热度</option>
          <option value="importance" ${state.sort === 'importance' ? 'selected' : ''}>按重要性</option>
        </select>
        <button class="btn btn-primary" data-act="mem-create">${icon('plus')}新增记忆</button>
        <button class="btn btn-secondary" data-act="refresh">${icon('refresh')}刷新</button>
      </div>
      <div id="lib-list">${loading()}</div>
      <div id="lib-pager"></div>`;
  }

  function requestsShell() {
    return `
      <div class="toolbar">
        <select id="req-status" aria-label="申请状态">
          ${REQ_STATUSES.map((s) => `<option value="${s.key}" ${state.reqStatus === s.key ? 'selected' : ''}>${s.label}</option>`).join('')}
        </select>
        ${showTypeFilter && !lockedType ? `
        <select id="req-type" aria-label="连续感类型">
          <option value="">全部类型</option>
          ${TYPE_OPTIONS.map(([k, v]) => `<option value="${k}" ${state.type === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select>` : ''}
        <div class="search-box">${icon('search')}<input type="search" id="req-search" placeholder="搜索当前结果内的标题 / 内容 / 编号…" value="${esc(state.reqSearch)}"></div>
        <button class="btn btn-secondary" data-act="refresh">${icon('refresh')}刷新</button>
      </div>
      <div class="memory-review-head">
        <div class="memory-review-help">
          <p class="muted text-sm" data-help-note="记忆审核">episode、profile、interaction_rule 会进入审核队列；moment、thread、inside_joke 校验通过且召回场景与向量就绪后直接写入正式记忆，否则同样进入审核队列。搜索作用于最近 ${REQ_FETCH_LIMIT} 条申请。</p>
        </div>
        ${showStatistics ? '<span class="inline-stat inline-stat-small" data-pending-count role="status" hidden></span>' : ''}
      </div>
      <div id="req-list">${loading()}</div>
      <div id="req-pager"></div>`;
  }

  function wireControls() {
    const libSearch = body.querySelector('#lib-search');
    if (libSearch) {
      libSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { state.search = libSearch.value.trim(); state.page = 0; loadLibrary(); }
      });
      body.querySelector('#lib-type')?.addEventListener('change', (e) => { state.type = e.target.value; state.page = 0; loadLibrary(); });
      body.querySelector('#lib-sort')?.addEventListener('change', (e) => { state.sort = e.target.value; state.page = 0; loadLibrary(); });
    }
    const reqSearch = body.querySelector('#req-search');
    if (reqSearch) {
      reqSearch.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { state.reqSearch = reqSearch.value.trim(); state.reqPage = 0; renderRequestList(); }
      });
      body.querySelector('#req-status')?.addEventListener('change', (e) => { state.reqStatus = e.target.value; state.reqPage = 0; loadRequests(); });
      body.querySelector('#req-type')?.addEventListener('change', (e) => { state.type = e.target.value; state.reqPage = 0; loadRequests(); });
    }
  }

  /* ----- 记忆库 ----- */
  async function loadLibrary() {
    if (disposed) return;
    const list = body.querySelector('#lib-list');
    const pager = body.querySelector('#lib-pager');
    const totalBadge = body.querySelector('[data-library-count]');
    if (!list) return;
    const task = ++listSequence;
    if (!list.querySelector('.mem-card')) list.innerHTML = loading();
    list.setAttribute('aria-busy', 'true');
    pager.innerHTML = '';
    try {
      const eq = { is_active: state.libTab !== 'archived' };
      if (state.libTab === 'verified') eq.verified = 'verified';
      if (state.type) eq.continuity_type = state.type;
      const { data, count: total } = await queryPage('memories', {
        select: MEMORY_CARD_FIELDS, summary: true,
        order: { col: state.sort, asc: false },
        limit: PAGE_SIZE, offset: state.page * PAGE_SIZE, eq, search: state.search,
      });
      if (!isCurrentList(task, list)) return;
      motion.renderList(list, data.length ? data.map(renderMemoryCard).join('') : empty('没有符合条件的记忆'));
      pager.innerHTML = pagerHtml(state.page, Math.max(1, Math.ceil(total / PAGE_SIZE)), total);
      const totalLabel = state.search || state.type || state.libTab === 'verified'
        ? `符合条件 ${total} 条` : state.libTab === 'archived' ? `已归档 ${total} 条` : `记忆${total}条`;
      setInlineStat(totalBadge, totalLabel);
      highlightSelected();
      return true;
    } catch (error) {
      if (!isCurrentList(task, list)) return;
      setInlineStat(totalBadge, '');
      list.innerHTML = errorBlock(`记忆列表读取失败：${esc(error.message)}`);
      return false;
    } finally {
      if (isCurrentList(task, list)) list.removeAttribute('aria-busy');
    }
  }

  function renderMemoryCard(m) {
    const vm = verifiedMeta(m);
    return `
      <div class="mem-card ${m.id === state.selected?.id && state.selected?.kind === 'mem' ? 'selected' : ''}" data-act="open-mem" data-id="${m.id}">
        <div class="card-top">
          <div class="card-main">
            <div class="mem-title">#${m.id} · <span class="copyable-text">${esc(m.title || '(未命名)')}</span></div>
            <div class="mem-snippet">${esc((m.content || '').slice(0, 160))}</div>
            <div class="tag-row mt8">
              ${tag(vm.label, vm.tone)}
              ${memoryHeatTag(m.heat)}
              ${memoryImportanceTag(m.importance)}
              ${typeTag(m.continuity_type)}
              ${(m.tags || []).slice(0, 3).map((t) => tag(esc(t), 'slate')).join('')}
              ${m.memory_key ? tag(`<span class="mono">${esc(m.memory_key)}</span>`, 'slate') : ''}
            </div>
            <div class="card-meta">创建于 ${esc(fmtDate(m.created_at))}${m.superseded_by_memory_id ? ` · 已被 memory #${esc(m.superseded_by_memory_id)} 取代` : ''}</div>
          </div>
        </div>
      </div>`;
  }

  /* ----- 审核申请 ----- */
  async function loadRequests() {
    if (disposed) return;
    const list = body.querySelector('#req-list');
    if (!list) return;
    const task = ++listSequence;
    if (!list.querySelector('.mem-card')) list.innerHTML = loading();
    list.setAttribute('aria-busy', 'true');
    try {
      const eq = {};
      if (state.reqStatus) eq.status = state.reqStatus;
      if (state.type) eq.continuity_type = state.type;
      const rows = await query('memory_requests', {
        select: REQUEST_FIELDS,
        order: { col: 'created_at', asc: false },
        limit: REQ_FETCH_LIMIT,
        eq,
      });
      if (!isCurrentList(task, list)) return;
      state.reqRows = rows;
      state.reqPage = Math.min(state.reqPage, Math.max(0, Math.ceil(state.reqRows.length / PAGE_SIZE) - 1));
      renderRequestList();
      return true;
    } catch (error) {
      if (!isCurrentList(task, list)) return;
      list.innerHTML = errorBlock(`申请列表读取失败：${esc(error.message)}`);
      return false;
    } finally {
      if (isCurrentList(task, list)) list.removeAttribute('aria-busy');
    }
  }

  function filteredRequests() {
    const kw = state.reqSearch.toLowerCase();
    if (!kw) return state.reqRows;
    return state.reqRows.filter((r) => (
      String(r.id).includes(kw)
      || (r.title || '').toLowerCase().includes(kw)
      || (r.content || '').toLowerCase().includes(kw)
      || (r.memory_key || '').toLowerCase().includes(kw)
    ));
  }

  function renderRequestList() {
    const list = body.querySelector('#req-list');
    const pager = body.querySelector('#req-pager');
    if (!list) return;
    const rows = filteredRequests();
    const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    const slice = rows.slice(state.reqPage * PAGE_SIZE, (state.reqPage + 1) * PAGE_SIZE);
    motion.renderList(list, slice.length ? slice.map(renderRequestCard).join('')
      : (state.reqRows.length ? empty('当前结果中没有匹配的申请', '试试调整搜索关键词')
        : empty(state.reqStatus === 'pending' ? '当前没有待审核的记忆申请' : '没有符合条件的申请')));
    pager.innerHTML = rows.length > PAGE_SIZE
      ? pagerHtml(state.reqPage, pages, rows.length)
      : (rows.length ? `<div class="pagination"><span class="page-info">共 ${rows.length} 条</span></div>` : '');
    if (state.reqRows.length >= REQ_FETCH_LIMIT) {
      pager.insertAdjacentHTML('beforeend', '<span class="page-info">（仅加载最近 100 条，可用状态筛选缩小范围）</span>');
    }
    highlightSelected();
  }

  function renderRequestCard(r) {
    const sm = reqStatusMeta(r.status);
    const actionable = r.status === 'pending' || r.status === 'conflict';
    return `
      <div class="mem-card ${r.status === 'rejected' ? 'is-dim' : ''} ${r.id === state.selected?.id && state.selected?.kind === 'req' ? 'selected' : ''}" data-act="open-req" data-id="${r.id}">
        <div class="card-top">
          <div class="card-main">
            <div class="mem-title">#${r.id} · <span class="copyable-text">${esc(r.title || '未命名记忆')}</span></div>
            <div class="mem-snippet">${esc(r.content || '')}</div>
            <div class="tag-row mt8">
              ${tag(sm.label, sm.tone)}
              ${typeTag(r.continuity_type)}
              ${impTag(r.importance)}
              ${r.confidence != null ? tag(`置信度 ${Number(r.confidence).toFixed(2)}`, 'slate') : ''}
              ${r.update_mode === 'replace' ? tag('替换更新', 'plum') : tag('新增记忆', 'muted')}
              ${r.memory_key ? tag(`<span class="mono">${esc(r.memory_key)}</span>`, 'slate') : ''}
              ${r.dedupe_state === 'possible_duplicate' ? tag('疑似重复，请人工判断', 'amber') : ''}
              ${r.related_request_id ? tag(`相似申请 #${esc(r.related_request_id)}`, 'amber') : ''}
              ${r.related_memory_id ? tag(`关联 memory #${esc(r.related_memory_id)}`, r.status === 'conflict' ? 'amber' : 'slate') : ''}
              ${(r.tags || []).map((t) => tag(esc(t), 'slate')).join('')}
            </div>
            <div class="card-meta">申请于 ${esc(fmtDate(r.created_at))}${r.reviewed_at ? ` · 审核于 ${esc(fmtDate(r.reviewed_at))}` : ''}${r.review_note ? ` · 备注：${esc(r.review_note)}` : ''}</div>
          </div>
          <div class="card-side">${actionable ? tag('待处理', 'amber') : ''}</div>
        </div>
      </div>`;
  }

  function highlightSelected() {
    highlightCard(state.selected?.kind, state.selected?.id);
  }

  /* ----- 数据获取 ----- */
  async function fetchMemory(id) {
    const rows = await query('memories', { select: MEMORY_FIELDS, eq: { id: Number(id) }, limit: 1 });
    if (!rows[0]) throw new Error('记忆不存在或已被删除');
    return rows[0];
  }
  async function fetchRequest(id) {
    const rows = await query('memory_requests', { select: REQUEST_FIELDS, eq: { id: Number(id) }, limit: 1 });
    if (!rows[0]) throw new Error('申请不存在或已被删除');
    return rows[0];
  }

  /* ----- 详情渲染 ----- */
  function renderMemoryDetail(m) {
    const vm = verifiedMeta(m);
    const evidence = m.evidence_message_ids || [];
    const hasVersions = m.supersedes_memory_id || m.superseded_by_memory_id;
    const isCurrent = m.is_active && m.verified === 'verified' && !m.superseded_by_memory_id;
    const isArchived = !m.is_active && !m.superseded_by_memory_id;
    const isSuperseded = Boolean(m.superseded_by_memory_id);
    // 只有"修改连续感类型生成的新版本"才有撤销入口：manual 来源且存在
    // 直接上一版本。普通编辑不产生版本，因此永远不会出现撤销。
    const canUndo = m.is_active && m.source === 'manual' && m.supersedes_memory_id;
    let actions = '';
    if (isCurrent) {
      actions += `
        <button class="btn btn-primary btn-sm" data-act="mem-edit" data-id="${m.id}">${icon('edit')}编辑</button>
        <button class="btn btn-secondary btn-sm" data-act="mem-change-type" data-id="${m.id}">${icon('layers')}修改类型</button>`;
    }
    if (m.verified === 'pending' && m.is_active && !isSuperseded) {
      actions += `
        <button class="btn btn-primary btn-sm" data-act="mem-verify" data-id="${m.id}">${icon('check')}通过</button>
        <button class="btn btn-danger-line btn-sm" data-act="mem-reject" data-id="${m.id}">${icon('x')}驳回</button>`;
    }
    if (isCurrent) {
      actions += `<button class="btn btn-secondary btn-sm" data-act="mem-archive" data-id="${m.id}">${icon('archive')}归档</button>`;
      if (canUndo) actions += `<button class="btn btn-secondary btn-sm memory-undo" data-act="mem-undo" data-id="${m.id}">${icon('refresh')}撤销最近一次类型修改</button>`;
    }
    if (isArchived) {
      // 自然归档：隐藏编辑与修改类型，只保留恢复。
      actions += `<button class="btn btn-primary btn-sm" data-act="mem-restore" data-id="${m.id}">${icon('refresh')}恢复</button>`;
    }
    let secondaryActions = '';
    if (evidence.length) secondaryActions += `<button class="btn btn-quiet btn-sm" data-act="mem-evidence" data-id="${m.id}">${icon('message')}查看原文证据</button>`;
    if (hasVersions) secondaryActions += `<button class="btn btn-quiet btn-sm" data-act="mem-versions" data-id="${m.id}">${icon('layers')}查看版本关系</button>`;
    secondaryActions += `<button class="btn btn-quiet btn-sm" data-act="mem-trail" data-id="${m.id}">${icon('clock')}审核记录</button>`;
    panel.render({
      title: `#${m.id} · <span class="copyable-text">${esc(m.title || '(未命名)')}</span>`,
      badges: tag(vm.label, vm.tone) + typeTag(m.continuity_type) + memoryHeatTag(m.heat) + memoryImportanceTag(m.importance) + (isSuperseded ? tag('历史版本', 'muted') : ''),
      html: memoryKvRows(m) + (isSuperseded
        ? `<div class="kv"><span class="k">说明</span><span class="v muted">这条记忆已被新版本替代：可以查看，但不能编辑、恢复或参与召回。</span></div>`
        : (isArchived ? `<div class="kv"><span class="k">说明</span><span class="v muted">自然归档记忆：可查看与恢复，不能直接编辑或修改类型。</span></div>` : '')),
      actions: `${memoryDetailHeading('操作', 'grid')}<div class="memory-actions-main">${actions}</div><div class="memory-actions-secondary">${secondaryActions}</div>`,
    });
  }

  function renderRequestDetail(r) {
    const sm = reqStatusMeta(r.status);
    const actionable = r.status === 'pending' || r.status === 'conflict';
    const evidenceBtn = (r.evidence_message_ids || []).length
      ? `<button class="btn btn-quiet btn-sm" data-act="req-evidence" data-id="${r.id}">${icon('message')}查看原文证据</button>` : '';
    panel.render({
      title: `#${r.id} · <span class="copyable-text">${esc(r.title || '未命名记忆')}</span>`,
      badges: tag(sm.label, sm.tone) + typeTag(r.continuity_type),
      html: requestKvRows(r),
      actions: actionable ? `
        <button class="btn btn-primary btn-sm" data-act="req-approve" data-id="${r.id}">${icon('check')}${r.status === 'conflict' ? '解决冲突并通过' : '编辑并通过'}</button>
        <button class="btn btn-secondary btn-sm" data-act="req-merge" data-id="${r.id}">${icon('merge')}人工合并</button>
        <button class="btn btn-quiet btn-sm" data-act="req-duplicate" data-id="${r.id}">${icon('copy')}标记重复</button>
        ${r.status === 'pending' ? `<button class="btn btn-danger-line btn-sm" data-act="req-conflict" data-id="${r.id}">${icon('alert')}标记冲突</button>` : ''}
        <button class="btn btn-danger-line btn-sm" data-act="req-reject" data-id="${r.id}">${icon('x')}拒绝</button>
        ${evidenceBtn}
        ${r.reviewed_at ? `<button class="btn btn-quiet btn-sm" data-act="req-history" data-id="${r.id}">${icon('clock')}审核记录</button>` : ''}` : `
        ${r.memory_id ? `<button class="btn btn-secondary btn-sm" data-act="req-open-memory" data-id="${r.id}">${icon('book')}查看结果记忆</button>` : ''}
        ${evidenceBtn}
        <button class="btn btn-quiet btn-sm" data-act="req-history" data-id="${r.id}">${icon('clock')}审核记录</button>`,
    });
  }

  /* ----- 面板内编辑表单已由 _memory_form.js 的动态表单接管 ----- */

  function renderRequestApprove(r) {
    panel.render({
      title: `${r.status === 'conflict' ? '解决冲突并通过' : '编辑并通过'} · 申请 #${r.id}`,
      badges: tag('审核表单', 'gold') + typeTag(r.continuity_type),
      html: `
        <div class="field"><label>标题</label><input type="text" id="rv-title" maxlength="100" value="${esc(r.title || '')}"></div>
        <div class="field"><label>记忆内容</label><textarea id="rv-content" rows="7" maxlength="3000">${esc(r.content || '')}</textarea></div>
        <div class="field"><label>标签（逗号分隔，最多 5 个）</label><input type="text" id="rv-tags" value="${esc((r.tags || []).join(', '))}"></div>
        <div class="field"><label>重要性（1-10）</label><input type="number" id="rv-importance" min="1" max="10" value="${esc(Number(r.importance) || 5)}"></div>
        <div class="field"><label>写入方式</label><select id="rv-update-mode">
          <option value="append" ${r.update_mode !== 'replace' ? 'selected' : ''}>新增独立记忆</option>
          <option value="replace" ${r.update_mode === 'replace' ? 'selected' : ''}>替换同一可变事实的旧版本</option>
        </select></div>
        <div class="field"><label>稳定主题键（替换时必填）</label><input type="text" id="rv-memory-key" maxlength="120" value="${esc(r.memory_key || '')}" placeholder="例如 project.qi-gateway.progress">
          <div class="disabled-note" style="margin-top:4px">同一进度、状态或位置的后续更新必须使用完全相同的键；普通相似内容不要使用替换。</div></div>
        <div class="field"><label>召回场景（可空；保存后由服务端生成召回向量）</label><textarea id="rv-recall-scene" rows="2">${esc(r.recall_scene || '')}</textarea></div>
        <div class="field"><label>召回标签（逗号分隔，自由填写）</label><input type="text" id="rv-recall-tags" value="${esc((r.recall_tags || []).join(', '))}"></div>
        <div class="grid grid-2">
          <div class="field"><label>最后证据时间（可空，ISO 格式）</label><input type="text" id="rv-evidence-time" maxlength="40" value="${esc(r.evidence_end_time || '')}"></div>
          <div class="field"><label>证据时间精度</label><select id="rv-evidence-precision">
            <option value="">未指定</option>
            <option value="minute">精确到分钟</option>
            <option value="hour">精确到小时</option>
            <option value="day">精确到日期</option>
            <option value="approximate">大概时间</option>
            <option value="unknown">时间未知</option>
          </select></div>
        </div>
        <div class="field"><label>审核备注（可选）</label><textarea id="rv-note" rows="3" maxlength="500"></textarea></div>
        <div id="absorb-impact"></div>`,
      actions: `
        <div id="absorb-impact-confirm" style="width:100%"></div>
        <button class="btn btn-primary btn-sm" data-act="req-approve-save" data-id="${r.id}">${icon('check')}通过并写入记忆</button>
        <button class="btn btn-secondary btn-sm" data-act="req-detail-back" data-id="${r.id}">取消</button>`,
    });
    hydrateAbsorbImpact(panel.el, r);
  }

  /* 通过按钮附近再次显示吸收影响范围；目标已变化时提示通过会被拒绝。 */
  async function hydrateAbsorbImpact(root, request) {
    const impact = root.querySelector('#absorb-impact');
    const confirmBox = root.querySelector('#absorb-impact-confirm');
    if (!impact || !confirmBox) return;
    const ids = request.absorbed_fast_path_memory_ids || [];
    if (!ids.length) {
      impact.innerHTML = `<div class="kv"><span class="k">影响范围</span><span class="v muted">无 · 通过后不会停用其他正式记忆</span></div>`;
      return;
    }
    const rows = await Promise.all(ids.map(async (id) => {
      try {
        const result = await gw(`/admin/api/data/memories/${encodeURIComponent(id)}`);
        return result.data?.[0] || null;
      } catch { return null; }
    }));
    const views = absorbImpactViews(
      ids, rows, request.absorbed_fast_path_memory_snapshots,
    );
    const summary = absorbImpactSummary(views);
    const lines = views.map((view) => {
      const marker = view.changed
        ? ' · <strong>目标已变化，本次通过会被拒绝</strong>'
        : view.snapshotMissing
          ? ' · <strong>申请快照缺失，本次通过会被拒绝</strong>'
          : '';
      return `${esc(view.label)}${marker}`;
    });
    impact.innerHTML = `
      <div class="field">
        <label>影响范围：通过后将停用以下 ${ids.length} 条快速路径正式记忆</label>
        <div class="kv-block">${lines.join('<br>')}</div>
        ${summary.blocked ? '<div class="disabled-note" style="margin-top:4px">部分目标已变化或不再可用：服务端将拒绝本次通过，不会部分生效。</div>' : ''}
      </div>`;
    confirmBox.innerHTML = summary.blocked
      ? `<div class="banner banner-danger" style="margin-bottom:8px"><span class="banner-ico">${icon('alert')}</span><div>拟交接目标已变化或不再可用，通过操作会被服务端整笔拒绝。</div></div>`
      : '';
  }

  async function saveRequestApprove(id) {
    const task = detailSequence;
    const root = panel.el;
    const content = root.querySelector('#rv-content').value.trim();
    const importance = Number(root.querySelector('#rv-importance').value);
    const updateMode = root.querySelector('#rv-update-mode').value;
    const memoryKey = root.querySelector('#rv-memory-key').value.trim().toLowerCase().replace(/\s+/g, '-');
    if (content.length < 5) { toast('记忆内容至少需要 5 个字符', 'err'); return; }
    if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
      toast('重要性必须是 1 到 10 的整数', 'err');
      return;
    }
    if (updateMode === 'replace' && !/^[a-z0-9][a-z0-9._:/-]{2,119}$/.test(memoryKey)) {
      toast('替换模式必须填写 3-120 位有效稳定主题键', 'err');
      return;
    }
    if (updateMode === 'append' && memoryKey) {
      toast('新增独立记忆时请清空稳定主题键', 'err');
      return;
    }
    const recallScene = root.querySelector('#rv-recall-scene').value.trim();
    if (!recallScene) {
      const confirmed = await confirm(
        '这条申请没有召回场景：通过后暂时不能进入向量召回，仍可通过关键词召回。确定直接通过吗？',
        { title: '缺少召回场景', okText: '仍然通过' },
      );
      if (!confirmed) return;
      if (!isCurrentDetail(task)) return;
    }
    const button = panel.el.querySelector('[data-act="req-approve-save"]');
    button.disabled = true;
    try {
      await submitReview(id, {
        action: 'approve',
        title: root.querySelector('#rv-title').value.trim(),
        content,
        tags: root.querySelector('#rv-tags').value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
        importance,
        update_mode: updateMode,
        memory_key: memoryKey || null,
        recall_scene: root.querySelector('#rv-recall-scene').value.trim(),
        recall_tags: root.querySelector('#rv-recall-tags').value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
        evidence_end_time: root.querySelector('#rv-evidence-time').value.trim() || null,
        evidence_time_precision: root.querySelector('#rv-evidence-precision').value || null,
        review_note: root.querySelector('#rv-note').value.trim(),
      });
      toast('申请已通过，正式记忆已写入');
      await refreshAfterReview(task);
    } catch (error) {
      toast(`审核失败：${error.message}`, 'err');
      button.disabled = false;
    }
  }

  function renderRequestReject(r) {
    panel.render({
      title: `拒绝申请 #${r.id}`,
      badges: tag('审核表单', 'gold'),
      html: `
        ${banner('拒绝后该申请会保留在审核历史中，不会写入正式记忆。', 'danger')}
        <div class="field"><label>拒绝原因（可选）</label><textarea id="rj-note" rows="4" maxlength="500" placeholder="该记录会保留在审核历史中"></textarea></div>`,
      actions: `
        <button class="btn btn-danger btn-sm" data-act="req-reject-save" data-id="${r.id}">${icon('x')}确认拒绝</button>
        <button class="btn btn-secondary btn-sm" data-act="req-detail-back" data-id="${r.id}">取消</button>`,
    });
  }

  async function saveRequestReject(id) {
    const task = detailSequence;
    const button = panel.el.querySelector('[data-act="req-reject-save"]');
    button.disabled = true;
    try {
      await submitReview(id, {
        action: 'reject',
        review_note: panel.el.querySelector('#rj-note').value.trim(),
      });
      toast('申请已拒绝');
      await refreshAfterReview(task);
    } catch (error) {
      toast(`审核失败：${error.message}`, 'err');
      button.disabled = false;
    }
  }

  /* ----- 人工合并 / 标记重复 / 标记冲突（复杂弹窗） ----- */
  function relationLabel(action) {
    return { merge: '人工合并', duplicate: '标记为重复', conflict: '标记为冲突' }[action] || action;
  }

  async function openRelation(id, action) {
    const task = detailSequence;
    let request;
    try {
      request = await fetchRequest(id);
      if (!isCurrentDetail(task)) return;
    } catch (error) {
      toast(error.message, 'err');
      return;
    }
    if (!['pending', 'conflict'].includes(request.status)) {
      toast('这条申请已经处理完毕', 'err');
      return;
    }

    let selected = null;
    const { root, close } = modal({
      title: `${relationLabel(action)} · 申请 #${id}`,
      body: `
        ${banner('必须由你明确选择一条已审核且仍有效的记忆。系统不会按相似度自动覆盖。')}
        <div class="field"><label>搜索现有记忆</label>
          <div class="toolbar" style="margin-bottom:10px">
            <div class="search-box">${icon('search')}<input type="search" id="relation-search" placeholder="输入标题或内容关键词"></div>
            <button class="btn btn-secondary" id="relation-search-button">${icon('search')}搜索</button>
          </div>
        </div>
        <div id="relation-results">${loading()}</div>
        <div id="relation-merge-fields"></div>
        <div class="field"><label>审核备注（可选）</label><textarea id="relation-note" rows="3" maxlength="500"></textarea></div>`,
      footer: `<button class="btn btn-secondary" data-cancel>取消</button><button class="btn btn-primary" data-submit>${relationLabel(action)}</button>`,
      wide: true,
      draggable: true,
    });

    const results = root.querySelector('#relation-results');
    const mergeFields = root.querySelector('#relation-merge-fields');

    const renderSelection = () => {
      if (action !== 'merge' || !selected) { mergeFields.innerHTML = ''; return; }
      const tags = [...new Set([...(selected.tags || []), ...(request.tags || [])])].slice(0, 5);
      const mergedContent = [selected.content, request.content].filter(Boolean).join('\n');
      mergeFields.innerHTML = `
        ${banner(`请把两条内容整理成一条自然、准确的最终记忆。保存后旧 memory #${esc(selected.id)} 会软失效，但仍保留历史链接。`, 'danger')}
        <div class="field"><label>合并后标题</label><input type="text" id="merge-title" maxlength="100" value="${esc(request.title || selected.title || '')}"></div>
        <div class="field"><label>合并后内容</label><textarea id="merge-content" rows="8" maxlength="3000">${esc(mergedContent)}</textarea></div>
        <div class="field"><label>标签（逗号分隔，最多 5 个）</label><input type="text" id="merge-tags" value="${esc(tags.join(', '))}"></div>
        <div class="field"><label>重要性（1-10）</label><input type="number" id="merge-importance" min="1" max="10" value="${Math.max(Number(selected.importance) || 5, Number(request.importance) || 5)}"></div>`;
    };

    const loadMemories = async () => {
      results.innerHTML = loading();
      try {
        const rows = await query('memories', {
          select: 'id,title,content,tags,importance,created_at',
          order: { col: 'created_at', asc: false },
          limit: 20,
          eq: { is_active: true, verified: 'verified' },
          search: root.querySelector('#relation-search').value.trim(),
        });
        if (!rows.length) { results.innerHTML = empty('没有找到可关联的已审核记忆'); return; }
        results.innerHTML = rows.map((memory) => `
          <button type="button" class="mem-card relation-target" data-memory-id="${memory.id}">
            <div class="mem-title">memory #${memory.id} · <span class="copyable-text">${esc(memory.title || '未命名')}</span></div>
            <div class="mem-snippet">${esc((memory.content || '').slice(0, 220))}</div>
            <div class="tag-row mt8">${impTag(memory.importance)}</div>
          </button>`).join('');
        for (const button of results.querySelectorAll('.relation-target')) {
          button.onclick = () => {
            selected = rows.find((memory) => String(memory.id) === button.dataset.memoryId) || null;
            for (const item of results.querySelectorAll('.relation-target')) item.classList.remove('selected');
            button.classList.add('selected');
            renderSelection();
          };
        }
      } catch (error) {
        results.innerHTML = errorBlock(`候选记忆读取失败：${esc(error.message)}`);
      }
    };

    root.querySelector('[data-cancel]').onclick = close;
    root.querySelector('#relation-search-button').onclick = loadMemories;
    root.querySelector('#relation-search').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); loadMemories(); }
    });
    root.querySelector('[data-submit]').onclick = async (event) => {
      if (!selected) { toast('请先选择一条现有记忆', 'err'); return; }
      const payload = {
        action,
        related_memory_id: Number(selected.id),
        review_note: root.querySelector('#relation-note').value.trim(),
      };
      if (action === 'merge') {
        const content = root.querySelector('#merge-content')?.value.trim() || '';
        const importance = Number(root.querySelector('#merge-importance')?.value);
        if (content.length < 5) { toast('合并后内容至少需要 5 个字符', 'err'); return; }
        if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
          toast('重要性必须是 1 到 10 的整数', 'err');
          return;
        }
        Object.assign(payload, {
          content,
          title: root.querySelector('#merge-title')?.value.trim() || '',
          tags: (root.querySelector('#merge-tags')?.value || '').split(/[,，]/).map((t) => t.trim()).filter(Boolean),
          importance,
        });
      }
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await submitReview(id, payload);
        toast(action === 'merge' ? '记忆已人工合并' : action === 'duplicate' ? '申请已标记为重复' : '申请已进入冲突待处理队列');
        close();
        await refreshAfterReview(task);
      } catch (error) {
        toast(`审核失败：${error.message}`, 'err');
        button.disabled = false;
      }
    };
    await loadMemories();
  }

  async function submitReview(id, payload) {
    return gw(`/admin/api/memory-requests/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  /* ----- 打开详情 / 刷新 ----- */
  async function showMemory(id, task = selectDetail('mem', id)) {
    if (!isCurrentDetail(task)) return;
    highlightCard('mem', id);
    try {
      const memory = await fetchMemory(id);
      if (!isCurrentDetail(task)) return;
      renderMemoryDetail(memory);
    } catch (error) {
      if (!isCurrentDetail(task)) return;
      panel.render({ title: '记忆详情', html: errorBlock(esc(error.message)), actions: '' });
    }
  }

  async function showRequest(id, render = renderRequestDetail, task = selectDetail('req', id)) {
    if (!isCurrentDetail(task)) return;
    highlightCard('req', id);
    try {
      const request = await fetchRequest(id);
      if (!isCurrentDetail(task)) return;
      render(request);
      if (render === renderRequestDetail) hydrateAbsorbTargets(panel.el, request);
    } catch (error) {
      if (!isCurrentDetail(task)) return;
      panel.render({ title: '申请详情', html: errorBlock(esc(error.message)), actions: '' });
    }
  }

  function highlightCard(kind, id) {
    body.querySelectorAll('.mem-card').forEach((el) => {
      const act = el.dataset.act;
      const match = (kind === 'mem' && act === 'open-mem' && Number(el.dataset.id) === Number(id))
        || (kind === 'req' && act === 'open-req' && Number(el.dataset.id) === Number(id));
      el.classList.toggle('selected', match);
    });
  }

  async function refreshAfterReview(task) {
    if (disposed) return;
    if (isCurrentDetail(task)) {
      invalidateDetail();
      panel.render({ title: '', html: '', actions: '' });
    }
    await loadCurrentList();
  }

  async function loadPendingCount() {
    const pendingCountBadge = body.querySelector('[data-pending-count]');
    if (!pendingCountBadge) return;
    const task = ++pendingCountSequence;
    const isCurrent = () => !disposed && task === pendingCountSequence && body.contains(pendingCountBadge);
    try {
      const total = await count('memory_requests', { eq: { status: 'pending' } });
      if (!isCurrent()) return;
      setInlineStat(pendingCountBadge, total ? `待审核${total}条` : '无待审核');
    } catch (error) {
      if (!isCurrent()) return;
      setInlineStat(pendingCountBadge, '');
      console.warn('待审核数量读取失败', error);
    }
  }

  function loadCurrentList() {
    if (disposed) return;
    void loadPendingCount();
    if (state.view === 'recall') return recallView?.reload();
    return state.view === 'library' ? loadLibrary() : loadRequests();
  }

  async function refreshWithFeedback(button, read = loadCurrentList) {
    const finish = motion.busy(button);
    let success = false;
    try { success = await read() === true; }
    finally { finish(success); }
  }

  async function setView(view) {
    if (disposed || state.view === view) return;
    invalidateDetail();
    state.view = view;
    panel.render({ title: '', html: '', actions: '' });
    await renderShell();
  }

  /* ----- 生命周期操作（新增 / 编辑 / 类型修改 / 撤销 / 恢复） ----- */

  async function refreshAfterWrite(result, task = detailSequence) {
    // 写操作完成后刷新列表、计数，并按返回结果重新打开对应详情：
    // 新增/编辑/归档返回 memory_id，类型修改返回 memory.id，撤销返回
    // restored_memory_id。
    if (disposed) return;
    const listRefresh = loadCurrentList();
    if (!isCurrentDetail(task) || state.view === 'recall') {
      await listRefresh;
      return;
    }
    const targetId = result
      && (result.memory_id || result.restored_memory_id || (result.memory && result.memory.id));
    if (targetId) await Promise.all([listRefresh, showMemory(targetId)]);
    else {
      invalidateDetail();
      panel.render({ title: '', html: '', actions: '' });
      await listRefresh;
    }
  }

  async function undoTypeChange(el) {
    const task = detailSequence;
    const id = el.dataset.id;
    let memory;
    try {
      memory = await fetchMemory(id);
    } catch (error) {
      toast(error.message, 'err');
      return;
    }
    let previous = null;
    if (memory.supersedes_memory_id) {
      try { previous = await fetchMemory(memory.supersedes_memory_id); } catch { previous = null; }
    }
    const prevText = previous
      ? `将恢复为 memory #${previous.id} · ${previous.title || '(未命名)'}`
      : '将恢复为直接上一版本';
    const ok = await confirm(
      `${esc(prevText)}，当前版本（memory #${esc(id)}）会被删除。只撤销最近一次类型修改，确认继续吗？`,
      { title: '撤销最近一次类型修改', okText: '撤销' },
    );
    if (!ok) return;
    el.disabled = true;
    try {
      const result = await gw(`/admin/api/memories/${encodeURIComponent(id)}/undo-type-change`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      toast(result.undo_deleted === false
        ? '当前版本无法物理删除，已转为归档；上一版本已恢复'
        : '已撤销最近一次类型修改');
      await refreshAfterWrite(result, task);
    } catch (error) {
      el.disabled = false;
      const raw = String(error.message || '');
      const detail = raw.includes(': ') ? raw.split(': ').slice(1).join(': ') : raw;
      if (/\b409\b/.test(raw)) {
        const errModal = modal({
          title: '当前无法撤销',
          body: `<p class="confirm-text">${esc(detail || '恢复会造成两个版本同时生效，当前无法撤销')}</p>`,
          footer: '<button class="btn btn-primary" data-ok>知道了</button>',
        });
        errModal.root.querySelector('[data-ok]').onclick = errModal.close;
      } else {
        toast(`撤销失败：${detail}`, 'err');
      }
    }
  }

  async function restoreArchived(el) {
    const task = detailSequence;
    const id = el.dataset.id;
    const ok = await confirm(
      '恢复这条自然归档记忆？恢复后热度将重置为 50，其余数据保持不变，并重新允许编辑和参与召回。',
      { title: '恢复归档记忆', okText: '恢复', danger: false },
    );
    if (!ok) return;
    el.disabled = true;
    try {
      const result = await gw(`/admin/api/memories/${encodeURIComponent(id)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      toast('已恢复');
      await refreshAfterWrite(result, task);
    } catch (error) {
      el.disabled = false;
      const raw = String(error.message || '');
      const detail = raw.includes(': ') ? raw.split(': ').slice(1).join(': ') : raw;
      if (/\b409\b|\b404\b/.test(raw)) {
        const errModal = modal({
          title: '当前无法恢复',
          body: `<p class="confirm-text">${esc(detail)}</p>`,
          footer: '<button class="btn btn-primary" data-ok>知道了</button>',
        });
        errModal.root.querySelector('[data-ok]').onclick = errModal.close;
      } else {
        toast(`恢复失败：${detail}`, 'err');
      }
    }
  }

  /* ----- 事件绑定 ----- */
  const removeDelegation = delegate(host, {
    'recall-current': (el) => recallView?.openCurrent(el.dataset.id),
    view: (el) => setView(el.dataset.view),
    'lib-tab': (el) => {
      state.libTab = el.dataset.tab;
      state.page = 0;
      body.querySelectorAll('.subtab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.libTab));
      motion.syncTabs();
      loadLibrary();
    },
    refresh: (el) => refreshWithFeedback(el),
    page: (el) => {
      if (state.view === 'library') { state.page = Number(el.dataset.p); loadLibrary(); }
      else { state.reqPage = Number(el.dataset.p); renderRequestList(); }
    },
    'open-mem': (el) => showMemory(el.dataset.id),
    'open-req': (el) => showRequest(el.dataset.id),
    'mem-create': () => {
      const task = detailSequence;
      return openMemoryForm({ mode: 'create', onSaved: result => refreshAfterWrite(result, task) });
    },
    'mem-edit': async (el) => {
      const task = detailSequence;
      try {
        const memory = await fetchMemory(el.dataset.id);
        if (!isCurrentDetail(task)) return;
        await openMemoryForm({ mode: 'edit', memory, onSaved: result => refreshAfterWrite(result, task) });
      } catch (error) { toast(error.message, 'err'); }
    },
    'mem-change-type': async (el) => {
      const task = detailSequence;
      try {
        const memory = await fetchMemory(el.dataset.id);
        if (!isCurrentDetail(task)) return;
        await openMemoryForm({ mode: 'change', memory, onSaved: result => refreshAfterWrite(result, task) });
      } catch (error) { toast(error.message, 'err'); }
    },
    'mem-undo': (el) => undoTypeChange(el),
    'mem-restore': (el) => restoreArchived(el),
    'mem-archive': async (el) => {
      const task = detailSequence;
      if (!(await confirm('归档这条记忆？归档后不再参与召回，但仍保留在数据库中；恢复后热度会重置为 50。', { okText: '归档' }))) return;
      el.disabled = true;
      try {
        // 归档走专用接口：通用 PATCH 已不接受 is_active/heat，生命周期
        // 规则（可归档状态、恢复热度重置）不可能被绕过。
        const result = await gw(`/admin/api/memories/${encodeURIComponent(el.dataset.id)}/archive`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        toast('已归档');
        await motion.removeCard(body.querySelector(`[data-act="open-mem"][data-id="${el.dataset.id}"]`));
        await refreshAfterWrite(result, task);
      } catch (error) {
        const raw = String(error.message || '');
        const detail = raw.includes(': ') ? raw.split(': ').slice(1).join(': ') : raw;
        if (/409|404/.test(raw)) {
          const errModal = modal({
            title: '当前无法归档',
            body: `<p class="confirm-text">${esc(detail)}</p>`,
            footer: '<button class="btn btn-primary" data-ok>知道了</button>',
          });
          errModal.root.querySelector('[data-ok]').onclick = errModal.close;
        } else {
          toast(`操作失败：${detail}`, 'err');
        }
        el.disabled = false;
      }
    },
    'mem-verify': async (el) => {
      const task = detailSequence;
      el.disabled = true;
      try {
        await update('memories', el.dataset.id, { verified: 'verified' });
        toast('已标记为已确认');
        await refreshAfterWrite({ memory_id: el.dataset.id }, task);
      } catch (error) {
        toast(`操作失败：${error.message}`, 'err');
        el.disabled = false;
      }
    },
    'mem-reject': async (el) => {
      const task = detailSequence;
      el.disabled = true;
      try {
        await update('memories', el.dataset.id, { verified: 'rejected' });
        toast('已驳回该记忆');
        await refreshAfterWrite({ memory_id: el.dataset.id }, task);
      } catch (error) {
        toast(`操作失败：${error.message}`, 'err');
        el.disabled = false;
      }
    },
    'mem-evidence': async (el) => {
      try {
        const m = await fetchMemory(el.dataset.id);
        await showEvidenceModal(m.evidence_message_ids || [], `memory #${m.id}`);
      } catch (error) { toast(error.message, 'err'); }
    },
    'mem-versions': (el) => showVersionModal(el.dataset.id),
    'mem-trail': (el) => showMemoryTrailModal(el.dataset.id),
    'req-approve': (el) => showRequest(el.dataset.id, renderRequestApprove),
    'req-approve-save': (el) => saveRequestApprove(el.dataset.id),
    'req-reject': (el) => showRequest(el.dataset.id, renderRequestReject),
    'req-reject-save': (el) => saveRequestReject(el.dataset.id),
    'req-detail-back': (el) => showRequest(el.dataset.id),
    'req-merge': (el) => openRelation(el.dataset.id, 'merge'),
    'req-duplicate': (el) => openRelation(el.dataset.id, 'duplicate'),
    'req-conflict': (el) => openRelation(el.dataset.id, 'conflict'),
    'req-history': (el) => showRequestHistoryModal(el.dataset.id),
    'req-evidence': async (el) => {
      try {
        const r = await fetchRequest(el.dataset.id);
        await showEvidenceModal(r.evidence_message_ids || [], `申请 #${r.id}`);
      } catch (error) { toast(error.message, 'err'); }
    },
    'req-open-memory': async (el) => {
      const task = selectDetail('req', el.dataset.id);
      try {
        const r = await fetchRequest(el.dataset.id);
        if (!isCurrentDetail(task)) return;
        if (!r.memory_id) { toast('这条申请还没有关联的正式记忆', 'err'); return; }
        state.libTab = 'all';
        state.search = '';
        state.page = 0;
        await openMemory(r.memory_id);
      } catch (error) { if (isCurrentDetail(task)) toast(error.message, 'err'); }
    },
  });

  /* ----- 启动与外部入口 ----- */
  async function mount({ memoryId = null, requestId = null } = {}) {
    // Capture initial URL intent before the first list await. User actions on
    // this same instance must cancel it, just as they cancel a pending detail.
    const task = detailSequence;
    await renderShell();
    if (!isCurrentDetail(task)) return;
    if (memoryId) await openMemory(memoryId);
    else if (requestId) await openRequest(requestId);
  }

  async function openMemory(id) {
    if (disposed) return;
    const task = selectDetail('mem', id);
    if (state.view !== 'library') { state.view = 'library'; await renderShell(); }
    if (!isCurrentDetail(task)) return;
    await showMemory(id, task);
  }

  async function openRequest(id) {
    if (disposed) return;
    const task = selectDetail('req', id);
    if (state.view !== 'requests') { state.view = 'requests'; await renderShell(); }
    if (!isCurrentDetail(task)) return;
    await showRequest(id, renderRequestDetail, task);
  }

  return { mount, reload: loadCurrentList, openMemory, openRequest, state, panel,
    destroy() {
      disposed = true;
      invalidateDetail();
      ++listSequence;
      recallView?.dispose();
      recallView = null;
      removeDelegation();
      motion.dispose();
      panel.dispose();
      host.classList.remove('memory-browser', 'detail-modal');
    } };
}
