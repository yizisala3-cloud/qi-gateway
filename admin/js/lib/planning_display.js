// Planning display helpers: argument-only formatting and HTML; no DOM or network writes.
import { tag, icon, esc } from '../ui.js?v=20261029-qq-planning-r2';
import { PLANNING_TIME_ZONE } from './planning_time.js?v=20261029-qq-planning-r2';

export const TASK_TYPE_LABELS = {
  daily: '每日', interval: '间歇', weekly: '每周', monthly: '每月', once: '单次', idle: '闲时',
};
export const TASK_TYPES = Object.keys(TASK_TYPE_LABELS);
export const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
export const STATUS_META = {
  // BUG-12：pending/in_progress 显示名与今日分区名（待处理/进度中）撞车，改为「未开始/执行中」
  pending: { label: '未开始', tone: 'muted' },
  in_progress: { label: '执行中', tone: 'amber' },
  completed: { label: '已完成', tone: 'green' },
  partial: { label: '部分完成', tone: 'gold' },
  deferred: { label: '已延后', tone: 'slate' },
  discarded_this: { label: '此次废弃', tone: 'muted' },
  discarded: { label: '已删除', tone: 'red' },
  timeout: { label: '已超时', tone: 'red' },
};
export const CLOSED_STATUSES = ['completed', 'discarded_this', 'discarded'];

export function statusTag(status) {
  const meta = STATUS_META[status] || { label: status, tone: 'muted' };
  return tag(esc(meta.label), meta.tone);
}

export function fmtClock(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: PLANNING_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

export function fmtRange(start, end) {
  if (!start && !end) return '未排时间';
  return `${fmtClock(start)} ～ ${fmtClock(end)}`;
}

export function fmtDue(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: PLANNING_TIME_ZONE,
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

export function taskTypeSummary(task) {
  switch (task.task_type) {
    case 'daily': return '每天出现';
    case 'interval': return task.refresh_mode === 'after_completion'
      ? `完成后 ${formatIntervalMinutes(task.after_completion_minutes)} 刷新`
      : `每 ${task.interval_days || '?'} 天（固定时间轴）`;
    case 'weekly': {
      const days = (task.weekdays || []).map((d) => `周${WEEKDAY_NAMES[d] ?? d}`);
      return days.length ? days.join('、') : '每周（未选星期）';
    }
    case 'monthly': {
      const days = task.month_days || [];
      return days.length ? `每月 ${days.join('、')} 日` : '每月（未选日期）';
    }
    case 'once': return `单次 · ${task.target_date || '未定日期'}`;
    case 'idle': return '闲时处理，沉底显示';
    default: return '';
  }
}

export function typeSummaryTag(task) {
  return tag(esc(taskTypeSummary(task)), 'slate');
}

// BUG-13：三分区空态改为一行式小空态（小图标 + 纯文字，高度受限）
export function miniEmpty(msg) {
  return `<div class="plan-empty-mini">${icon('feather')}<span>${esc(msg)}</span></div>`;
}

// Browsing order is a projection. The board and persisted sort_order stay in
// scheduling order, including while several occurrences execute together.
export function progressDisplayOrder(items, reordering = false) {
  return [...items].sort((left, right) => {
    if (!reordering) {
      const running = Number(right.status === 'in_progress') - Number(left.status === 'in_progress');
      if (running) return running;
      if (left.status === 'in_progress' && right.status === 'in_progress') {
        const started = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : Infinity;
        const difference = started(left.actual_start) - started(right.actual_start);
        if (difference && !Number.isNaN(difference)) return difference;
      }
    }
    return (left.sort_order || 0) - (right.sort_order || 0) || left.id - right.id;
  });
}

export function itemMeta(occ) {
  const parts = [];
  if (occ.is_parked) parts.push('已沉底 · 暂不排程');
  else if (occ.time_updating) parts.push('预估时间更新中…');
  else if (occ.est_start || occ.est_end) parts.push(`预估 ${fmtRange(occ.est_start, occ.est_end)}`);
  if (occ.actual_start || occ.actual_end) {
    parts.push(`实际 ${fmtRange(occ.actual_start, occ.actual_end)}`);
  }
  const duration = durationText(occ);
  if (duration) parts.push(duration);
  // 可安排时段是 user 排程约束，与系统预估起止是两套独立语义，分开呈现
  const windowParts = [];
  if (occ.window_start_at) windowParts.push(`不早于 ${fmtClock(occ.window_start_at)}`);
  if (occ.window_end_at) windowParts.push(`最晚完成 ${fmtClock(occ.window_end_at)}`);
  if (windowParts.length) parts.push(`时段 ${windowParts.join('，')}`);
  if (occ.partial_note) parts.push(`说明：${esc(occ.partial_note)}`);
  return parts.join(' · ');
}

export function isClosedOcc(occ) {
  return CLOSED_STATUSES.includes(occ.status) || occ.status === 'timeout';
}

export function formatLoggedDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join('');
}

// after_completion 间隔的规范简写（§9.5，与后端 parse/format 互逆）：
// 1440 → 1d，1501 → 1d1h1m，30 → 30m。
export function formatIntervalMinutes(minutes) {
  if (!Number.isInteger(minutes) || minutes <= 0) return '?';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins || !parts.length) parts.push(`${mins}m`);
  return parts.join('');
}

