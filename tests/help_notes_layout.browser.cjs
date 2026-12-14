// Real browser layout and interaction checks against local synthetic preview data.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const output = path.resolve(process.argv[2] || 'codex/临时验证/说明图标右移-20261106');
const base = process.env.HELP_PREVIEW_URL || 'http://127.0.0.1:8768/admin/';
const results = [];
const problems = [];

async function inspect(page, name, screenshot = false) {
  const dialogs = page.locator('[role="dialog"][aria-modal="true"]:visible');
  const scope = await dialogs.count() ? dialogs.last() : page;
  await scope.locator('.help-note-toggle:visible').first().waitFor();
  const closed = await scope.locator('.help-note:not([open]) > .help-note-toggle:visible').count();
  const toggles = scope.locator('.help-note-toggle:visible');
  const count = await toggles.count();
  for (let i = 0; i < count; i++) {
    const toggle = toggles.nth(i);
    const label = await toggle.getAttribute('aria-label');
    const geometry = await toggle.evaluate(summary => {
      const details = summary.parentElement;
      const row = details.parentElement;
      const rect = summary.getBoundingClientRect();
      const range = document.createRange();
      const texts = [];
      const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const text = walk.currentNode;
        if (!text.textContent.trim() || text.parentElement.closest('.help-note, .tag, .char-count, .v')) continue;
        range.selectNodeContents(text);
        const box = range.getBoundingClientRect();
        if (box.width && box.height) texts.push({ x: box.x, right: box.right, y: box.y, bottom: box.bottom });
      }
      return { x: rect.x, y: rect.y, bottom: rect.bottom, texts, inLabel: !!summary.closest('label') };
    });
    assert.equal(geometry.inLabel, false, `${name}: ${label} inside a form label`);
    if (!geometry.texts.some(text => text.y < geometry.bottom && text.bottom > geometry.y && text.x < geometry.x)) {
      problems.push({ name, label, issue: 'icon does not share a line with its caption', geometry });
    }
    // Native keyboard activation must work, with the original help node intact.
    await toggle.focus();
    await page.keyboard.press('Enter');
    const expanded = await toggle.evaluate(summary => {
      const details = summary.parentElement;
      const content = [...details.querySelectorAll(':scope > .help-note-content')];
      const row = details.parentElement.getBoundingClientRect();
      const bounds = content.map(node => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, right: r.right, height: r.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
      });
      return { open: details.open, row: { x: row.x, right: row.right, width: row.width }, bounds };
    });
    assert.equal(expanded.open, true, `${name}: ${label} keyboard expansion`);
    for (const box of expanded.bounds) {
      if (box.height && (box.right > expanded.row.right + 1 || box.x < expanded.row.x - 1 || box.scrollWidth > box.clientWidth + 1)) {
        problems.push({ name, label, issue: 'expanded text overflows its row', expanded });
      }
      if (box.height && box.width < expanded.row.width - 2) {
        problems.push({ name, label, issue: 'expanded text does not use full row width', expanded });
      }
    }
    await page.keyboard.press('Enter');
    assert.equal(await toggle.evaluate(summary => summary.parentElement.open), false);
    const contentVisible = await toggle.evaluate(summary => [...summary.parentElement.querySelectorAll(':scope > .help-note-content')]
      .some(node => node.getBoundingClientRect().height > 0));
    assert.equal(contentVisible, false, `${name}: ${label} still reserves space when collapsed`);
  }
  if (screenshot) {
    await page.locator('.content, .modal-body, .detail-body').evaluateAll(nodes => nodes.forEach(node => { node.scrollTop = 0; }));
    await page.screenshot({ path: path.join(output, name + '-closed.png') });
    await toggles.evaluateAll(nodes => nodes.forEach(node => { node.parentElement.open = true; }));
    await page.screenshot({ path: path.join(output, name + '-open.png') });
    await toggles.evaluateAll(nodes => nodes.forEach(node => { node.parentElement.open = false; }));
  }
  const overflow = await page.locator('.modal-body:visible, .content:visible').evaluateAll(nodes =>
    nodes.map(node => ({ class: node.className, width: node.clientWidth, scroll: node.scrollWidth })).filter(node => node.scroll > node.width + 1));
  if (overflow.length) problems.push({ name, issue: 'horizontal overflow', overflow });
  results.push({ name, icons: count, closed });
  await fs.writeFile(path.join(output, 'layout-report.json'), JSON.stringify({ results, problems }, null, 2));
}

