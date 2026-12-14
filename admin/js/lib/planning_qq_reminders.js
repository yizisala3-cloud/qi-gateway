import { gw } from '../api.js?v=20261029-qq-planning-r2';
import { modal, toast } from '../ui.js?v=20261029-qq-planning-r2';

export function openQQReminders(taskId, isCurrent = () => true) {
  const controller = new AbortController();
  const { root, close } = modal({
    title: 'QQ 待办提醒',
    body: `<div class="field"><label class="inline"><input type="checkbox" data-qq-start disabled> 开始提醒</label></div>
      <div class="field"><label class="inline"><input type="checkbox" data-qq-end disabled> 结束提醒</label></div>
      <p class="muted text-sm" data-help-note="QQ 待办提醒规则" data-help-anchor=".modal-head h3">设置会随此待办以后的轮次继承。系统预估到点提醒；你指定的时刻提前5分钟和到点提醒。通过配置页的“主动提醒”开关统一开启或关闭提醒。用户指定时间全天可发，系统预估遵守发送时段。</p>
      <p data-qq-feedback role="status">正在读取…</p>`,
    footer: '<button class="btn btn-secondary" data-qq-cancel>取消</button><button class="btn btn-primary" data-qq-save disabled>保存</button>',
  });
  const owns = () => root.isConnected && isCurrent();
  const path = `/admin/api/planning/tasks/${taskId}/qq-reminders`;
  const start = root.querySelector('[data-qq-start]'), end = root.querySelector('[data-qq-end]');
  const save = root.querySelector('[data-qq-save]'), feedback = root.querySelector('[data-qq-feedback]');
  let current = null, saving = false;
  const dispose = () => { controller.abort(); close(); };
  root.querySelector('[data-qq-cancel]').onclick = dispose;
  void gw(path, { signal: controller.signal }).then(result => {
    if (!owns()) return;
    if (typeof result.start !== 'boolean' || typeof result.end !== 'boolean' || !Number.isInteger(result.version)) throw new Error('提醒设置响应不完整');
    current = result;
    start.checked = result.start; end.checked = result.end;
    start.disabled = end.disabled = save.disabled = false;
    feedback.textContent = (result.delivery?.message ? `${result.delivery.message}。` : '')
      + (result.delivery?.next_at ? ` 下次跟进：${new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai', month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23' }).format(new Date(result.delivery.next_at))}（北京时间）。` : '');
  }).catch(error => {
    if (owns() && error.name !== 'AbortError') feedback.textContent = `读取失败：${error.message}。请关闭后重试。`;
  });
  save.onclick = async () => {
    if (!owns() || !current || saving) return;
    saving = true; start.disabled = end.disabled = save.disabled = true;
    try {
      const result = await gw(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start: start.checked, end: end.checked, version: current.version }) });
      if (!owns()) return;
      if (typeof result.start !== 'boolean' || typeof result.end !== 'boolean' || !Number.isInteger(result.version)) throw new Error('未收到完整保存结果，请重新打开核实');
      current = result; toast('QQ待办提醒已保存'); dispose();
    } catch (error) {
      if (owns()) {
        feedback.textContent = `保存结果需核实：${error.message}。请重新打开读取当前设置。`;
        // A lost receipt or version conflict must never be retried with a new
        // version while retaining stale checkbox values.
        current = null;
      }
    } finally { saving = false; }
  };
  return dispose;
}