// 可信自动实际耗时（§12.3 三层优先级第二层）：用户开始 / 结束 / 补填
// （actual_time_source === 'user'）且起止齐全。系统收口（废弃补终点）、
// 提前完成合成同刻（source === 'system'）与来源不明的旧记录（null）都
// 不冒充实测；0 分钟是有效值（真实短耗时舍入），用 != null 判空。
function trustedAutoMinutes(occ) {
  if (occ.actual_time_source !== 'user') return null;
  if (!occ.actual_start || !occ.actual_end) return null;
  if (occ.actual_minutes == null) return null;
  return occ.actual_minutes;
}

export function durationText(occ) {
  if (isClosedOcc(occ)) {
    // 三层优先级（2026-10-07 §12.3）：手填 → 可信真实起止自动耗时 →
    // 明确标注的预估；列表与详情同一口径。
    if (occ.actual_logged_seconds != null) {
      return `实际耗时 ${formatLoggedDuration(occ.actual_logged_seconds)}`;
    }
    const auto = trustedAutoMinutes(occ);
    if (auto != null) return `实际耗时 ${auto}m`;
    return occ.estimated_minutes ? `预估耗时 ${occ.estimated_minutes}m` : '';
  }
  const parts = [];
  if (occ.actual_minutes != null) parts.push(`实际耗时 ${occ.actual_minutes}m`);
  if (occ.estimated_minutes) parts.push(`预估耗时 ${occ.estimated_minutes}m`);
  return parts.join(' · ');
}

export function durationDetailRows(occ) {
  if (isClosedOcc(occ)) {
    if (occ.actual_logged_seconds != null) {
      return '<div class="kv"><span class="k">实际耗时</span><span class="v">'
        + `${formatLoggedDuration(occ.actual_logged_seconds)}</span></div>`;
    }
    const auto = trustedAutoMinutes(occ);
    if (auto != null) {
      return '<div class="kv"><span class="k">实际耗时</span><span class="v">'
        + `${auto}m</span></div>`;
    }
    return '<div class="kv"><span class="k">预估耗时</span><span class="v">'
      + `${occ.estimated_minutes ? occ.estimated_minutes + 'm' : '-'}</span></div>`;
  }
  return '<div class="kv"><span class="k">实际耗时</span><span class="v">'
    + `${occ.actual_minutes != null ? occ.actual_minutes + 'm' : '-'}</span></div>`
    + '<div class="kv"><span class="k">预估耗时</span><span class="v">'
    + `${occ.estimated_minutes ? occ.estimated_minutes + 'm' : '-'}</span></div>`;
}

export function itemBadges(occ, conflictOccIds = null) {
  const badges = [statusTag(occ.status)];
  if (occ.is_parked) badges.push(tag('已沉底', 'slate'));
  if (!occ.is_parked && occ.schedule_label && occ.schedule_label !== '正常') {
    badges.push(tag(esc(occ.schedule_label), occ.schedule_label === '超时' ? 'red' : 'amber'));
  }
  if (occ.is_fixed) badges.push(tag('固定', 'slate'));
  if (occ.phase === 'start') badges.push(tag('开始阶段', 'plum'));
  if (occ.phase === 'end') badges.push(tag('结束阶段', 'plum'));
  if (conflictOccIds?.has(occ.id)) badges.push(tag('排程冲突', 'red'));
  if (occ.source === 'early') badges.push(tag('提前完成', 'muted'));
  return badges.join('');
}

export function itemHtml(occ, { draggable = false, closed = false, idle = false } = {}, conflictOccIds = null) {
  return `
    <div class="plan-item ${closed ? 'is-closed' : ''} ${idle ? 'is-idle' : ''}"
         data-occ="${occ.id}" data-parked="${!!occ.is_parked}" role="button" tabindex="0">
      ${draggable ? `<span class="plan-handle" aria-label="拖动调整顺序">${icon('menu')}</span>` : ''}
      <div class="plan-item-main">
        <div class="plan-item-title">${esc(occ.content)}</div>
        <div class="plan-item-meta"><span>${itemMeta(occ)}</span></div>
      </div>
      <div class="plan-item-side"><div class="tag-row">${itemBadges(occ, conflictOccIds)}
        ${occ.task_is_active !== false ? `<button type="button" class="btn btn-secondary btn-sm" data-qq-reminder="${occ.task_id}" aria-label="设置QQ待办提醒">QQ提醒</button>` : ''}</div></div>
    </div>`;
}