async function openTask(page, type = 'interval') {
  await page.evaluate(async type => {
    const { openTaskForm } = await import('/admin/js/lib/planning_task_form.js?v=20261029-qq-planning-r2');
    const planning = (await import('/admin/js/pages/planning.js?v=20261101-reminders-r17')).default;
    openTaskForm({ id: 101, task_type: type, content: '用来检查说明图标和长标题的待办', is_hollow: true }, {
      occurrences: [], initRetroFields: (...args) => planning.initRetroFields(...args), onSaved: async () => {},
    });
  }, type);
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    for (const width of [1440, 1315, 1024, 768, 560, 390, 320]) {
      const context = await browser.newContext({ viewport: { width, height: 955 }, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.on('pageerror', error => problems.push({ name: `${width}-runtime`, issue: error.stack }));
      await page.route('**/admin/api/eventide/body', route => route.fulfill({ json: {
        initialized: true, inject_enabled: true, cycle: { label: '平稳期' }, event: {}, fields: ['精力', '心情', '专注', '身体舒适度'].map((label, i) => ({
          key: `field-${i}`, label, value: 45 + i * 10, level: '中', description: '这是一段用于检查手机、平板和电脑展开排版的较长说明。指标随聊天推进，帮助观察当前身体状态，不提供手动调整。',
        })),
      } }));
      await page.route('**/admin/api/qqbot/settings', route => route.fulfill({ json: {
        enabled: false, proactive_enabled: false, configured: true, proactive_configured: true, running: false, writable: true,
        planning_enabled: true, planning_paused: false, planning_counter: { count: 3 },
        daily_limit: 30, timezone: 'Asia/Shanghai', active_start: '08:00', active_end: '24:00',
        proactive_evaluation: { available: true, fault_stopped: false, in_flight: false, failure_streak: 0, silent_streak: 0, fault_version: 1, next_check_at: 0 },
      } }));
      const goal = { id: 901, content: '阅读并整理笔记', target_value: 200, unit: '页', executed_count: 8, planned_count: 40, percentage: 20, history: [], current_link: null };
      await page.route('**/admin/api/planning/goals**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/goals') ? [goal] : goal }));
      await page.route('**/admin/api/planning/tasks/*/qq-reminders', route => route.fulfill({ json: { start: true, end: false, version: 1, delivery: { message: '当前仅预览测试提醒' } } }));
      const currentModel = { provider_name: '测试供应商', key_name: '测试 Key', model: 'preview-model', configured: true, base_url: 'https://api.example.com/v1' };
      await page.route('**/admin/api/model-config', route => route.fulfill({ json: { revision: 1, providers: [], purposes: [{ id: 'chat', name: '日常聊天', current: currentModel, selection: null }], vector: { ...currentModel, dimensions: 1024 } } }));
      await page.route('**/admin/api/persona/channels/*', route => {
        const channel = new URL(route.request().url()).pathname.split('/').at(-1);
        return route.fulfill({ json: { channel, content: '用于布局检查的测试提示词', name: '测试人设', profile_id: 'preview', updated_at: '2026-11-06T10:00:00Z', active_id: 'preview', profiles: [{ id: 'preview', name: '测试人设', content: '用于布局检查的测试提示词' }] } });
      });
      for (const [route, ready] of [
        ['digest', '#continuity-status .card-title'], ['config', '#qqbot-settings-panel .kv'],
        ['emotion', '.body-field'], ['logs', '.help-note-toggle'], ['planning', '.plan-region-title'],
        ['memories?view=requests', '#req-list .mem-card'],
      ]) {
        await page.goto(base + '#/' + route);
        await page.locator(ready).first().waitFor();
        await inspect(page, `${width}-${route.split('?')[0]}`, ['digest', 'config', 'emotion'].includes(route));
        if (route === 'digest') {
          await page.locator('[data-act="view"][data-view="rumination"]').click();
          await page.locator('#rumination-status .card-title').waitFor();
          await inspect(page, `${width}-rumination`, width === 390);
        }
      }
      await page.goto(base + '#/planning');
      await page.locator('.plan-region-title').first().waitFor();
      await openTask(page);
      await inspect(page, `${width}-task-form`, true);
      // Clicking help beside a radio or checkbox must not select that field.
      const radio = page.locator('input[name="pf-refresh-mode"][value="fixed_interval"]');
      assert.equal(await radio.isChecked(), false);
      const radioHelp = radio.locator('xpath=../following-sibling::details/summary');
      await radioHelp.click();
      assert.equal(await radio.isChecked(), false);
      await radioHelp.click();
      await page.locator('.modal-close').click();
      for (const type of ['weekly', 'monthly']) {
        await openTask(page, type);
        await inspect(page, `${width}-${type}-task`);
        await page.locator('.modal-close').click();
      }
      await page.evaluate(async () => {
        const { openMemoryForm } = await import('/admin/js/pages/_memory_form.js?v=20261029-qq-planning-r2');
        await openMemoryForm();
      });
      await inspect(page, `${width}-memory-form`, true);
      // Replacing a generated type must remove its previous help, including help
      // relocated to the persistent type label outside the replaced source tree.
      await page.locator('#mf-type').selectOption('thread');
      await page.locator('#mf-continuity [data-cf]').first().waitFor();
      await inspect(page, `${width}-memory-thread`);
      await page.locator('#mf-type').selectOption('profile');
      await inspect(page, `${width}-memory-profile`);
      const typeHelp = page.locator('.help-note-content[data-help-for="mf-type"]');
      assert.equal(await typeHelp.count(), 1, 'previous type explanation leaked after replacement');
      assert.equal(await typeHelp.evaluate(note => note.closest('.field')?.contains(document.getElementById('mf-type'))), true,
        'type explanation no longer belongs to the type field');
      await page.locator('.modal-close').click();
      // Existing dialogs exercise help before/after fields and beside action buttons.
      for (const method of ['askPartial', 'askRescheduleTimeout', 'askEditTime', 'askEstimateTime', 'askBackfill', 'askSplit']) {
        await page.evaluate(async method => {
          const planning = (await import('/admin/js/pages/planning.js?v=20261101-reminders-r17')).default;
          await planning.dialogs[method](1001);
        }, method);
        await inspect(page, `${width}-${method}`, width === 390 && method === 'askSplit');
        await page.locator('.modal-close').click();
      }
      if ([1440, 768, 390, 320].includes(width)) await extraCases(page, width);
      await context.close();
    }
  } finally {
    await browser.close();
    await fs.writeFile(path.join(output, 'layout-report.json'), JSON.stringify({ results, problems }, null, 2));
  }
  assert.equal(problems.length, 0, JSON.stringify(problems, null, 2));
  process.stdout.write(JSON.stringify({ passed: results.length, icons: results.reduce((n, row) => n + row.icons, 0), output }) + '\n');
}

