// pages/planning.js - 规划管理：四类型待办 + 时间排程 + 排列模式 + 浏览器闹钟/计时器
// 四区域以页签切换（复用记忆管理 .tabs/.tab），「当前待办」内再以 .subtabs 三分区切换；
// 数据按需加载：今日看板保留 30 秒提醒轮询，首次/失效切入时刷新可见列表。
import { gw } from '../api.js?v=20261029-qq-planning-r2';
import {
  loading, empty, errorBlock, tag, toast, modal, confirm, delegate, icon, esc,
  createDetailPanel,
} from '../ui.js?v=20261029-qq-planning-r2';
import { createRetroTimeField } from '../lib/retro_time.js?v=20261029-qq-planning-r2';
import { createRetroSelectField } from '../lib/retro_select.js?v=20261029-qq-planning-r2';
import {
  TASK_TYPE_LABELS, TASK_TYPES, STATUS_META, CLOSED_STATUSES,
  fmtClock, fmtRange, fmtDue, taskTypeSummary, miniEmpty, formatIntervalMinutes,
  itemMeta, isClosedOcc, formatLoggedDuration, durationText, durationDetailRows,
  itemBadges, itemHtml, progressDisplayOrder,
} from '../lib/planning_display.js?v=20261029-qq-planning-r2';
import { openTaskForm } from '../lib/planning_task_form.js?v=20261029-qq-planning-r2';
import { createPlanningDialogs } from '../lib/planning_dialogs.js?v=20261029-qq-planning-r2';
import { createPlanningSort } from '../lib/planning_sort.js?v=20261029-qq-planning-r2';
import { createPlanningReminder } from '../lib/planning_reminder.js?v=20261029-qq-planning-r2';
import { openQQReminders } from '../lib/planning_qq_reminders.js?v=20261101-reminders-r1';
import { createPlanningReads } from '../lib/planning_reads.js?v=20261029-qq-planning-r2';
import { createPlanningActions } from '../lib/planning_actions.js?v=20261029-qq-planning-r2';
import { taskNotePreview, openTaskNote, editTaskNoteInline } from '../lib/planning_notes.js?v=20261029-qq-planning-r2';
import { mergeOrderReceipt, mergeOccurrencesFromBoard, mergeOccurrenceReceipt, acceptsOccurrenceReceipt } from '../lib/planning_sync.js?v=20261029-qq-planning-r2';
import { createPlanningDetailEdit } from '../lib/planning_detail_edit.js?v=20261029-qq-planning-r2';
import { createPaperMotion } from '../lib/paper_motion.js?v=20261029-qq-planning-r2';
import { setInlineStat } from '../lib/inline_stats.js?v=20261029-qq-planning-r2';
import { createPlanningSummaries } from '../lib/planning_summaries.js?v=20261111-r14';

import { sendOccurrenceCommand } from '../lib/planning_commands.js?v=20261029-qq-planning-r2';

const detailHeading = (label, name) => `<h4 class="plan-detail-section-title">${icon(name)}<span>${esc(label)}</span><span class="plan-detail-rule" aria-hidden="true"></span></h4>`;
const detailRange = (start, end) => start && !end ? `${fmtClock(start)} ～` : fmtRange(start, end);
const detailField = (taskId, field, html, editable, inline = false) => `<${inline ? 'span' : 'div'} class="v" data-detail-field="${field}">${editable
  ? `<button class="plan-field-edit copyable-text" data-act="task-detail-edit" data-field="${field}" data-id="${taskId}" title="点击编辑${field === 'duration' ? '耗时' : '可安排时段'}">${html}</button>` : html}</${inline ? 'span' : 'div'}>`;
const detailNote = (taskId, note, readOnly) => `<div data-detail-field="note">${taskNotePreview(taskId, note, { readOnly })
  .replace('data-act="task-note"', readOnly ? 'data-act="task-note"' : 'data-act="task-detail-edit" data-field="note"')}</div>`;

// 部分完成属于开放生命周期：实例仍在「进度中」，直到「已全部完成」才关闭
const OPEN_STATUSES = ['pending', 'in_progress', 'deferred', 'partial'];
// 暂停/恢复刷新只面向周期任务（需求 24）；单次/闲时没有周期刷新，不提供该入口
const PAUSABLE_TYPES = ['daily', 'interval', 'weekly', 'monthly'];
const POLL_MS = 30 * 1000;

