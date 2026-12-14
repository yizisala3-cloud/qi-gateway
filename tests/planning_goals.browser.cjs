// Actual admin UI + actual goal/task HTTP handlers on disposable PostgreSQL.
// The browser controls its clock for the rollover case and injects recovery failures.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const TOKEN = 'local-goals-preview';
const output = path.resolve(process.argv[2] || 'tests/goals-20261016');

(async () => {
  await fs.mkdir(output, { recursive: true });
  const fixture = JSON.parse(await fs.readFile(process.env.QIGATEWAY_GOALS_PREVIEW_FIXTURE || '.venv/goals-preview-fixture.json', 'utf8'));
  const BASE = new URL(fixture.url).origin;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [], results = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(token => localStorage.setItem('qi-token', token), TOKEN);
  const api = async (suffix, method = 'GET', data = null, key = null) => {
    const response = await context.request.fetch(`${BASE}/admin/api/planning/${suffix}`, {
      method, headers: { Authorization: `Bearer ${TOKEN}`, ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(data ? { data } : {}),
    });
    assert.ok(response.ok(), `${method} ${suffix}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const showGoals = async () => {
    await page.locator('[data-act="plan-tab"][data-tab="goals"]').click();
    await page.locator('.goal-card').first().waitFor();
  };
  const choose = async text => {
    await page.locator('.goal-card').filter({ hasText: text }).click();
    await page.locator('.goal-actions').waitFor();
  };
  const goalSection = section => page.locator(`[data-goal-section="${section}"]`);
  const goalSectionCount = section => goalSection(section).locator('.plan-count');
  const accept = async () => { await page.locator('.modal:visible [data-ok]').click(); };
  const choosePreviousDay = async (tab, today, past) => {
    await tab.locator('[data-note-calendar]').click();
    const picker = tab.locator('.retro-time-pop');
    if (today.slice(0, 7) !== past.slice(0, 7)) await picker.locator('[data-nav="month-"]').click();
    await picker.locator(`[data-day="${Number(past.slice(8))}"]`).click();
    await picker.locator('[data-act="ok"]').click();
  };
  const makeGoal = async (name, count = '40') => {
    await page.locator('[data-goal-act="create"]').click();
    await page.locator('#goal-content').fill(name);
    await page.locator('#goal-value').fill('200.25');
    await page.locator('#goal-unit').fill('页');
    await page.locator('#goal-planned').fill(count);
    await page.locator('.modal [data-save]').click();
    await page.locator('.goal-card').filter({ hasText: name }).waitFor();
  };
  try {
    await page.goto(`${BASE}/admin/#/planning`);
    await page.locator(`[data-occ="${fixture.ordinary}"]`).click();
    await page.getByText('每次阅读后选一句喜欢的话，记下为什么喜欢。', { exact: true }).waitFor();
    await page.getByText('待办自己的备注：记下阅读时间。', { exact: true }).first().waitFor({ state: 'attached' });
    await showGoals();
    assert.equal(await page.locator('[data-goal-act="create"]').isVisible(), true);
    assert.equal(await goalSection('progress').getAttribute('aria-pressed'), 'true');
    assert.equal(await goalSectionCount('progress').textContent(), '2');
    assert.equal(await goalSectionCount('done').textContent(), '0');
    await goalSection('done').click();
    await page.getByText('还没有已完成的目标', { exact: true }).waitFor();
    assert.equal(await page.locator('.goal-card').count(), 0);

    await page.locator('[data-goal-act="create"]').click();
    await page.locator('#goal-content').fill('联动与每日备注验收');
    const goalDetail = '\n\n每次阅读后摘抄一句。';
    await page.locator('#goal-description').fill(goalDetail);
    await page.locator('#goal-value').fill('200');
    await page.locator('#goal-unit').fill('页');
    await page.locator('#goal-planned').fill('40');
    assert.equal(await page.locator('#goal-amount').inputValue(), '5');
    assert.equal(await page.locator('[data-goal-unit]').textContent(), '页');
    await page.locator('#goal-amount').fill('30');
    assert.equal(await page.locator('#goal-planned').inputValue(), '7');
    await page.locator('.modal [data-save]').click();
    await choose('联动与每日备注验收');
    assert.equal(await goalSection('progress').getAttribute('aria-pressed'), 'true');
    const noteGoal = (await api('goals')).find(goal => goal.content === '联动与每日备注验收');
    assert.equal(noteGoal.amount_per_execution, '30');
    await page.locator('[data-goal-act="edit"]').click();
    assert.equal(await page.locator('#goal-description').inputValue(), goalDetail);
    await page.locator('#goal-value').fill('220');
    assert.equal(await page.locator('#goal-amount').inputValue(), '30');
    assert.equal(await page.locator('#goal-planned').inputValue(), '8');
    await page.locator('.modal [data-cancel]').click();
    const renamed = '联动与每日备注验收（改名）';
    await page.locator('[data-goal-act="edit"]').click();
    await page.locator('#goal-content').fill(renamed);
    await page.locator('.modal [data-save]').click();
    await page.locator('.goal-card').filter({ hasText: renamed }).waitFor();
    assert.equal((await api(`goals/${noteGoal.id}`)).detail, goalDetail);

    const note = page.getByRole('textbox', { name: '每日完成备注' });
    const noteDate = page.locator('[data-note-date]');
    const status = page.locator('.goal-notes-status');
    await note.fill('今天读了 30 页。');
    await status.getByText('已保存', { exact: true }).waitFor();
    const today = await noteDate.inputValue();
    const past = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    await choosePreviousDay(page, today, past);
    await status.getByText('输入后自动保存', { exact: true }).waitFor();
    await note.fill('昨天补写：读了 20 页。');
    await status.getByText('已保存', { exact: true }).waitFor();
    await page.getByRole('button', { name: '今天', exact: true }).click();
    await status.getByText('已保存', { exact: true }).waitFor();
    assert.equal(await note.inputValue(), '今天读了 30 页。');
    await page.getByRole('button', { name: /^最近备注：/ }).click();
    await page.getByRole('option', { name: past, exact: true }).click();
    await status.getByText('已保存', { exact: true }).waitFor();
    assert.equal(await note.inputValue(), '昨天补写：读了 20 页。');
    await note.fill('昨天修订：读了 25 页。');
    await status.getByText('已保存', { exact: true }).waitFor();
    assert.equal((await api(`goals/${noteGoal.id}/notes/${past}`)).body, '昨天修订：读了 25 页。');
    assert.equal((await api(`goals/${noteGoal.id}`)).executed_count, 0);
    results.push('live goal detail next to independent task note; bidirectional estimate; today and past notes round trip');

    const rollover = await context.newPage();
    rollover.on('pageerror', error => errors.push(error.message));
    try {
      const boundary = Date.parse(`${today}T06:00:00+08:00`);
      await rollover.clock.install({ time: new Date(boundary - 30_000) });
      await rollover.route(`**/goals/${noteGoal.id}/notes`, async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), today: past } });
      });
      await rollover.goto(fixture.url);
      await rollover.locator('[data-tab="goals"]').click();
      await rollover.locator('.goal-card').filter({ hasText: renamed }).click();
      const rolloverNote = rollover.getByRole('textbox', { name: '每日完成备注' });
      await rollover.locator('.goal-notes-status').getByText('已保存', { exact: true }).waitFor();
      assert.equal(await rollover.locator('[data-note-date]').inputValue(), past);
      await rolloverNote.fill('06:00 前的补充');
      await rollover.clock.fastForward(31_000);
      await rollover.locator('[data-note-calendar]').getByText(today, { exact: true }).waitFor();
      await rollover.locator('.goal-notes-status').getByText('已保存', { exact: true }).waitFor();
      assert.equal(await rolloverNote.inputValue(), '今天读了 30 页。');
      await rolloverNote.fill('06:00 后的新记录');
      await rollover.clock.fastForward(1_000);
      await rollover.locator('.goal-notes-status').getByText('已保存', { exact: true }).waitFor();
      assert.equal((await api(`goals/${noteGoal.id}/notes/${past}`)).body, '06:00 前的补充');
      assert.equal((await api(`goals/${noteGoal.id}/notes/${today}`)).body, '06:00 后的新记录');
      await choosePreviousDay(rollover, today, past);
      await rollover.locator('[data-note-calendar]').click();
      const picker = rollover.locator('.retro-time-pop');
      if (today.slice(0, 7) !== past.slice(0, 7)) await picker.locator('[data-nav="month+"]').click();
      assert.equal(await picker.locator(`[data-day="${Number(today.slice(8))}"]`).isEnabled(), true);
      await rollover.keyboard.press('Escape');
      await rollover.locator('[data-note-today]').click();
      await rollover.locator('[data-note-calendar]').getByText(today, { exact: true }).waitFor();
    } finally { await rollover.close(); }
    results.push('Shanghai 06:00 rollover keeps both dates, updates the shared calendar, and preserves leading line breaks on rename');

    const recoveryGoal = (await api('goals')).find(goal => goal.content === '慢慢积累新的习惯');
    const recovery = await context.newPage();
    recovery.on('pageerror', error => errors.push(error.message));
    const recoveryPath = `/admin/api/planning/goals/${recoveryGoal.id}/notes`;
    let serverDay = past;
    let releaseOldSave;
    const holdOldSave = new Promise(resolve => { releaseOldSave = resolve; });
    try {
      const boundary = Date.parse(`${today}T06:00:00+08:00`);
      await recovery.clock.install({ time: new Date(boundary - 30_000) });
      await recovery.route(`**${recoveryPath}`, async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), today: serverDay } });
      });
      let rejectedOldSave = false;
      await recovery.route(`**${recoveryPath}/${past}`, async route => {
        if (route.request().method() !== 'PUT' || rejectedOldSave) return route.continue();
        rejectedOldSave = true;
        await holdOldSave;
        await route.fulfill({ status: 503, json: { error: '模拟旧备注保存失败' } });
      });
      const showRecoveryGoal = async () => {
        await recovery.goto(fixture.url);
        await recovery.locator('[data-tab="goals"]').click();
        await recovery.locator('.goal-card').filter({ hasText: recoveryGoal.content }).click();
      };
      await showRecoveryGoal();
      const editor = recovery.getByRole('textbox', { name: '每日完成备注' });
      const noteStatus = recovery.locator('.goal-notes-status');
      const selectedDate = recovery.locator('[data-note-date]');
      await noteStatus.getByText('输入后自动保存', { exact: true }).waitFor();
      assert.equal(await selectedDate.inputValue(), past);
      await editor.fill('换日前的首条草稿');
      await recovery.clock.fastForward(31_000);
      await recovery.locator('[data-note-calendar]').getByText(today, { exact: true }).waitFor();
      await noteStatus.getByText('输入后自动保存', { exact: true }).waitFor();

      const failure = recovery.waitForResponse(response =>
        response.url().endsWith(`${recoveryPath}/${past}`) && response.status() === 503);
      releaseOldSave();
      await failure;
      const retryOld = recovery.getByRole('button', { name: `${past} 恢复并重试`, exact: true });
      await retryOld.waitFor({ timeout: 4_000 });
      assert.equal((await api(`goals/${recoveryGoal.id}/notes/${past}`)).body, '');
      assert.equal(await selectedDate.inputValue(), today);
      await editor.fill('今天独立保存');
      await recovery.clock.fastForward(1_000);
      await noteStatus.getByText('已保存', { exact: true }).waitFor();
      assert.equal(await retryOld.isVisible(), true);

      serverDay = today;
      await showRecoveryGoal();
      await retryOld.click();
      await recovery.locator('[data-note-calendar]').getByText(past, { exact: true }).waitFor();
      await noteStatus.getByText('已恢复草稿，等待自动保存…', { exact: true }).waitFor();
      assert.equal(await editor.inputValue(), '换日前的首条草稿');
      await recovery.clock.fastForward(1_000);
      await noteStatus.getByText('已保存', { exact: true }).waitFor();
      await recovery.locator('[data-note-today]').click();
      await noteStatus.getByText('已保存', { exact: true }).waitFor();
      assert.equal(await retryOld.isVisible(), false);
      assert.equal((await api(`goals/${recoveryGoal.id}/notes/${past}`)).body, '换日前的首条草稿');
      assert.equal((await api(`goals/${recoveryGoal.id}/notes/${today}`)).body, '今天独立保存');
    } finally {
      releaseOldSave();
      await recovery.close();
    }
    results.push('failed first note at rollover remains visible across reload and retries against its original date');

    await choose('完成阅读计划');
    await page.locator('[data-goal-act="adjust"]').click();
    await page.locator('#goal-count').fill('19');
    await page.locator('.modal [data-save]').click();
    await page.locator('.goal-card').filter({ hasText: '19/40' }).waitFor();
    await api(`occurrences/${fixture.ordinary}/finish`, 'POST', {});
    await page.locator('[data-act="plan-tab"][data-tab="today"]').click();
    await showGoals();
    await page.locator('.goal-card').filter({ hasText: '20/40' }).waitFor();
    results.push('manual correction + actual completion + tab re-entry = 20/40');

    await choose('完成阅读计划');
    const readingEntry = page.locator('.goal-entry').filter({ hasText: '完成阅读计划' });
    const readingToggle = readingEntry.getByRole('button', { name: '展开每日记录', exact: true });
    await readingToggle.focus();
    await page.keyboard.press('Enter');
    const history = readingEntry.locator('.goal-timeline');
    await history.getByText('已完成', { exact: true }).waitFor();
    assert.equal(await history.getByText('每日阅读，记下一句有启发的话', { exact: true }).count(), 1);
    assert.equal(await history.locator('.goal-day time').first().textContent(), today);
    const readingNote = page.getByRole('textbox', { name: '每日完成备注' });
    await readingNote.fill('读完今天的章节，记下喜欢的一句。');
    await page.locator('.goal-notes-status').getByText('已保存', { exact: true }).waitFor();
    await history.getByText('读完今天的章节，记下喜欢的一句。', { exact: true }).waitFor();
    await choosePreviousDay(page, today, past);
    await page.locator('.goal-notes-status').getByText('输入后自动保存', { exact: true }).waitFor();
    await readingNote.fill('昨天整理了摘抄。');
    await history.getByText('昨天整理了摘抄。', { exact: true }).waitFor();
    assert.deepEqual(await history.locator('time').allTextContents(), [today, past]);
    assert.equal(await history.getByText('当天没有关联待办', { exact: true }).count(), 1);
    await readingEntry.screenshot({ path: path.join(output, 'expanded-goal-history.png') });
    await readingEntry.getByRole('button', { name: '收起每日记录', exact: true }).click();
    assert.equal(await history.isVisible(), false);
    results.push('card expands by keyboard, displays dated task status and notes, updates after autosave, and collapses');

    const hollowName = '切回页面时刷新展开记录';
    await makeGoal(hollowName);
    const hollowGoal = (await api('goals')).find(goal => goal.content === hollowName);
    await api(`goals/${hollowGoal.id}/link`, 'POST',
      { task_id: fixture.hollow_task, expected_version: hollowGoal.version }, crypto.randomUUID());
    let olderDay;
    for (let offset = 1; offset <= 14; offset++) {
      olderDay = new Date(Date.parse(`${today}T00:00:00Z`) - offset * 86400000).toISOString().slice(0, 10);
      await api(`goals/${hollowGoal.id}/notes/${olderDay}`, 'PUT', { body: `分页备注 ${offset}`, revision: 0 });
    }
    const hollowEntry = page.locator('.goal-entry').filter({ hasText: hollowName });
    await hollowEntry.getByRole('button', { name: '展开每日记录', exact: true }).click();
    const startRow = hollowEntry.locator('.goal-day-tasks li').filter({ hasText: '开始阶段' });
    await startRow.getByText('未开始', { exact: true }).waitFor();
    await hollowEntry.getByRole('button', { name: '查看更早日期', exact: true }).click();
    await hollowEntry.getByText('分页备注 14', { exact: true }).waitFor();
    const olderHistoryRoute = `**/goals/${hollowGoal.id}/daily-history?before=*`;
    await page.route(olderHistoryRoute, route => route.fulfill({ status: 503, json: { error: '较早记录暂不可用' } }));
    const otherPage = await context.newPage();
    try {
      await otherPage.goto(fixture.url);
      const response = await otherPage.request.post(`${BASE}/admin/api/planning/occurrences/${fixture.phases[0]}/finish`,
        { headers: { Authorization: `Bearer ${TOKEN}` }, data: {} });
      assert.ok(response.ok(), await response.text());
      assert.equal((await api(`goals/${hollowGoal.id}`)).executed_count, 0);
    } finally {
      await otherPage.close();
    }
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const historyError = hollowEntry.getByText(/每日记录读取失败.*较早记录暂不可用/);
    await historyError.waitFor();
    await startRow.getByText('已完成', { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await hollowEntry.getByText('分页备注 14', { exact: true }).isVisible(), true);
    await page.unroute(olderHistoryRoute);
    await api(`goals/${hollowGoal.id}/notes/${olderDay}`, 'PUT', { body: '重试后更新的早期备注', revision: 1 });
    const latestHistoryRoute = `**/goals/${hollowGoal.id}/daily-history`;
    await page.route(latestHistoryRoute, route => route.fulfill({ status: 503, json: { error: '验收注入：重试应从失败页继续' } }));
    await hollowEntry.getByRole('button', { name: '重试读取', exact: true }).click();
    await hollowEntry.getByText('重试后更新的早期备注', { exact: true }).waitFor({ timeout: 5000 });
    await page.unroute(latestHistoryRoute);
    await page.locator('[data-act="plan-tab"][data-tab="today"]').click();
    await api(`goals/${hollowGoal.id}/notes/${olderDay}`, 'PUT', { body: '切回后刷新的早期备注', revision: 2 });
    await showGoals();
    await hollowEntry.getByText('切回后刷新的早期备注', { exact: true }).waitFor({ timeout: 5000 });
    await hollowEntry.getByRole('button', { name: '收起每日记录', exact: true }).click();
    results.push('return refresh keeps the updated first page and cached older dates when the second page fails, then retries');

    const longName = '浏览器验收：' + '阅读与长期积累，保留完整目标描述。'.repeat(8);
    await makeGoal(longName);
    const created = (await api('goals')).find(goal => goal.content === longName);
    await choose(longName);
    const progressBeforeAdjustment = Number(await goalSectionCount('progress').textContent());
    await page.locator('[data-goal-act="adjust"]').click();
    await page.locator('#goal-count').fill('-1');
    await page.locator('.modal [data-save]').click();
    await page.getByText('已执行次数须为非负整数', { exact: true }).waitFor();
    assert.equal(await page.locator('#goal-count').inputValue(), '-1');
    // The write still reaches PostgreSQL while only the follow-up list read fails.
    const listRoute = '**/admin/api/planning/goals';
    const failListRead = route => route.request().method() === 'GET'
      ? route.fulfill({ status: 503, json: { error: '验收注入：列表暂不可用' } })
      : route.continue();
    await page.route(listRoute, failListRead);
    await page.locator('#goal-count').fill('44');
    await page.locator('.modal [data-save]').click();
    const readFailure = page.getByText(/目标读取失败：503.*验收注入：列表暂不可用/);
    await readFailure.waitFor();
    await goalSectionCount('done').getByText('1', { exact: true }).waitFor();
    assert.equal(await goalSectionCount('progress').textContent(), String(progressBeforeAdjustment - 1));
    assert.equal(await goalSection('progress').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.goal-card').filter({ hasText: longName }).count(), 0);
    assert.equal(await page.locator('.goal-actions').count(), 0);
    await goalSection('done').click();
    await page.locator('.goal-card').filter({ hasText: '44/40' }).waitFor();
    assert.equal(await page.locator('.goal-card').count(), 1);
    assert.equal((await api(`goals/${created.id}`)).percentage, 110);
    assert.equal(await page.locator('.goal-card').filter({ hasText: longName }).locator('[role="progressbar"]').getAttribute('aria-valuenow'), '100');
    await choose(longName);
    await page.screenshot({ path: path.join(output, 'desktop.png'), fullPage: true });
    results.push('decimal value, long content, validation, 44/40 = 110% with full bar');

    await page.locator('[data-goal-act="adjust"]').click();
    await page.locator('#goal-count').fill('39');
    const failedListRead = page.waitForResponse(response => response.url().endsWith('/planning/goals')
      && response.request().method() === 'GET' && response.status() === 503);
    await page.locator('.modal [data-save]').click();
    await failedListRead;
    await page.getByText('还没有已完成的目标', { exact: true }).waitFor();
    assert.equal(await goalSectionCount('done').textContent(), '0');
    assert.equal(await goalSectionCount('progress').textContent(), String(progressBeforeAdjustment));
    await goalSection('progress').click();
    await page.locator('.goal-card').filter({ hasText: '39/40' }).waitFor();
    await page.unroute(listRoute, failListRead);
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await readFailure.waitFor({ state: 'hidden' });
    await choose(longName);
    results.push('saved receipts move cards and counts in both directions despite list HTTP 503; list retry recovers');

    // Create succeeds, association definitively fails. Retrying never creates.
    let failLink = true;
    await page.route('**/admin/api/planning/goals/*/link', async route => {
      if (failLink) { failLink = false; return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '验收注入：关联冲突' }) }); }
      return route.continue();
    });
    const beforeTasks = await api('tasks');
    await page.locator('[data-goal-act="new-task"]').click();
    await page.locator('#pf-content').fill('目标内新建的每日阅读');
    const typeButton = page.locator('[data-retro-select="pf-type"] button').first();
    await typeButton.click();
    assert.equal(await page.locator('.retro-select-pop:visible [role="option"]:not([data-value=""])').count(), 4);
    await page.screenshot({ path: path.join(output, 'task-types.png'), fullPage: true });
    await page.locator('.retro-select-pop:visible [data-value="daily"]').click();
    await page.locator('#pf-estimated').fill('20');
    await page.locator('.modal [data-ok]').click();
    await page.locator('[data-goal-act="recover-task"]').waitFor();
    assert.equal((await api('tasks')).length, beforeTasks.length + 1);
    await page.locator('[data-goal-act="recover-task"]').click();
    await page.locator('[data-goal-act="recover-task"]').waitFor({ state: 'detached' });
    assert.equal((await api('tasks')).length, beforeTasks.length + 1);
    assert.ok((await api(`goals/${created.id}`)).current_link);
    await page.unroute('**/admin/api/planning/goals/*/link');
    results.push('task created + association failure + retry keeps exactly one task');

    // An already-created task loses its response. Persisted recovery after reload
    // must confirm the original key/body, then link that same task.
    await makeGoal('创建结果未知恢复');
    const unknownGoal = (await api('goals')).find(goal => goal.content === '创建结果未知恢复');
    await choose('创建结果未知恢复');
    const unknownBefore = (await api('tasks')).length;
    let lostCreate = false;
    await page.route('**/admin/api/planning/tasks', async route => {
      if (route.request().method() === 'POST' && !lostCreate) {
        lostCreate = true;
        const response = await route.fetch(); assert.equal(response.status(), 201);
        await route.abort('failed');
      } else await route.continue();
    });
    await page.locator('[data-goal-act="new-task"]').click();
    await page.locator('#pf-content').fill('响应丢失但已经落库的待办');
    await page.locator('[data-retro-select="pf-type"] button').first().click();
    await page.locator('.retro-select-pop:visible [data-value="daily"]').click();
    await page.locator('#pf-estimated').fill('10');
    await page.locator('.modal [data-ok]').click();
    await page.getByRole('button', { name: '核实创建结果', exact: true }).last().waitFor();
    await page.reload();
    await showGoals();
    await page.locator('[data-goal-act="recover-task"]').click();
    await page.locator('[data-goal-act="recover-task"]').waitFor({ state: 'detached' });
    assert.equal((await api('tasks')).length, unknownBefore + 1);
    assert.ok((await api(`goals/${unknownGoal.id}`)).current_link);
    await page.unroute('**/admin/api/planning/tasks');
    results.push('task response lost after commit, reload/recover uses same task');

    // Goal creation lost response has the same durable operation recovery.
    let lostGoal = false;
    const beforeGoals = (await api('goals')).length;
    await page.route('**/admin/api/planning/goals', async route => {
      if (route.request().method() === 'POST' && !lostGoal) {
        lostGoal = true; const response = await route.fetch(); assert.equal(response.status(), 201);
        await route.abort('failed');
      } else await route.continue();
    });
    await page.locator('[data-goal-act="create"]').click();
    await page.locator('#goal-content').fill('目标响应丢失后恢复');
    await page.locator('#goal-value').fill('1.25');
    await page.locator('#goal-unit').fill('h');
    await page.locator('#goal-planned').fill('5');
    await page.locator('.modal [data-save]').click();
    await page.getByRole('button', { name: '核实保存结果', exact: true }).last().waitFor();
    await page.reload(); await showGoals();
    await page.locator('[data-goal-act="recover"]').click();
    await page.locator('[data-goal-act="recover"]').waitFor({ state: 'detached' });
    assert.equal((await api('goals')).length, beforeGoals + 1);
    await page.unroute('**/admin/api/planning/goals');
    results.push('goal response lost after commit, reload/recover does not duplicate');

    const fillCreate = async name => {
      await page.locator('[data-goal-act="create"]').click();
      await page.locator('#goal-content').fill(name);
      await page.locator('#goal-value').fill('10');
      await page.locator('#goal-unit').fill('页');
      await page.locator('#goal-planned').fill('2');
    };
    let rejectFirstPost = true;
    const retryCreate = async route => {
      if (route.request().method() === 'POST' && rejectFirstPost) {
        rejectFirstPost = false;
        return route.fulfill({ status: 503, json: { error: '验收注入：未写入' } });
      }
      if (route.request().method() === 'GET' && !rejectFirstPost) return failListRead(route);
      return route.continue();
    };
    const retryName = '新建未落库后重试';
    const beforeRetry = Number(await goalSectionCount('progress').textContent());
    await page.route(listRoute, retryCreate);
    await fillCreate(retryName);
    await page.locator('.modal [data-save]').click();
    await page.locator('.modal').getByRole('button', { name: '核实保存结果', exact: true }).waitFor();
    assert.ok(!(await api('goals')).some(goal => goal.content === retryName));
    await page.locator('.modal [data-save]').click();
    await page.locator('.goal-card').filter({ hasText: retryName }).waitFor();
    await readFailure.waitFor();
    assert.equal(await goalSectionCount('progress').textContent(), String(beforeRetry + 1));
    await page.unroute(listRoute, retryCreate);
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await readFailure.waitFor({ state: 'hidden' });
    results.push('initial create HTTP 503 does not commit; retry appears even while list GET returns 503');

    const deletedName = '回执迟到期间已删除';
    let releaseReceipt, receivedReceipt, blockList = false;
    const heldReceipt = new Promise(resolve => { releaseReceipt = resolve; });
    const inserted = new Promise(resolve => { receivedReceipt = resolve; });
    const delayCreate = async route => {
      if (route.request().method() === 'GET') return blockList ? failListRead(route) : route.continue();
      const response = await route.fetch();
      receivedReceipt(await response.json());
      await heldReceipt;
      return route.fulfill({ response });
    };
    await page.route(listRoute, delayCreate);
    try {
      await fillCreate(deletedName);
      await page.locator('.modal [data-save]').click();
      const createdThenDeleted = await inserted;
      const deletedCard = page.locator('.goal-card').filter({ hasText: deletedName });
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await deletedCard.waitFor();
      await api(`goals/${createdThenDeleted.id}`, 'DELETE', { expected_version: createdThenDeleted.version }, crypto.randomUUID());
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await deletedCard.waitFor({ state: 'detached' });
      blockList = true;
      releaseReceipt();
      await page.getByText('原操作已确认，目标已删除', { exact: true }).waitFor();
      await readFailure.waitFor();
      assert.equal(await deletedCard.count(), 0);
    } finally {
      releaseReceipt();
      await page.unroute(listRoute, delayCreate);
    }
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await readFailure.waitFor({ state: 'hidden' });
    results.push('a delayed create receipt does not revive a goal deleted before it arrives');

    // Existing-task selector and all responsive detail layouts, including a
    // long heading and the expanded paper selector in both themes.
    for (const [width, height, label] of [[1440, 1000, 'desktop'], [900, 800, 'tablet'], [390, 844, 'mobile'], [320, 640, 'narrow'], [390, 568, 'short']]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme),
        ['narrow', 'short'].includes(label) ? 'night' : 'day');
      await choose(longName);
      // Wait for the shared drawer's real entry/viewport transition to settle.
      await page.waitForFunction(() => {
        const r = document.querySelector('.detail-panel')?.getBoundingClientRect();
        return r && r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
      });
      const box = await page.locator('.detail-panel').boundingBox();
      assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1, `${label}: detail outside viewport ${JSON.stringify(box)}`);
      const title = await page.locator('.detail-titles').boundingBox();
      const badges = await page.locator('.detail-badges').boundingBox();
      assert.ok(badges.y + badges.height <= title.y + title.height + 1, `${label}: achievement badge clipped by long heading`);
      const buttons = await page.locator('.goal-actions button').evaluateAll(elements => elements.map(el => {
        const r = el.getBoundingClientRect(); return { text: el.textContent, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      }));
      for (const button of buttons) assert.ok(button.top >= 0 && button.bottom <= height + 1 && button.left >= 0 && button.right <= width + 1, `${label}: inaccessible action ${JSON.stringify(button)}`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${label}: horizontal overflow`);
      assert.equal(await page.locator('.goal-detail [role="progressbar"]').count(), 0);
      assert.equal(await page.locator('.goal-detail [data-goal-act="full"]').count(), 0);
      await page.locator('.detail-title [data-goal-act="full"]').click();
      await page.locator('.goal-full-text').waitFor();
      assert.ok((await page.locator('.goal-full-text').innerText()).includes(longName));
      await page.locator('.modal:visible .modal-close').click();
      await page.screenshot({ path: path.join(output, `${label}-detail.png`), fullPage: true });
      await page.locator('[data-goal-act="link"]').click();
      await page.locator('[data-goal-candidates] button').first().click();
      const menu = await page.locator('.retro-select-pop:visible').boundingBox();
      assert.ok(menu.x >= -1 && menu.x + menu.width <= width + 1 && menu.y >= -1 && menu.y + menu.height <= height + 1, `${label}: menu outside viewport`);
      await page.screenshot({ path: path.join(output, `${label}-selector.png`), fullPage: true });
      await page.keyboard.press('Escape');
      await page.locator('.modal [data-cancel]').click();
      if (width <= 1100) {
        const openDetail = page.locator('#planning-layout.detail-open');
        if (await openDetail.count()) {
          await openDetail.locator('.detail-backdrop').click({ position: { x: 4, y: 4 } });
        }
        await page.locator('#planning-layout:is(.detail-open, .detail-closing)').waitFor({ state: 'detached' });
      }
    }
    results.push('1440/900/390/320 widths, short viewport, full long content and day/night expanded selectors');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await choose(longName);
    const linkedTask = (await api(`goals/${created.id}`)).current_link.task_id;
    await page.locator('[data-goal-act="delete"]').click(); await accept();
    await page.locator('.goal-card').filter({ hasText: longName }).waitFor({ state: 'detached' });
    assert.equal((await api(`tasks/${linkedTask}`)).id, linkedTask);
    results.push('confirmed goal deletion retains the linked task');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ results, errors }) + '\n');
  } catch (error) {
    await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true });
    await fs.writeFile(path.join(output, 'failure.json'), JSON.stringify({ results, errors, error: error.stack, body: await page.locator('body').innerText() }, null, 2));
    throw error;
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(JSON.stringify({ location: 'planning_goals.browser', stack: error.stack }) + '\n'); process.exitCode = 1; });