async function extraCases(page, width) {
  await page.evaluate(async () => {
    const { openCycleSettings } = await import('/admin/js/lib/cycle_settings.js?v=20261029-qq-planning-r2');
    await openCycleSettings();
  });
  await inspect(page, `${width}-cycle-settings`);
  await page.locator('.modal-close').click();
  await page.evaluate(async () => {
    const { openQQReminders } = await import('/admin/js/lib/planning_qq_reminders.js?v=20261101-reminders-r1');
    openQQReminders(101);
  });
  await page.locator('[data-qq-feedback]').filter({ hasText: '测试' }).waitFor();
  await inspect(page, `${width}-qq-reminders`, width === 390);
  await page.locator('.modal-close').click();
  for (const tab of ['all', 'memo', 'goals']) {
    await page.locator(`[data-act="plan-tab"][data-tab="${tab}"]`).click();
    await page.locator(`#planning-${tab} .help-note-toggle`).waitFor();
    await inspect(page, `${width}-planning-${tab}`);
    if (tab === 'memo') {
      await page.locator('[data-memo-search]').fill('前端');
      await page.locator('[aria-label="备忘录搜索说明"]').waitFor();
      await inspect(page, `${width}-memo-search`, width === 390 || width === 320);
    }
    if (tab === 'goals') {
      await page.locator('[data-goal-act="create"]').click();
      await page.locator('#goal-planned').waitFor();
      await inspect(page, `${width}-goal-form`);
      await page.locator('.modal-close').click();
      await page.locator('.goal-card').click();
      await page.locator('[aria-label="目标累计规则说明"]').waitFor();
      await inspect(page, `${width}-goal-detail`);
      await page.locator('[data-goal-act="adjust"]').click();
      await page.locator('#goal-count').waitFor();
      await inspect(page, `${width}-goal-adjust`);
      await page.locator('.modal-close').click();
    }
  }
  await page.reload();
  await page.locator('.plan-region-title:visible').first().waitFor();
  await page.locator('[data-act="plan-tab"][data-tab="reminders"]').click();
  await page.waitForFunction(async () => !!(await import('/admin/js/pages/planning.js?v=20261101-reminders-r17')).default.reminders);
  await page.evaluate(async () => {
    const planning = (await import('/admin/js/pages/planning.js?v=20261101-reminders-r17')).default;
    planning.reminders.openEditor();
  });
  await inspect(page, `${width}-active-reminder-form`, width === 390);
  assert.equal(await page.getByText('保存即确认上述时间或重复规则，可在凌晨等任何时段发送。').isVisible(), true);
  await page.locator('.modal-close').click();
  await page.goto(base + '#/logs');
  await page.locator('.mem-card[data-act="detail"]').first().click();
  await page.locator('[aria-label="日志样本说明"]').waitFor();
  await inspect(page, `${width}-log-detail`, width === 320);
  await page.locator('.modal-close').click();
  await page.goto(base + '#/config?tab=api');
  await page.locator('[data-model-new]').waitFor();
  await inspect(page, `${width}-api-purposes`);
  await page.locator('[data-model-view="providers"]').click();
  await inspect(page, `${width}-api-providers`);
  await page.locator('[data-model-new]').click();
  await page.locator('[data-provider-add-key]').waitFor();
  await inspect(page, `${width}-provider-form`, width === 390);
  await page.locator('.modal-close').click();
  await page.goto(base + '#/persona');
  await page.locator('[data-act="add-channel"][data-channel="default"]').click();
  await page.locator('#ed-content').waitFor();
  await inspect(page, `${width}-persona-form`, width === 390);
  await page.locator('.modal-close').click();
  await page.evaluate(async () => {
    const { openMemoryForm } = await import('/admin/js/pages/_memory_form.js?v=20261029-qq-planning-r2');
    await openMemoryForm();
  });
  for (const type of ['moment', 'episode', 'inside_joke', 'interaction_rule']) {
    await page.locator('#mf-type').selectOption(type);
    await inspect(page, `${width}-memory-${type}`);
  }
  await page.locator('.modal-close').click();
  await page.evaluate(async () => {
    const { openMemoryForm } = await import('/admin/js/pages/_memory_form.js?v=20261029-qq-planning-r2');
    await openMemoryForm({ mode: 'edit', memory: { id: 501, content: '测试记忆内容', continuity_type: 'moment', continuity_data: {}, tags: [], recall_tags: [] } });
  });
  await inspect(page, `${width}-memory-edit`);
  await page.locator('.modal-close').click();
}
main().catch(error => {
  process.stderr.write(JSON.stringify({ level: 'error', operation: 'help_note_layout_verification', stack: error.stack }) + '\n');
  process.exitCode = 1;
});