export default {
  board: null,
  tasks: [],
  occurrences: [],
  filters: { task_type: '', status: '', schedule_date: '' },
  detail: null,
  selected: null,
  reorderMode: false,
  activeTab: 'today',
  activeSection: 'progress',
  reads: null,
  readErrors: null,
  savedRefresh: null,
  orderRevision: 0, // Successful non-sort writes supersede captured business snapshots.
  orderAttempt: 0,
  lastOrderAttempt: 0, // Only confirmed successes advance this ordering barrier.
  lastOrderBoard: null,
  pendingOrder: null,
  pollTimer: null,
  reminder: createPlanningReminder(),
  dialogs: null,
  sort: null,
  memo: null,
  goals: null,
  taskForm: null,
  noteDialog: null,
  noteInline: null,
  detailEdit: null,
  loadedTabs: null, // 仅用于备忘录的按需挂载

  async mount(root) {
    this.selected = null;
    this.reorderMode = false;
    this.board = this.pendingOrder?.board || null;
    this.tasks = [];
    this.occurrences = [];
    this.root = root;
    this.paperMotion = createPaperMotion(root);
    this.reads = createPlanningReads();
    this.actionFeedback = createPlanningActions();
    if (this.board) this.reads.seed('today');
    this.readErrors = new Map();
    this.savedRefresh = null;
    this.loadedTabs = new Set();
    this.tabLoads = new Map();
    const mountedReads = this.reads;
    this.dialogs = createPlanningDialogs({
      findOccurrence: (id) => this.findOccurrence(id),
      getOccurrences: () => this.occurrences,
      getTasks: () => this.tasks,
      openTaskForm: (task) => this.openTaskForm(task),
      onChanged: () => this.planningChanged(),
      loadToday: () => this.loadToday({ fresh: true }),
      loadTasks: () => this.loadTasks({ fresh: true }),
      loadOccurrences: () => this.loadOccurrences({ fresh: true }),
      refreshVisible: () => this.reconcileCommitted(),
      onReceipt: (result) => { if (this.reads === mountedReads) this.applyCommittedReceipt(result); },
    });
    this.sort = createPlanningSort({
      getRoot: () => this.reads === mountedReads ? this.root : null,
      getProgressList: () => this.reads === mountedReads ? this.progressList : null,
      getBoard: () => this.board,
      getActiveTab: () => this.activeTab,
      getActiveSection: () => this.activeSection,
      selectSection: (section) => this.switchSection(section),
      renderBoard: () => this.renderBoard(),
      loadToday: () => this.loadToday({ fresh: true }),
      getReorderMode: () => this.reorderMode,
      setReorderMode: (enabled) => { this.reorderMode = enabled; },
      invalidateToday: () => { if (this.reads === mountedReads) mountedReads.invalidate(['today']); },
      captureSave: () => ({ attempt: ++this.orderAttempt, revision: this.orderRevision,
        board: structuredClone(this.board) }),
      onSaved: (ids, result, receipt) => this.orderSaved(ids, result, receipt),
    });
    this.activeTab = 'today';
    this.activeSection = 'progress';
    root.innerHTML = `
      <div class="page-with-detail" id="planning-layout">
        <div class="page-main">
          <div class="tabs" id="planning-tabs" style="margin-bottom:14px">
            <button class="tab active" data-act="plan-tab" data-tab="today">${icon('calendar')}当前待办</button>
            <button class="tab" data-act="plan-tab" data-tab="all">${icon('inbox')}全部待办</button>
            <button class="tab" data-act="plan-tab" data-tab="reminders">${icon('clock')}主动提醒</button>
            <button class="tab" data-act="plan-tab" data-tab="memo">${icon('feather')}备忘录</button>
            <button class="tab" data-act="plan-tab" data-tab="goals">${icon('star')}长期目标</button>
            <button class="tab" data-act="plan-tab" data-tab="summary">${icon('journal')}每日总结</button>
          </div>

          <div class="toolbar" style="margin-bottom:14px">
            <button class="btn btn-primary" data-act="new-task" data-toolbar-tab="today">${icon('plus')}新建待办</button>
            <button class="btn btn-primary" data-act="reminder-new" data-toolbar-tab="reminders" hidden>${icon('plus')}新建提醒</button>
            <button class="btn btn-secondary" data-act="recompute" data-toolbar-tab="todo">${icon('refresh')}重新计算时间</button>
            <button class="btn btn-primary" data-act="memo-new" data-toolbar-tab="memo" hidden>${icon('plus')}新建备忘录</button>
            <button class="btn btn-primary" data-goal-act="create" data-toolbar-tab="goals" hidden>${icon('plus')}新建目标</button>
            <button type="button" class="btn btn-primary" data-act="summary-write" data-toolbar-tab="summary" aria-haspopup="dialog" aria-expanded="false" hidden>${icon('plus')}写记录</button>
          </div>
          <div id="planning-load-feedback" role="alert" hidden></div>
          <div id="planning-reorder-bar" style="display:none;margin-bottom:12px">
            <div class="plan-alarm-bar">
              ${icon('sort')}
              <div>排列模式：拖动待办调整顺序。</div>
              <span class="grow"></span>
              <button class="btn btn-primary btn-sm" data-act="confirm-reorder">${icon('check')}确认</button>
              <button class="btn btn-danger-line btn-sm" data-act="cancel-reorder">${icon('x')}撤销</button>
            </div>
            <div class="banner banner-danger" data-reorder-feedback role="alert" hidden></div>
          </div>

          <div class="plan-region" id="planning-today" data-panel="today">
            <div class="card">
              <div class="plan-region-head planning-today-head">
                <div class="plan-region-title">${icon('calendar')}当前待办
                  <span class="inline-stat" id="planning-remaining-count" role="status" hidden></span>
                </div>
                <span class="plan-region-sub" data-help-note="当前待办">只显示今天的待办；已完成的记录可改状态、补时间</span>
              </div>
              <div id="planning-alarm-banner"></div>
              <div class="subtabs">
                <button class="subtab active" data-act="plan-subtab" data-section="progress">进度中 <span class="plan-count" id="planning-progress-count"></span></button>
                <button class="subtab" data-act="plan-subtab" data-section="attention">待处理 <span class="plan-count" id="planning-attention-count"></span></button>
                <button class="subtab" data-act="plan-subtab" data-section="done">已完成 <span class="plan-count" id="planning-done-count"></span></button>
              </div>
              <div class="plan-list" id="planning-progress">${loading()}</div>
              <div class="plan-list" id="planning-attention" hidden></div>
              <div class="plan-list" id="planning-done" hidden></div>
            </div>
          </div>

          <div class="plan-region" id="planning-all" data-panel="all" hidden>
            <div class="card">
              <div class="plan-region-head">
                <div class="plan-region-title">${icon('inbox')}全部待办</div>
                <span class="plan-region-sub" data-help-note="全部待办">未删除的任务定义与出现记录，可筛选、编辑、提前完成</span>
              </div>
              <div class="toolbar" style="margin-bottom:6px">
                <label class="inline">类型
                  <select id="planning-filter-type">
                    <option value="">全部</option>
                    ${TASK_TYPES.map((t) => `<option value="${t}">${TASK_TYPE_LABELS[t]}</option>`).join('')}
                  </select>
                </label>
                <label class="inline">状态
                  <select id="planning-filter-status">
                    <option value="">全部</option>
                    ${Object.entries(STATUS_META).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')}
                  </select>
                </label>
                <label class="inline">原始规划周期
                  <span class="retro-time retro-time-inline" data-retro-for="planning-filter-date" data-retro-mode="date"></span>
                </label>
                <button class="btn btn-quiet btn-sm" data-act="clear-filters">清除筛选</button>
              </div>
              <div class="plan-group-title">任务定义 <span class="plan-count" id="planning-tasks-count"></span></div>
              <div id="planning-tasks">${loading()}</div>
              <div class="plan-group-title">出现记录 <span class="plan-count" id="planning-occ-count"></span></div>
              <div id="planning-occurrences">${loading()}</div>
            </div>
          </div>

          <div class="plan-region" id="planning-memo" data-panel="memo" hidden>
            <div class="card">
              <div class="plan-region-head">
                <div class="plan-region-title">${icon('feather')}备忘录</div>
                <span class="plan-region-sub" data-help-note="备忘录">常驻与随笔 · 自动保存</span>
              </div>
              <div data-memo-root></div>
            </div>
          </div>

          <div class="plan-region" id="planning-reminders" data-panel="reminders" hidden>
            <div class="card">
              <div data-reminders-root></div>
            </div>
          </div>

          <div class="plan-region" id="planning-goals" data-panel="goals" hidden>
            <div class="card">
              <div class="plan-region-head">
                <div class="plan-region-title">${icon('star')}长期目标</div>
                <span class="plan-region-sub" data-help-note="长期目标">完整完成整轮后自动累计，手动修正会保存。</span>
              </div>
              <div data-goals-root></div>
            </div>
          </div>

          <div class="plan-region" id="planning-summary" data-panel="summary" hidden></div>
        </div>
      </div>`;

    const actionRoot = root.querySelector('#planning-layout');
    this.summaries = createPlanningSummaries(root.querySelector('#planning-summary'));
    this.detail = createDetailPanel(actionRoot, {
      fitViewport: true, centeredTablet: true,
      onDismiss: () => {
        if (this.selected?.kind === 'reminder' || this.selected && this.detailEdit?.isActive(this.selected.kind, this.selected.id)) this.clearSelection();
        else if (this.memo?.cancelPendingReader()) this.clearSelection();
      },
    });
    this.detailEdit ||= createPlanningDetailEdit({
      getDetail: () => this.detail,
      captureOwner: () => ({ selected: this.selected, reads: this.reads, tab: this.activeTab, revision: this.orderRevision }),
      isCurrent: owner => this.selectionIsCurrent(owner),
      initRetroFields: scope => this.initRetroFields(scope),
      onSaved: (result, owner) => this.taskSaved(true, result, owner),
      onCancel: () => {
        const row = this.selected?.kind === 'occ'
          ? this.findOccurrence(this.selected.id) || this.occurrences.find(r => r.id === this.selected.id)
          : this.tasks.find(t => t.id === this.selected?.id);
        if (row) this.selected.kind === 'occ' ? this.showOccurrenceDetail(row) : this.showTaskDetail(row);
      },
    });
    this.progressList = root.querySelector('#planning-progress');
    actionRoot.addEventListener('click', (e) => {
      if (this.reads === mountedReads) this.handleItemClick(e);
    });
    this.bindDetailActions(actionRoot, mountedReads);
    this.initRetroFields(root);
    this.syncToolbarForTab(this.activeTab);

    const actions = {
      'new-task': () => this.openTaskForm(null),
      recompute: (button) => this.actionFeedback.run('recompute', { button, label: '正在重算…' }, () => this.runRecompute()),
      // 工具栏「新建备忘录」（2026-10-03 移位）：委托给备忘录模块；模块
      // 自身的单实例守卫覆盖连点与在途打开
      'memo-new': () => this.memo?.openEditor(null),
      'reminder-new': () => this.reminders?.openEditor(),
      'summary-write': (button) => this.summaries?.chooseDate(button),
      'enter-reorder': () => this.enterReorder(),
      'confirm-reorder': () => this.confirmReorder(),
      'cancel-reorder': () => this.cancelReorder(),
      'clear-filters': () => this.clearFilters(),
      'retry-lists': () => this.retryLists(),
      'retry-tab': el => this.ensureTabModule(el.dataset.tab),
      stop: () => this.reminder.stopRinging(),
      'plan-tab': (el) => this.switchTab(el.dataset.tab),
      'plan-subtab': (el) => this.switchSection(el.dataset.section),
    };
    // 路由外层 root 会复用；委托只绑本次创建的布局，避免重挂载重复开表单。
    delegate(actionRoot, Object.fromEntries(Object.entries(actions).map(([name, action]) => [
      name, (...args) => { if (this.reads === mountedReads) return action(...args); },
    ])));
    root.querySelector('#planning-filter-type').addEventListener('change', (e) => {
      this.filters.task_type = e.target.value;
      this.loadOccurrences();
    });
    root.querySelector('#planning-filter-status').addEventListener('change', (e) => {
      this.filters.status = e.target.value;
      this.loadOccurrences();
    });
    // 复古日期选择器（BUG-14）：值变化走隐藏 input 的 input 事件
    root.querySelector('#planning-filter-date').addEventListener('input', (e) => {
      this.filters.schedule_date = e.target.value;
      this.loadOccurrences();
    });

    this.reminder.attach();
    if (this.board) this.renderBoard();
    await this.loadToday();
    if (this.reads !== mountedReads || !this.root) return;
    this.pollTimer = setInterval(() => {
      if (this.reorderMode) return;  // 排列中不重绘，避免打断拖拽
      this.loadToday({ silent: true });
      this.goals?.refresh();
      this.summaries?.refresh();
    }, POLL_MS);
    this.reminder.listenForUnload();
  },

  /* ---------- 页签切换（BUG-16） ---------- */

  switchTab(tab) {
    if (!tab || tab === this.activeTab || !this.root) return;
    this.clearSelection();
    if (this.reorderMode) {
      // 排列模式只在「当前待办」页签内有效，切走即退出并还原列表
      this.exitReorder();
      this.loadToday();
    }
    if (this.activeTab === 'memo') this.memo?.flushPending();   // 切走前保存未落库内容
    if (this.activeTab === 'goals') this.goals?.hide();
    if (this.activeTab === 'reminders') this.reminders?.hide();
    if (this.activeTab === 'summary') this.summaries?.hide();
    this.activeTab = tab;
    this.root.querySelector('#planning-layout').classList.toggle('planning-summary-active', tab === 'summary');
    if (tab === 'summary') this.summaries?.show();
    this.root.querySelectorAll('#planning-tabs .tab').forEach((el) => {
      el.classList.toggle('active', el.dataset.tab === tab);
    });
    this.root.querySelectorAll('.plan-region[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
    this.renderReadFeedback();
    this.refreshVisible({ onlyInvalid: true });
    this.syncToolbarForTab(tab);
    if (tab === 'memo' || tab === 'goals' || tab === 'reminders') void this.ensureTabModule(tab);
  },

  async ensureTabModule(tab) {
    const reads = this.reads;
    const root = this.root;
    if (!reads || !root) return null;
    this.tabLoads ||= new Map();
    const key = `${tab}`;
    let pending = this.tabLoads.get(key);
    if (!pending) {
      pending = (async () => {
        const module = tab === 'memo'
          ? await import('../lib/planning_memo.js?v=20261029-qq-planning-r2')
          : tab === 'reminders' ? await import('../lib/planning_active_reminders.js?v=20261101-reminders-r17')
          : await import('../lib/planning_goals.js?v=20261112-r12');
        if (this.reads !== reads || this.root !== root) return null;
        if (tab === 'memo') {
          this.memo = module.createPlanningMemo({
            beginReader: (id) => {
              this.clearSelection();
              this.selected = { kind: 'memo', id };
              return { selected: this.selected, reads: this.reads, tab: this.activeTab };
            },
            isReaderCurrent: owner => this.selectionIsCurrent(owner) && this.activeTab === 'memo',
            showReader: (owner, content) => {
              if (!this.selectionIsCurrent(owner)) return null;
              this.detail.render(content);
              return { root: this.detail.el, close: () => {
                if (this.selectionIsCurrent(owner)) this.clearSelection();
              } };
            },
          });
          this.memo.prefetchTags();
        } else if (tab === 'reminders') {
          this.reminders = module.createActiveReminders({
            getDetail: () => this.detail,
            beginDetail: id => {
              this.clearSelection();
              this.selected = { kind: 'reminder', id };
              return { selected: this.selected, reads: this.reads, tab: this.activeTab };
            },
            isDetailCurrent: owner => this.selectionIsCurrent(owner) && this.activeTab === 'reminders',
            clearDetail: () => this.clearSelection(),
          });
          this.reminders.mount(root.querySelector('[data-reminders-root]'));
        } else {
          this.goals = module.createPlanningGoals({
            getDetail: () => this.detail,
            clearSelection: () => this.clearSelection(),
            openTaskForm: (task, options) => this.openTaskForm(task, options),
            onTaskChanged: () => this.taskSaved(false),
          });
          this.goals.mount(root.querySelector('[data-goals-root]'), root.querySelector('#planning-layout'));
        }
        return this[tab];
      })();
      this.tabLoads.set(key, pending);
    }
    const host = root.querySelector(tab === 'memo' ? '[data-memo-root]' : tab === 'reminders' ? '[data-reminders-root]' : '[data-goals-root]');
    if (!this.loadedTabs.has(tab)) host.innerHTML = loading();
    root.querySelectorAll(`[data-toolbar-tab="${tab}"]`).forEach(button => { button.disabled = true; });
    try {
      const instance = await pending;
      if (!instance || this.reads !== reads || this.activeTab !== tab) return null;
      if (!this.loadedTabs.has(tab)) {
        this.loadedTabs.add(tab);
        if (tab === 'memo') instance.mount(host);
      } else if (tab === 'memo') instance.show();
      if (tab === 'goals') instance.show();
      if (tab === 'reminders') instance.show();
      root.querySelectorAll(`[data-toolbar-tab="${tab}"]`).forEach(button => { button.disabled = false; });
      return instance;
    } catch (error) {
      if (this.reads !== reads) return null;
      this.tabLoads.delete(key);
      this[tab]?.dispose();
      this[tab] = null;
      this.loadedTabs.delete(tab);
      host.innerHTML = errorBlock(`模块读取失败：${esc(error.message)} <button class="btn btn-secondary btn-sm" data-act="retry-tab" data-tab="${tab}">重试</button>`);
      return null;
    }
  },

  /** 工具栏按钮按页签显隐（2026-10-03 确认）：「新建待办」只在当前待办；
   *  「重新计算时间」「调整顺序」在当前待办与全部待办；备忘录页签顶部
   *  放「新建备忘录」，主动提醒页签同一位置放「新建提醒」。 */
  syncToolbarForTab(tab) {
    if (!this.root) return;
    this.root.querySelectorAll('[data-toolbar-tab]').forEach((el) => {
      const scope = el.dataset.toolbarTab;
      el.hidden = scope === 'today' ? tab !== 'today'
        : scope === 'reminders' ? tab !== 'reminders'
        : scope === 'memo' ? tab !== 'memo'
          : scope === 'goals' || scope === 'summary' ? tab !== scope
          : !(tab === 'today' || tab === 'all');
    });
  },

  switchSection(section) {
    if (!section || section === this.activeSection || !this.root) return;
    this.activeSection = section;
    this.root.querySelectorAll('#planning-today .subtab').forEach((el) => {
      el.classList.toggle('active', el.dataset.section === section);
    });
    for (const key of ['progress', 'attention', 'done']) {
      const el = this.root.querySelector(`#planning-${key}`);
      if (el) el.hidden = key !== section;
    }
  },

  /** 把 .retro-time 宿主初始化为复古选择器（mode：datetime/date/time）。 */
  initRetroFields(scope, selectOptionsById = {}) {
    scope.querySelectorAll('.retro-time[data-retro-for]').forEach((host) => {
      createRetroTimeField(host, {
        id: host.dataset.retroFor,
        value: host.dataset.retroValue || '',
        mode: host.dataset.retroMode || 'datetime',
        align: host.dataset.retroAlign || 'left',
      });
    });
    scope.querySelectorAll('.retro-select[data-retro-select]').forEach((host) => {
      createRetroSelectField(host, {
        id: host.dataset.retroSelect,
        value: host.dataset.retroValue || '',
        options: selectOptionsById[host.dataset.retroSelect] || [],
      });
    });
  },

  unmount() {
    this.paperMotion?.dispose();
    this.paperMotion = null;
    this.qqReminderClose?.();
    this.qqReminderClose = null;
    this.noteDialog?.close();
    this.noteDialog = null;
    this.noteInline?.close();
    this.noteInline = null;
    this.clearSelection();
    this.sort?.exitReorder();
    this.detail?.dispose();
    this.reads?.dispose();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.memo?.dispose();
    this.goals?.dispose();
    this.reminders?.dispose();
    this.summaries?.dispose();
    this.summaries = null;
    this.reminders = null;
    this.memo = null;
    this.goals = null;
    this.tabLoads = null;
    this.loadedTabs = null;
    this.reminder.dispose();
    this.detail = null;
    this.reads = null;
    this.readErrors = null;
    this.savedRefresh = null;
    this.root = null;
  },


  /* ---------- 数据加载 ---------- */

  async loadList(name, { key = '', request, apply, silent = false, fresh = false }) {
    const reads = this.reads;
    if (!reads || !this.root) return true;
    if (fresh) reads.invalidate([name]);
    const result = await reads.read(name, { key, request, apply });
    if (this.reads !== reads || !this.root || result.ignored) return true;
    if (result.error) {
      if (!silent) {
        this.readErrors.set(name, result.error.message);
        // 首次加载失败不继续显示“正在加载”；已有列表留在原位供用户查看。
        if (!reads.hasData(name)) {
          const selector = { today: '#planning-progress', tasks: '#planning-tasks',
            occurrences: '#planning-occurrences' }[name];
          this.root.querySelector(selector).innerHTML = errorBlock('列表读取失败，请刷新重试');
        }
        this.renderReadFeedback();
      }
      return false;
    }
    this.readErrors.delete(name);
    if (this.savedRefresh?.names.every((list) => !reads.needsRead(list))) this.savedRefresh = null;
    this.renderReadFeedback();
    return true;
  },

  loadToday(options = {}) {
    if (this.reorderMode) return Promise.resolve(true);
    return this.loadList('today', {
      ...options,
      request: () => gw('/admin/api/planning/today'),
      apply: (board) => {
        if (this.reorderMode) return;
        const previousBoard = this.board;
        this.board = board;
        this.pendingOrder = null;
        this.syncOccurrencesFromBoard(previousBoard);
        this.renderBoard();
        this.reminder.checkAlarms(board);
      },
    });
  },

  loadTasks(options = {}) {
    return this.loadList('tasks', {
      ...options,
      request: () => gw('/admin/api/planning/tasks?include_inactive=false'),
      apply: (tasks) => { this.tasks = tasks; this.renderTasks(); },
    });
  },

  loadOccurrences(options = {}) {
    const params = new URLSearchParams();
    if (this.filters.task_type) params.set('task_type', this.filters.task_type);
    if (this.filters.status) params.set('status', this.filters.status);
    if (this.filters.schedule_date) params.set('schedule_date', this.filters.schedule_date);
    params.set('include_inactive', 'false');
    const suffix = params.toString();
    return this.loadList('occurrences', {
      ...options, key: suffix,
      request: () => gw(`/admin/api/planning/occurrences${suffix ? `?${suffix}` : ''}`),
      apply: (occurrences) => { this.occurrences = occurrences; this.renderOccurrences(); },
    });
  },

  visibleLists() {
    return this.activeTab === 'today' ? ['today']
      : this.activeTab === 'all' ? ['tasks', 'occurrences'] : [];
  },

  async refreshVisible({ onlyInvalid = false } = {}) {
    const names = this.visibleLists();
    const load = { today: () => this.loadToday(), tasks: () => this.loadTasks(),
      occurrences: () => this.loadOccurrences() };
    const results = await Promise.all(names.filter((name) => !onlyInvalid || this.reads?.needsRead(name))
      .map((name) => load[name]()));
    return results.every(Boolean);
  },

  planningChanged(names) {
    this.orderRevision += 1;
    this.pendingOrder = null;
    this.lastOrderBoard = null;
    this.reads?.invalidate(names);
  },

  renderPaperList(list, html, options) {
    if (this.paperMotion) this.paperMotion.renderList(list, html, options);
    else list.innerHTML = html;
  },

  applyCommittedReceipt(result) {
    if (!result || !this.root) return;
    try {
      // Occurrences also carry task_type; their id belongs to a different table.
      const task = result.task || (result.task_type && typeof result.is_active === 'boolean'
        && !Object.hasOwn(result, 'task_id') ? result : null);
      if (task?.id) this.tasks = this.tasks.map(row => row.id === task.id
        && (!row.updated_at || !task.updated_at || Date.parse(row.updated_at) <= Date.parse(task.updated_at)) ? task : row);
      const rows = result.occurrences || (result.status && result.task_id ? [result] : []);
      for (const row of rows) {
        const previous = this.findOccurrence(row.id) || this.occurrences.find(item => item.id === row.id);
        if (row.status === 'completed' && previous && previous.status !== 'completed' && acceptsOccurrenceReceipt(previous, row)) {
          this.paperMotion?.celebrateCompletion(this.root.querySelector(`[data-occ="${Number(row.id)}"], [data-occ-all="${Number(row.id)}"]`));
        }
        this.board = mergeOccurrenceReceipt(this.board, row, { allowInsert: !!task?.is_active });
        this.occurrences = this.occurrences.map(before => before.id === row.id
          && acceptsOccurrenceReceipt(before, row) ? row : before);
      }
      if (this.activeTab === 'today' && this.board) this.renderBoard();
      if (this.activeTab === 'all') { this.renderTasks(); this.renderOccurrences(); }
      if (this.selected?.kind === 'occ' && !this.detailEdit?.isActive('occ', this.selected.id)) {
        const row = this.findOccurrence(this.selected.id) || this.occurrences.find(item => item.id === this.selected.id);
        if (row) this.showOccurrenceDetail(row, { preserveInputs: true });
      }
    } catch (error) {
      console.error({ location: 'planning.applyCommittedReceipt', stack: error.stack,
        taskId: result.task?.id || result.task_id || result.id });
      toast('操作已保存，界面更新失败，正在重新读取列表', 'warn');
    }
  },

  reconcileCommitted(message = '操作已保存，列表更新失败', { onlyInvalid = false } = {}) {
    const reads = this.reads;
    if (!reads || !this.root) return;
    const names = this.visibleLists();
    this.committedRefresh = this.refreshVisible({ onlyInvalid }).then(ok => {
      if (ok || this.reads !== reads || !this.root) return;
      this.savedRefresh = { names, message };
      this.renderReadFeedback();
      toast(`${message}，请刷新重试`, 'warn');
    }).catch(error => {
      if (this.reads !== reads || !this.root) return;
      console.error({ location: 'planning.reconcileCommitted', stack: error.stack, names });
      this.savedRefresh = { names, message };
      this.renderReadFeedback();
    });
  },

  async taskSaved(editing, result, owner = null) {
    const canApply = !owner || owner.reads === this.reads && owner.revision === this.orderRevision;
    this.planningChanged();
    if (canApply) this.applyCommittedReceipt(result);
    this.reconcileCommitted(editing ? '待办已保存，列表更新失败' : '待办已创建，列表更新失败');
  },

  renderReadFeedback() {
    if (!this.root || !this.readErrors) return;
    const host = this.root.querySelector('#planning-load-feedback');
    const labels = { today: '当前待办', tasks: '任务定义', occurrences: '出现记录' };
    const visibleErrors = this.visibleLists().filter((name) => this.readErrors.has(name));
    const message = this.savedRefresh?.message || visibleErrors
      .map((name) => `${labels[name]}读取失败：${this.readErrors.get(name)}`).join('；');
    host.hidden = !message;
    host.innerHTML = message ? errorBlock(`${esc(message)} <button type="button" class="btn btn-secondary btn-sm" data-act="retry-lists">${icon('refresh')}刷新重试</button>`) : '';
  },

  async retryLists() {
    const reads = this.reads;
    const names = new Set([...this.visibleLists(), ...(this.savedRefresh?.names || [])]);
    const load = { today: () => this.loadToday(), tasks: () => this.loadTasks(),
      occurrences: () => this.loadOccurrences() };
    await Promise.all([...names].map((name) => load[name]()));
    if (this.reads === reads && this.root) this.renderReadFeedback();
  },

  /* ---------- 渲染 ---------- */

  itemMeta(occ) {
    return itemMeta(occ);
  },

  /* ---------- 耗时展示口径（2026-10-01 确认，§12.3） ----------
     已完成 / 已删除（含历史超时）记录：手填实际耗时优先并标注
     「实际耗时」；未手填展示预估并标注「预估耗时」，自动计算的实际
     经过时间不再是默认展示值。开放实例保持既有展示（自动实际耗时仅在
     已有事实时出现）。 */
  isClosedOcc(occ) {
    return isClosedOcc(occ);
  },

  formatLoggedDuration(seconds) {
    return formatLoggedDuration(seconds);
  },

  durationText(occ) {
    return durationText(occ);
  },

  durationDetailRows(occ) {
    return durationDetailRows(occ);
  },

  itemBadges(occ) {
    return itemBadges(occ, this.conflictOccIds);
  },

  itemHtml(occ, options = {}) {
    return itemHtml(occ, options, this.conflictOccIds);
  },

  renderBoard() {
    const board = this.board;
    if (!board || !this.root) return;
    // 排程冲突是派生结果（不落库）：看板读取时由后端同一纯函数派生，
    // 前端仅以徽章 + 详情原因呈现
    this.conflictOccIds = new Set((board.conflicts || []).map((c) => c.occurrence_id));
    this.conflictById = new Map((board.conflicts || []).map((c) => [c.occurrence_id, c]));
    const progress = this.root.querySelector('#planning-progress');
    const attention = this.root.querySelector('#planning-attention');
    const done = this.root.querySelector('#planning-done');

    this.renderPaperList(progress, board.progress.length
      ? progressDisplayOrder(board.progress, this.reorderMode).map((occ) => this.itemHtml(occ, {
        draggable: true,
        idle: occ.task_type === 'idle',
      })).join('')
      : miniEmpty('今天还没有待办，新建一个或等 0 点刷新'), { skip: this.reorderMode });
    this.renderPaperList(attention, board.attention.length
      ? board.attention.map((occ) => this.itemHtml(occ)).join('')
      : miniEmpty('没有待处理或已沉底的待办'));
    this.renderPaperList(done, board.done.length
      ? board.done.map((occ) => this.itemHtml(occ, { closed: true })).join('')
      : miniEmpty('今天还没有关闭的记录'));

    this.root.querySelector('#planning-progress-count').textContent = `${board.progress.length}`;
    this.root.querySelector('#planning-attention-count').textContent = `${board.attention.length}`;
    this.root.querySelector('#planning-done-count').textContent = `${board.done.length}`;
    // 超时也算剩余。周期结算产生的超时可能显示在「已完成」分区。
    const remaining = new Set([...board.progress, ...board.attention, ...board.done]
      .filter(row => OPEN_STATUSES.includes(row.status) || row.status === 'timeout')
      .map(row => row.phase && row.round_key
        ? `round:${row.task_id}:${row.round_key}`
        : `occ:${row.id}`));
    setInlineStat(this.root.querySelector('#planning-remaining-count'), `剩余${remaining.size}项`);

    const banner = this.root.querySelector('#planning-alarm-banner');
    if (board.recompute?.pending && board.recompute.enabled !== false) {
      banner.innerHTML = `
        <div class="plan-alarm-bar">
          ${icon('clock')}
          <div>列表有变化，等待自动重算（约 ${board.recompute.wait_minutes ?? '?'} 分钟后执行）。手动「重新计算时间」可立即执行。</div>
        </div>`;
    } else {
      banner.innerHTML = '';
    }

    if (this.selected?.kind === 'occ' && this.activeTab === 'today') {
      const occ = this.findOccurrence(this.selected.id);
      if (occ) this.showOccurrenceDetail(occ, { preserveInputs: true });
    }
    this.attachDragHandlers();
  },

  findOccurrence(id) {
    if (this.activeTab === 'all') {
      const visible = this.occurrences.find(occurrence => occurrence.id === id);
      if (visible) return visible;
      if (this.reads?.needsRead('today')) return null;
    }
    const b = this.board;
    if (!b) return null;
    for (const key of ['progress', 'attention', 'done']) {
      const found = b[key].find((occ) => occ.id === id);
      if (found) return found;
    }
    return null;
  },

  renderTasks() {
    // 全部待办不展示已删除/停用的定义；暂停刷新但仍启用的任务继续显示。
    this.tasks = this.tasks.filter(task => task.is_active !== false);
    if (this.activeTab === 'all' && this.selected?.kind === 'task'
        && !this.tasks.some(task => task.id === this.selected.id)) this.clearSelection();
    const host = this.root.querySelector('#planning-tasks');
    this.root.querySelector('#planning-tasks-count').textContent = `${this.tasks.length}`;
    if (!this.tasks.length) {
      host.innerHTML = empty('还没有任务定义', '点击「新建待办」创建');
      return;
    }
    this.renderPaperList(host, this.tasks.map((task) => `
      <div class="plan-item ${task.is_active ? '' : 'is-closed'}" data-task="${task.id}" role="button" tabindex="0">
        <div class="plan-item-main">
          <div class="plan-item-title">${esc(task.content)}</div>
          <div class="plan-item-meta">
            <span>${taskTypeSummary(task)}</span>
            ${task.estimated_minutes ? `<span>预估耗时 ${task.estimated_minutes}m</span>` : ''}
            ${(task.window_start_tod || task.window_end_tod) ? `<span>时段 ${task.window_start_tod || '无'}～${task.window_end_tod || '无'}</span>` : ''}
            ${task.is_hollow ? '<span>中空待办</span>' : ''}
            ${task.next_due ? `<span>下次到期 ${fmtDue(task.next_due)}</span>` : ''}
            ${task.timer_minutes ? `<span>计时器 ${task.timer_minutes}m</span>` : ''}
          </div>
        </div>
        <div class="plan-item-side"><div class="tag-row">
          ${tag(esc(TASK_TYPE_LABELS[task.task_type] || task.task_type), 'gold')}
          ${(task.window_start_tod || task.window_end_tod) ? tag('时段', 'slate') : ''}
          ${task.is_fixed ? tag('固定', 'slate') : ''}
          ${task.alarm_start || task.alarm_end ? tag('闹钟', 'plum') : ''}
          ${task.is_active ? '' : tag('已删除', 'red')}
          <button type="button" class="btn btn-secondary btn-sm" data-qq-reminder="${task.id}">QQ提醒</button>
        </div></div>
      </div>`).join(''));
    if (this.activeTab === 'all' && this.selected?.kind === 'task') {
      const task = this.tasks.find((t) => t.id === this.selected.id);
      if (task) this.showTaskDetail(task);
    }
  },

  renderOccurrences() {
    // 历史仍在服务端保留；已删除任务的实例也从全部待办排除。
    this.occurrences = this.occurrences.filter(occ => occ.task_is_active !== false);
    if (this.activeTab === 'all' && this.selected?.kind === 'occ'
        && !this.occurrences.some(occ => occ.id === this.selected.id)) this.clearSelection();
    const host = this.root.querySelector('#planning-occurrences');
    this.root.querySelector('#planning-occ-count').textContent = `${this.occurrences.length}`;
    if (!this.occurrences.length) {
      host.innerHTML = empty('没有符合筛选条件的出现记录');
      return;
    }
    this.renderPaperList(host, this.occurrences.map((occ) => `
      <div class="plan-item ${CLOSED_STATUSES.includes(occ.status) ? 'is-closed' : ''}"
           data-occ-all="${occ.id}" role="button" tabindex="0">
        <div class="plan-item-main">
          <div class="plan-item-title">${esc(occ.content)}</div>
          <div class="plan-item-meta">
            <span>${esc(occ.schedule_date || occ.for_date)}</span>
            <span>${this.itemMeta(occ)}</span>
          </div>
        </div>
        <div class="plan-item-side"><div class="tag-row">
          <button type="button" class="btn btn-secondary btn-sm" data-qq-reminder="${occ.task_id}">QQ提醒</button>
          ${tag(esc(TASK_TYPE_LABELS[occ.task_type] || ''), 'gold')}
          ${this.itemBadges(occ)}
        </div></div>
      </div>`).join(''));
    if (this.activeTab === 'all' && this.selected?.kind === 'occ') {
      const occ = this.occurrences.find((o) => o.id === this.selected.id);
      if (occ) this.showOccurrenceDetail(occ, { preserveInputs: true });
    }
  },

  /* ---------- 详情栏 ---------- */

  clearSelection() {
    this.detailEdit?.detach();
    this.memo?.cancelReader();
    this.reminders?.clearSelection();
    this.selected = null;
    this.root?.querySelectorAll('.plan-item.selected').forEach((el) => el.classList.remove('selected'));
    this.detail?.reset();
  },

  selectionIsCurrent(owner) {
    return !!owner && !!this.root && this.reads === owner.reads
      && this.selected === owner.selected && this.activeTab === owner.tab;
  },

  select(kind, id) {
    if (this.selected?.kind === kind && this.selected.id === id && this.detailEdit?.isActive(kind, id)) return;
    this.detailEdit?.detach();
    this.selected = { kind, id };
    this.root.querySelectorAll('.plan-item').forEach((el) => el.classList.remove('selected'));
    if (kind === 'occ') {
      const occ = this.findOccurrence(id) || this.occurrences.find((o) => o.id === id);
      if (occ) this.showOccurrenceDetail(occ);
    } else {
      const task = this.tasks.find((t) => t.id === id);
      if (task) this.showTaskDetail(task);
    }
  },

  async showOccurrenceDetail(occ, { preserveInputs = false } = {}) {
    if (!this.detail || this.selected?.kind !== 'occ' || this.selected.id !== occ.id
        || !['today', 'all'].includes(this.activeTab)) return;
    if (this.detailEdit?.isActive('occ', occ.id)) return;
    this.markSelected(`[data-occ="${occ.id}"], [data-occ-all="${occ.id}"]`);
    const title = occ.task_is_active && !(occ.task_type === 'once' && isClosedOcc(occ))
      ? `<button class="plan-title-edit copyable-text" data-act="task-detail-edit" data-id="${occ.task_id}" aria-label="编辑待办名称">${esc(occ.content)}${icon('edit')}</button>`
      : `<span class="copyable-text">${esc(occ.content)}</span>`;
    const badges = `<div class="tag-row">${tag(esc(TASK_TYPE_LABELS[occ.task_type] || ''), 'gold')}${this.itemBadges(occ)}</div>`;
    const editable = occ.task_is_active && !(occ.task_type === 'once' && isClosedOcc(occ));
    const facts = `
      <section class="plan-detail-section" aria-label="时间安排">
        ${detailHeading('时间安排', 'clock')}
        <div class="plan-detail-times">
          <div class="plan-detail-time" data-act="occ-edit-estimate" data-id="${occ.id}"><span class="plan-detail-duration-label"><span>${icon('clock')}预估时间</span>${detailField(occ.task_id, 'duration', `${occ.estimated_minutes ?? '-'}m`, editable, true)}</span><strong><button type="button" class="plan-time-edit" data-act="occ-edit-estimate" data-id="${occ.id}" aria-label="修改预估时间">${occ.is_parked ? '已沉底 · 暂不排程' : occ.time_updating ? '更新中…' : detailRange(occ.est_start, occ.est_end)}</button></strong></div>
          <div class="plan-detail-time" data-act="occ-backfill" data-id="${occ.id}"><span>${icon('clock')}实际时间</span><strong><button type="button" class="plan-time-edit" data-act="occ-backfill" data-id="${occ.id}" aria-label="修改实际时间">${detailRange(occ.actual_start, occ.actual_end)}</button></strong></div>
        </div>
        ${(editable || occ.window_start_at || occ.window_end_at) ? `<div class="kv"><span class="k">可安排时段</span>${detailField(occ.task_id, 'window', [
          occ.window_start_at ? `不早于 ${fmtClock(occ.window_start_at)}` : '',
          occ.window_end_at ? `最晚完成 ${fmtClock(occ.window_end_at)}` : '',
        ].filter(Boolean).join('，') || '未设置', editable)}</div>` : ''}
        ${occ.is_limited ? `<div class="kv"><span class="k">限时截止</span><span class="v">${fmtClock(occ.deadline_at)}</span></div>` : ''}
        ${occ.partial_note ? `<div class="kv kv-block"><div class="k">部分完成备注：</div><div class="v copyable-text">${esc(occ.partial_note)}</div></div>` : ''}
        ${occ.partial_at ? `<div class="kv"><span class="k">部分完成时间</span><span class="v">${fmtDue(occ.partial_at)}</span></div>` : ''}
      </section>
`;
    const state = `
        ${this.conflictById?.get(occ.id) ? `<div class="kv kv-block"><span class="k">排程冲突</span><span class="v">${esc(this.conflictById.get(occ.id).reason)}</span></div>` : ''}
        ${detailNote(occ.task_id, occ.note, !OPEN_STATUSES.includes(occ.status))}`;
    const actions = this.occurrenceActions(occ);
    const factsHost = this.detail.body.querySelector(`[data-occ-readonly="${occ.id}"]`);
    if (preserveInputs && factsHost) {
      // Update facts in place. Input identity, focus, selection and drawer state survive.
      const update = (el, html) => { if (el && el.innerHTML !== html) el.innerHTML = html; };
      update(factsHost, facts);
      if (!this.detail.body.querySelector('[data-note-editor]')) {
        update(this.detail.body.querySelector('[data-occ-state]'), state);
      }
      update(this.detail.el?.querySelector('.detail-title'), title);
      update(this.detail.el?.querySelector('.detail-badges'), badges);
      update(this.detail.foot, actions);
      for (const [selector, value] of [
        ['[data-alarm-start]', !!occ.alarm_start], ['[data-alarm-end]', !!occ.alarm_end],
        ['[data-timer-input]', String(occ.timer_minutes ?? '')],
      ]) {
        const input = this.detail.body.querySelector(selector);
        const checkbox = input.type === 'checkbox';
        const dirty = checkbox ? input.checked !== input.defaultChecked : input.value !== input.defaultValue;
        if (dirty || document.activeElement === input) continue;
        if (checkbox) { input.checked = value; input.defaultChecked = value; }
        else { input.value = value; input.defaultValue = value; }
      }
      this.readTaskGoalDetail(occ.task_id, occ.id);
      return;
    }
    this.detail.render({ title, badges, actions, html: `<div data-detail-edit-slot></div>
      <div data-occ-readonly="${occ.id}">${facts}</div>
        <section class="plan-detail-section plan-detail-reminders" aria-label="提醒"><div class="plan-alarm-controls">
          <div class="tag-row" data-alarm-controls data-task-id="${occ.task_id}">
            <label class="inline"><input type="checkbox" data-alarm-start ${occ.alarm_start ? 'checked' : ''}> 开始闹钟</label>
            <label class="inline"><input type="checkbox" data-alarm-end ${occ.alarm_end ? 'checked' : ''}> 结束闹钟</label>
            <label class="plan-detail-timer"><span>计时器</span><input type="text" data-timer-input aria-label="计时器" placeholder="计时器，如 1h30m" value="${esc(occ.timer_minutes ?? '')}"></label>
            <div data-detail-save-slot><button class="btn btn-secondary btn-sm" data-act="occ-save-alarm" data-id="${occ.id}">${icon('check')}保存</button></div>
          </div>
        </div></section>
      <section class="plan-detail-section plan-detail-state"><div data-occ-state>${state}</div><div data-task-goal-detail hidden></div></section>` });
    this.readTaskGoalDetail(occ.task_id, occ.id);
  },

  async saveOccurrenceAlarm(occId) {
    const occ = this.findOccurrence(occId) || this.occurrences.find(row => row.id === occId);
    if (occ) await this.detailEdit.saveCurrent(occ.task_id, occ);
  },

  occurrenceActions(occ) {
    const btn = (act, label, icon_name = 'check', cls = 'btn-secondary') =>
      `<button class="btn ${cls} btn-sm" data-act="occ-${act}" data-id="${occ.id}">${icon(icon_name)}${label}</button>`;
    const primary = [];
    const adjustments = [];
    const splits = [];
    let parking = '';
    const danger = [];
    if (occ.status === 'pending') {
      primary.push(btn('start', '开始', 'check', 'btn-primary'));
      primary.push(btn('complete', '已完成'));
    }
    if (occ.status === 'in_progress') {
      primary.push(btn('finish', '结束', 'check', 'btn-primary'));
      primary.push(btn('complete', '已完成'));
    }
    if (occ.status === 'partial') {
      // Final completion stays ahead of adjustments in the operation group.
      primary.push(btn('finish', '已全部完成', 'check', 'btn-primary'));
    }
    if (OPEN_STATUSES.includes(occ.status)) {
      // 部分完成 = 记录一次部分完成事实，实例保持开放、可继续处理
      primary.push(btn('partial', occ.status === 'partial' ? '更新部分完成说明' : '部分完成', 'clock'));
      adjustments.push(btn('defer', '延后', 'clock'));
      adjustments.push(btn('discard-this', '此次不执行'));
      adjustments.push(btn('edit-time', '调整时段', 'edit'));
      const rows = [...(this.board?.progress || []), ...(this.board?.done || []),
        ...(this.board?.attention || []), ...this.occurrences];
      const round = occ.phase ? [...new Map(rows.filter(r => r.task_id === occ.task_id
        && r.round_key === occ.round_key && r.phase_group === occ.phase_group).map(r => [r.id, r])).values()] : [occ];
      if ((!occ.phase || round.length === 2) && round.every(r => ['pending', 'deferred'].includes(r.status)
        && !['actual_start', 'actual_end', 'partial_at', 'handled_at', 'closed_at'].some(k => r[k]))) {
        parking = btn('park', occ.is_parked ? '恢复排程' : '沉底', 'sort');
      }
      splits.push(btn('spawn-remaining', '剩余另建待办', 'plus'));
      splits.push(btn('split', '拆分待办', 'layers'));
      if (parking) splits.push(parking);
      danger.push(btn('discard', '删除待办', 'trash', 'btn-danger-line'));
    }
    if (occ.status === 'timeout') {
      // 超时实例不复活：重新安排 = 保留超时历史 + 新建单次待办
      primary.push(btn('reschedule-timeout', '重新安排', 'clock', 'btn-primary'));
      adjustments.push(btn('discard-this', '此次不执行'));
      danger.push(btn('discard', '删除待办', 'trash', 'btn-danger-line'));
    }
    return [
      primary.length || adjustments.length || splits.length || danger.length ? detailHeading('操作', 'grid') : '',
      primary.length ? `<div class="plan-detail-actions plan-detail-actions-primary" role="group" aria-label="执行操作">${primary.join('')}</div>` : '',
      adjustments.length ? `<div class="plan-detail-actions" role="group" aria-label="调整待办">${adjustments.join('')}</div>` : '',
      splits.length ? `<div class="plan-detail-actions plan-detail-actions-split${parking ? ' has-parking' : ''}" role="group" aria-label="拆分与续办">${splits.join('')}</div>` : '',
      danger.length ? `<div class="plan-detail-actions plan-detail-actions-danger" role="group" aria-label="删除操作">${danger.join('')}</div>` : '',
    ].join('');
  },

  async showTaskDetail(task) {
    if (!this.detail || this.activeTab !== 'all' || this.selected?.kind !== 'task'
        || this.selected.id !== task.id) return;
    if (this.detailEdit?.isActive('task', task.id)) return;
    if (this.noteInline?.isActive() && this.noteInline.root.dataset.id === String(task.id)) return;
    this.markSelected(`[data-task="${task.id}"]`);
    const parts = [];
    let earlyHint = '';
    if (task.is_active && !task.is_hollow
        && ['interval', 'weekly', 'monthly'].includes(task.task_type)) {
      // 中空待办的提前处理由完整轮次承载，提前完成按钮必然 409——隐藏不适用入口
      earlyHint = task.refresh_mode === 'after_completion'
        ? '提前完成：记录本次完成，并从现在重新计算下一次刷新时间'
        : '提前完成：记录本次额外完成，不影响后续固定刷新';
      parts.push(`<button class="btn btn-primary btn-sm" data-act="task-early" data-id="${task.id}" aria-describedby="plan-task-early-note">${icon('check')}提前完成</button>`);
    }
    // 暂停刷新 = 只阻止未来周期轮次生成（需求 24）：任务、规则、当前实例、
    // 历史事实与固定时间轴都不动；refresh_enabled 缺失视为开启（与后端一致）
    if (task.is_active && PAUSABLE_TYPES.includes(task.task_type)) {
      const paused = task.refresh_enabled === false;
      parts.push(`<button class="btn btn-secondary btn-sm" data-act="${paused ? 'task-resume-refresh' : 'task-pause-refresh'}" data-id="${task.id}">${icon(paused ? 'refresh' : 'clock')}${paused ? '恢复刷新' : '暂停刷新'}</button>`);
    }
    parts.push(`<button class="btn btn-secondary btn-sm" data-act="task-edit" data-id="${task.id}">${icon('edit')}重复规则与中空配置</button>`);
    if (task.is_active) {
      parts.push(`<button class="btn btn-danger-line btn-sm" data-act="task-discard" data-id="${task.id}">${icon('trash')}删除待办</button>`);
    } else if (task.deleted_at) {
      // §25（2026-10-07）：已删除的待办不提供恢复入口（后端同样拒绝）；
      // 有执行事实者的历史仍可在列表与出现记录中查看。
      parts.push(`<span class="muted text-sm">已删除</span>`);
    } else if (task.request_state === 'superseded') {
      // H2/I6：被取代的重排请求为终态，不提供重新启用入口
      parts.push(`<span class="muted text-sm">已被取代的重排请求</span>`);
    } else {
      parts.push(`<button class="btn btn-secondary btn-sm" data-act="task-enable" data-id="${task.id}">${icon('refresh')}重新启用</button>`);
    }
    this.detail.render({
      title: task.is_active ? `<button class="plan-title-edit copyable-text" data-act="task-detail-edit" data-id="${task.id}" aria-label="编辑待办名称">${esc(task.content)}${icon('edit')}</button>` : `<span class="copyable-text">${esc(task.content)}</span>`,
      badges: `<div class="tag-row">${tag(esc(TASK_TYPE_LABELS[task.task_type] || ''), 'gold')}${task.refresh_enabled === false && task.is_active ? tag('刷新已暂停', 'slate') : ''}${task.is_active ? '' : tag('已删除', 'red')}</div>`,
      html: `<div data-detail-edit-slot></div>
      <section class="plan-detail-section" aria-label="重复与刷新">
        ${detailHeading('重复与刷新', 'calendar')}
        <div class="kv"><span class="k">重复规则</span><span class="v">${esc(taskTypeSummary(task))}</span></div>
        ${earlyHint ? `<p class="field-hint" id="plan-task-early-note">${esc(earlyHint)}</p>` : ''}
        ${task.task_type === 'interval' && task.refresh_mode === 'after_completion'
          ? `<div class="kv"><span class="k">刷新间隔</span><span class="v">${esc(formatIntervalMinutes(task.after_completion_minutes))}（完成后起算，精确到分钟）</span></div>` : ''}
        ${task.deleted_at ? `<div class="kv"><span class="k">删除时间</span><span class="v">${fmtDue(task.deleted_at)}</span></div>` : ''}
      </section>
      <section class="plan-detail-section" aria-label="时间安排">
        ${detailHeading('时间安排', 'clock')}
        <div class="kv"><span class="k">可安排时段</span>${detailField(task.id, 'window', (task.window_start_tod || task.window_end_tod)
          ? `${esc(task.window_start_tod || '无')} ～ ${esc(task.window_end_tod || '无')}${(task.window_start_tod && task.window_end_tod && task.window_end_tod < task.window_start_tod) ? '（结束在次日）' : ''}`
          : '未设置（正常自动排程）', task.is_active)}</div>
        <div class="kv"><span class="k">预估耗时</span>${detailField(task.id, 'duration', task.is_hollow ? `开始 ${task.hollow_start_minutes}m · 结束 ${task.hollow_end_minutes}m` : `${task.estimated_minutes ?? '-'}m`, task.is_active)}</div>
        ${task.is_hollow ? `<div class="kv kv-block"><span class="k">中空待办</span><span class="v">
          开始：${esc(task.hollow_start_content || task.content)}（${task.hollow_start_minutes}m）
          → 中间 ${task.hollow_wait_minutes}m${task.hollow_wait_note ? `（${esc(task.hollow_wait_note)}）` : ''}
          → 结束：${esc(task.hollow_end_content || task.content)}（${task.hollow_end_minutes}m）</span></div>` : ''}
        ${task.is_limited ? `<div class="kv"><span class="k">限时截止</span><span class="v">${esc(task.deadline_tod)}${task.deadline_end_tod ? `～${esc(task.deadline_end_tod)}` : ''}</span></div>` : ''}
      </section>
      <section class="plan-detail-section" aria-label="提醒与周期">
        ${detailHeading('提醒与周期', 'bell')}
        <div class="kv"><span class="k">提醒</span><span class="v">${[
          task.alarm_start ? '开始闹钟' : '',
          task.alarm_end ? '结束闹钟' : '',
          task.timer_minutes ? `计时器 ${task.timer_minutes}m` : '',
        ].filter(Boolean).join('、') || '无'}</span></div>
        ${task.next_due ? `<div class="kv muted text-sm"><span class="k">下次到期</span><span class="v">${fmtDue(task.next_due)}</span></div>` : ''}
        <div class="kv muted text-sm"><span class="k">生成游标</span><span class="v">${esc(task.cursor_date || '-')}</span></div>
      </section><div data-detail-save-slot></div>${detailNote(task.id, task.note, !task.is_active)}<div data-task-goal-detail hidden></div>`,
      actions: `${detailHeading('操作', 'grid')}${parts.join('')}`,
    });
    this.readTaskGoalDetail(task.id);
  },

  async readTaskGoalDetail(taskId, occurrenceId = null) {
    const host = this.detail?.body.querySelector('[data-task-goal-detail]');
    if (!host) return;
    const requestId = String(Number(host.dataset.readId || 0) + 1);
    host.dataset.readId = requestId;
    const query = occurrenceId == null ? '' : `?occurrence_id=${occurrenceId}`;
    const current = () => host.isConnected && host.dataset.readId === requestId;
    try {
      const result = await gw(`/admin/api/planning/tasks/${taskId}/goal-detail${query}`, { signal: AbortSignal.timeout(10000) });
      if (!current()) return;
      host.hidden = !result?.detail;
      const html = result?.detail ? `<details class="plan-goal-detail-note" open><summary>目标详情</summary><p class="goal-description-text copyable-text">${esc(result.detail)}</p></details>` : '';
      if (host.querySelector('details p')?.textContent !== result?.detail || host.dataset.error) {
        delete host.dataset.error;
        host.innerHTML = html;
      }
    } catch (error) {
      if (!current() || host.querySelector('details') || error.status === 404) return;
      host.dataset.error = '1'; host.hidden = false;
      host.innerHTML = '<p class="muted text-sm">目标详情读取失败。<button type="button" class="btn btn-quiet btn-sm">重试</button></p>';
      host.querySelector('button').onclick = () => this.readTaskGoalDetail(taskId, occurrenceId);
    }
  },

  markSelected(selector) {
    this.root.querySelectorAll('.plan-item').forEach((el) => el.classList.remove('selected'));
    const el = this.root.querySelector(selector);
    if (el) el.classList.add('selected');
  },

  /* ---------- 排列模式（指针拖拽） ---------- */

  syncOccurrencesFromBoard(previousBoard) {
    if (!this.root || !this.occurrences.length) return;
    const occurrences = mergeOccurrencesFromBoard(this.occurrences, this.board, previousBoard);
    if (occurrences !== this.occurrences) {
      this.occurrences = occurrences;
      this.renderOccurrences();
    } else if (this.activeTab === 'all' && this.selected?.kind === 'occ') {
      const occ = occurrences.find((item) => item.id === this.selected.id);
      if (occ) this.showOccurrenceDetail(occ, { preserveInputs: true });
    }
  },

  async orderSaved(ids, result, receipt) {
    const current = receipt?.revision === this.orderRevision
      && receipt.attempt > this.lastOrderAttempt && !result?.replayed;
    if (current) {
      const board = mergeOrderReceipt(this.board, ids, result, receipt.board, this.lastOrderBoard);
      this.lastOrderAttempt = receipt.attempt;
      if (board && board !== this.board) {
        this.board = board;
        this.lastOrderBoard = board;
        this.pendingOrder = { revision: receipt.revision, attempt: receipt.attempt, board };
      }
      this.syncOccurrencesFromBoard(receipt.board);
    }
    const reads = this.reads;
    if (!reads || !this.root) return;
    reads.invalidate();
    if (this.board) reads.seed('today');
    if (!this.reorderMode) this.renderBoard();
    // Visible all-tab records must read after the commit too. The immediate
    // cache merge remains displayed if these reads are slow or fail.
    const names = [...new Set(['today', ...this.visibleLists()])];
    const load = { today: () => this.loadToday({ fresh: true }),
      tasks: () => this.loadTasks({ fresh: true }),
      occurrences: () => this.loadOccurrences({ fresh: true }) };
    const outcomes = await Promise.all(names.map((name) => load[name]()));
    if (this.reads !== reads || !this.root || outcomes.every(Boolean) || !current
        || receipt.revision !== this.orderRevision || receipt.attempt !== this.lastOrderAttempt) return;
    this.savedRefresh = { names, message: result?.schedule_applied
      ? '顺序和预估时间已保存，列表同步失败' : '顺序已保存，列表更新失败' };
    this.renderReadFeedback();
  },

  enterReorder() {
    return this.sort.enterReorder();
  },

  exitReorder() {
    return this.sort.exitReorder();
  },

  async confirmReorder() {
    return this.sort.confirmReorder();
  },

  async cancelReorder() {
    return this.sort.cancelReorder();
  },

  attachDragHandlers() {
    return this.sort.attachDragHandlers();
  },

  startDrag(e, item) {
    return this.sort.startDrag(e, item);
  },

  /* ---------- 动作 ---------- */

  async runRecompute() {
    const mountedReads = this.reads;
    try {
      const result = await gw('/admin/api/planning/recompute', { method: 'POST' });
      this.planningChanged(['today', 'occurrences']);
      if (result.conflicts?.length) {
        // 冲突 = 本轮整体未生效（既有 est 保留）：三要素逐条呈现
        if (this.root && this.reads === mountedReads) this.showConflictsModal(result.conflicts, result.updated);
        else toast('重算存在排程冲突，既有时间保持不变', 'warn');
      } else {
        toast(`已重新计算，更新了 ${result.updated} 项待办时间`);
      }
      if (!this.root) return;
      if (this.reads === mountedReads) this.applyCommittedReceipt(result);
      this.reconcileCommitted('时间已重新计算，列表更新失败', { onlyInvalid: true });
    } catch (error) {
      toast(`重算失败：${error.message}`, 'err');
    }
  },

  showConflictsModal(conflicts, updated) {
    const contentOf = (c) => {
      const occ = this.findOccurrence(c.occurrence_id);
      return occ?.content || `待办 #${c.occurrence_id}`;
    };
    const { root, close } = modal({
      title: '排程冲突',
      body: `
        <p class="muted text-sm">本轮重算整体未保存（已更新 ${updated ?? 0} 项，既有时间保持不变）：以下待办无法同时满足列表顺序与硬约束。请调整顺序或时段后重试。</p>
        ${conflicts.map((c) => `
          <div class="kv kv-block"><span class="k">${esc(contentOf(c))}${c.phase ? `（${c.phase === 'start' ? '开始阶段' : '结束阶段'}）` : ''}</span>
          <span class="v">${esc(c.reason)}</span></div>`).join('')}`,
      footer: `<button class="btn btn-primary" data-cancel>知道了</button>`,
    });
    root.querySelector('[data-cancel]').onclick = close;
  },

  /* 完成耗时手填（2026-10-01 确认，§12.3）：点「完成」/「结束」弹出实际
     耗时输入框——h / m / s 后缀（无后缀默认分钟，可组合如 1h1m1s），
     可留空（留空不是错误，展示回退预估并标注预估）。原始文本交给后端
     权威解析，前端不做二次口径判断。 */
  askCompleteDuration(id, post) {
    return this.dialogs.askCompleteDuration(id, post);
  },

  async occurrenceAction(act, id) {
    if (act === 'edit-estimate' || act === 'backfill') {
      const occ = this.findOccurrence(id) || this.occurrences.find(row => row.id === id);
      if (!occ) return;
      if (this.detailEdit.isBlocked(occ.task_id)) { toast('请先等待或核实当前保存结果', 'warn'); return; }
      const owner = { selected: this.selected, reads: this.reads, tab: this.activeTab };
      if (!await this.detailEdit.finish() || !this.selectionIsCurrent(owner)) return;
      this.showOccurrenceDetail(this.findOccurrence(id) || this.occurrences.find(row => row.id === id) || occ);
      return act === 'edit-estimate' ? this.dialogs.askEstimateTime(id) : this.dialogs.askBackfill(id);
    }
    if (act === 'edit-detail' || act === 'park') {
      const occ = this.findOccurrence(id) || this.occurrences.find(r => r.id === id);
      if (occ) return act === 'park' ? this.detailEdit.park(occ) : this.detailEdit.open(occ.task_id, occ);
      return;
    }
    const reads = this.reads;
    const post = async (path, body) => {
      const result = path === '/start' || path === '/finish'
        ? await sendOccurrenceCommand(id, path === '/start' ? 'in_progress' : 'completed', body || {})
        : await gw(`/admin/api/planning/occurrences/${id}${path}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
        });
      this.planningChanged();
      if (this.reads === reads && this.root) this.applyCommittedReceipt(result);
      return result;
    };
    try {
      if (act === 'start') {
        const actionRoot = this.root;
        await post('/start');
        if (this.root === actionRoot && this.activeTab === 'today') this.switchSection('progress');
      }
      else if (act === 'finish' || act === 'complete') return this.askCompleteDuration(id, post);
      else if (act === 'partial') return this.askPartial(id);
      else if (act === 'defer') return this.askNewTime(id, 'deferred', '延后到什么时间？');
      else if (act === 'reschedule-timeout') return this.askRescheduleTimeout(id);
      else if (act === 'reschedule') return this.askNewTime(id, 'pending', '重新安排到什么时间？');
      else if (act === 'save-alarm') return this.saveOccurrenceAlarm(id);
      else if (act === 'discard-this') {
        if (!(await confirm('确认「此次不执行」？只关闭这一次出现，不影响后续刷新。', { danger: false }))) return;
        await post('/status', { status: 'discarded_this' });
      } else if (act === 'discard') {
        // §25（2026-10-07）：实例入口的「删除待办」与任务入口同一删除事务
        // （按执行事实保留历史或物理删除）；响应携带删除结果。
        if (!(await confirm('确认删除？该待办后续不再自动出现。有完成记录的待办会保留全部历史。'))) return;
        const result = await post('/status', { status: 'discarded' });
        toast(result?.history_preserved === false
          ? '待办已删除：从未有过完成记录，相关业务记录已清除'
          : '待办已删除：完成历史已保留');
      } else if (act === 'edit-time') return this.askEditTime(id);
      else if (act === 'split') return this.askSplit(id);
      else if (act === 'spawn-remaining') return this.askRemaining(id);
      toast('已更新');
      if (!this.root) return;
      this.reads?.invalidate();
      this.reconcileCommitted();
    } catch (error) {
      toast(`操作失败：${error.message}`, 'err');
    }
  },

  async taskAction(act, id, el = null) {
    if (act === 'detail-edit') {
      const occ = this.selected?.kind === 'occ'
        ? this.findOccurrence(this.selected.id) || this.occurrences.find(r => r.id === this.selected.id) : null;
      if (occ && occ.task_id !== id) return;
      if (!occ && (this.selected?.kind !== 'task' || this.selected.id !== id)) return;
      return this.detailEdit.open(id, occ, el?.dataset.field || 'name');
    }
    if (act === 'note') return this.openNoteForSelection(id);
    const owner = { selected: this.selected, reads: this.reads, tab: this.activeTab };
    let receipt;
    try {
      if (act === 'early') {
        const task = this.tasks.find((t) => t.id === id);
        const result = await gw(`/admin/api/planning/tasks/${id}/complete-early`, {
          method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
        });
        // 30 分钟防重复窗口（后端权威）：命中时本次不新增完成记录，提示
        // 距上次完成多久、还剩多久可再次提前完成；字段全部来自服务端
        // 持久化完成事实，前端不依赖客户端时钟判断重复
        if (result && result.duplicate_within_window) {
          const elapsedMin = Math.max(1, Math.round((result.elapsed_seconds || 0) / 60));
          const remainMin = Math.max(1, Math.round((result.retry_after_seconds || 0) / 60));
          toast(`你在约 ${elapsedMin} 分钟前刚完成过这个待办，本次操作不会重复记录；约 ${remainMin} 分钟后可再次提前完成`, 'warn');
        } else {
          // 固定刷新型只记录额外完成，时间轴不动；处理后刷新型才重置基准
          toast(task && task.refresh_mode === 'after_completion'
            ? '已记录本次完成，下一次将从现在重新计算'
            : '已记录本次额外完成，后续固定刷新不受影响');
        }
      } else if (act === 'edit') {
        const task = this.tasks.find((t) => t.id === id);
        if (task) this.openTaskForm(task);
        return;
      } else if (act === 'discard') {
        // §25（2026-10-07）：删除按执行事实分流——有完成 / 部分完成 /
        // 中空阶段完成事实者保留全部历史；从无事实者真实删除任务与相关
        // 业务实例。确认文案与响应 toast 表达两种结果。
        if (!(await confirm('删除整个待办？后续不再刷新。有完成记录的待办会保留全部历史；从未完成过的待办将连同相关记录一起清除。'))) return;
        const result = await gw(`/admin/api/planning/tasks/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_active: false }),
        });
        toast(result?.history_preserved === false
          ? '待办已删除：从未有过完成记录，相关业务记录已清除'
          : '待办已删除：完成历史已保留，可继续在历史中查看');
      } else if (act === 'enable') {
        receipt = await gw(`/admin/api/planning/tasks/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_active: true }),
        });
        toast('任务已重新启用');
      } else if (act === 'pause-refresh' || act === 'resume-refresh') {
        // 暂停刷新 ≠ 删除待办 / 此次不执行 / 完成：只写 refresh_enabled，
        // 任务定义、周期规则、当前实例与历史事实全部保持原样（需求 24）
        const resuming = act === 'resume-refresh';
        if (!resuming && !(await confirm(
          '暂停后不会继续生成新的周期待办，当前已经生成的待办不会受到影响。之后可以随时恢复。',
          { title: '暂停刷新', okText: '暂停刷新', cancelText: '取消', danger: false },
        ))) return;
        if (el) el.disabled = true;  // in-flight guard：请求期间防连续点击重复 PATCH
        try {
          receipt = await gw(`/admin/api/planning/tasks/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_enabled: resuming }),
          });
          toast(resuming ? '已恢复刷新' : '已暂停刷新');
        } finally {
          if (el) el.disabled = false;
        }
      }
      this.planningChanged();
      if (!this.root) return;
      if (this.reads !== owner.reads) { this.reconcileCommitted(); return; }
      this.reads?.invalidate();
      this.applyCommittedReceipt(receipt);
      this.reconcileCommitted();
      if (act === 'pause-refresh' || act === 'resume-refresh') {
        // 按钮状态只来自服务端持久化数据，刷新页面后同样正确（需求 24H）
        const fresh = this.tasks.find((t) => t.id === id);
        if (fresh && this.selectionIsCurrent(owner)) this.showTaskDetail(fresh);
      }
    } catch (error) {
      toast(`操作失败：${error.message}`, 'err');
    }
  },

  askPartial(id) {
    return this.dialogs.askPartial(id);
  },

  async askRescheduleTimeout(id) {
    return this.dialogs.askRescheduleTimeout(id);
  },

  askNewTime(id, targetStatus, title) {
    return this.dialogs.askNewTime(id, targetStatus, title);
  },

  askEditTime(id) {
    return this.dialogs.askEditTime(id);
  },

  askBackfill(id) {
    return this.dialogs.askBackfill(id);
  },

  askSplit(id) {
    return this.dialogs.askSplit(id);
  },

  askRemaining(occ) {
    return this.dialogs.askRemaining(occ);
  },

  clearFilters() {
    this.filters = { task_type: '', status: '', schedule_date: '' };
    this.root.querySelector('#planning-filter-type').value = '';
    this.root.querySelector('#planning-filter-status').value = '';
    const dateInput = this.root.querySelector('#planning-filter-date');
    if (dateInput._applyRetroValue) dateInput._applyRetroValue('', true);  // 静默清空，避免触发 input 再拉一次
    else dateInput.value = '';
    this.loadOccurrences();
  },

  /* ---------- 新建 / 编辑任务表单 ---------- */

  openNoteForSelection(taskId) {
    if (this.noteDialog?.root.isConnected) {
      this.noteDialog.root.focus();
      return;
    }
    const selected = this.selected;
    const occurrence = selected?.kind === 'occ'
      ? this.findOccurrence(selected.id) || this.occurrences.find(row => row.id === selected.id) : null;
    const task = selected?.kind === 'task' ? this.tasks.find(row => row.id === selected.id) : null;
    if ((occurrence?.task_id ?? task?.id) !== taskId) return;
    const readOnly = occurrence ? !OPEN_STATUSES.includes(occurrence.status) : !task.is_active;
    if (window.matchMedia('(min-width: 481px) and (max-width: 1100px)').matches) {
      if (readOnly) return;
      if (this.noteInline?.isActive()) { this.noteInline.focus(); return; }
      const root = this.detail.body.querySelector(`[data-act="task-note"][data-id="${taskId}"]`);
      if (!root) return;
      this.noteInline = editTaskNoteInline(root, { taskId, onSaved: () => this.taskSaved(true) });
      return;
    }
    this.noteDialog = openTaskNote({
      taskId, note: (occurrence || task).note, readOnly,
      // Refresh the currently mounted page, even if this dialog's page left.
      // Re-read authoritative data without applying an old response to a new draft.
      onSaved: () => this.taskSaved(true),
    });
  },

  openTaskForm(task, options = {}) {
    if (this.taskForm?.isSubmitting()) {
      toast(this.taskForm.editing ? '待办正在保存，请等待完成' : '待办正在创建，请等待完成', 'warn');
      return;
    }
    const owner = { reads: this.reads, revision: this.orderRevision };
    this.taskForm = openTaskForm(task, {
      occurrences: this.occurrences,
      initRetroFields: (scope, options) => this.initRetroFields(scope, options),
      onSaved: (result) => this.taskSaved(!!task?.id, result, owner),
      ...options,
    });
    return this.taskForm;
  },

  /* ---------- 事件委托（详情动作） ---------- */

  bindDetailActions(scope, mountedReads) {
    this.actionFeedback ||= createPlanningActions();
    scope.addEventListener('change', event => {
      if (this.reads !== mountedReads || !event.target.closest('[data-alarm-controls] input')) return;
      if (this.selected?.kind === 'occ') void this.saveOccurrenceAlarm(this.selected.id);
    });
    scope.addEventListener('click', async (e) => {
      if (this.reads !== mountedReads) return;
      if (e.target.closest('.plan-inline-durations, [data-edit-title], #pe-note')) return;
      const el = e.target.closest('[data-act]');
      if (!el || el.disabled) return;
      const act = el.dataset.act;
      const id = Number(el.dataset.id);
      const selection = window.getSelection?.();
      if (['task-note', 'task-detail-edit'].includes(act) && selection && !selection.isCollapsed && el.contains(selection.anchorNode)) return;
      if (!act.startsWith('occ-') && !act.startsWith('task-')) return;
      e.stopPropagation();
      const operation = async () => {
        if (el.closest('.detail-foot') && this.selected && this.detailEdit.isActive(this.selected.kind, this.selected.id)) {
          const owner = { selected: this.selected, reads: this.reads, tab: this.activeTab };
          if (!await this.detailEdit.finish() || !this.selectionIsCurrent(owner)) return;
        }
        return act.startsWith('occ-') ? this.occurrenceAction(act.slice(4), id) : this.taskAction(act.slice(5), id, el);
      };
      const labels = { 'occ-finish': '正在准备…', 'occ-complete': '正在准备…', 'occ-start': '正在开始…', 'occ-park': '正在更新排程…',
        'task-early': '正在记录完成…', 'task-pause-refresh': '正在暂停…',
        'task-resume-refresh': '正在恢复…', 'task-enable': '正在启用…' };
      try {
        if (labels[act]) await this.actionFeedback.run(`${act}:${id}`, { button: el, label: labels[act] }, operation);
        else await operation();
      } catch (error) {
        console.error({ location: 'planning.detailAction', action: act, id, stack: error.stack });
        toast(`操作未完成：${error.message}`, 'err');
      }
    });
    scope.addEventListener('keydown', event => {
      if (this.reads !== mountedReads) return;
      if (event.target.closest('textarea, input, button')) return;
      const note = event.target.closest('[data-act="task-note"], [data-act="task-detail-edit"]');
      if (!note || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      if (note.dataset.act === 'task-detail-edit') this.taskAction('detail-edit', Number(note.dataset.id), note);
      else this.openNoteForSelection(Number(note.dataset.id));
    });
  },

  handleItemClick(e) {
    const reminder = e.target.closest('[data-qq-reminder]');
    if (reminder) {
      e.preventDefault(); e.stopPropagation();
      const reads = this.reads;
      this.qqReminderClose?.();
      this.qqReminderClose = openQQReminders(Number(reminder.dataset.qqReminder), () => this.reads === reads && !!this.root);
      return;
    }
    if (e.target.closest('.plan-handle')) return;
    const occEl = e.target.closest('[data-occ]');
    if (occEl) { this.select('occ', Number(occEl.dataset.occ)); return; }
    const occAllEl = e.target.closest('[data-occ-all]');
    if (occAllEl) { this.select('occ', Number(occAllEl.dataset.occAll)); return; }
    const taskEl = e.target.closest('[data-task]');
    if (taskEl) this.select('task', Number(taskEl.dataset.task));
  },
};
