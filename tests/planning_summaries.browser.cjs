// Runs the actual dashboard in Edge with synthetic journal/task responses.
const { chromium } = require('playwright');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

const root = path.resolve(__dirname, '../admin');
const origin = 'http://localhost';
const prefix = '/admin/api/planning/summaries';
const today = '2026-11-10';
const yesterday = '2026-11-09';
const entries = new Map();
const writes = [];
let taskName = '第一条待办';
let failSave = true;
let failingDay;
let holdWrite;
let loseSaveResponse = false;
const digestOf = (body, title = '') => createHash('sha256').update(JSON.stringify([title, body])).digest('hex');

async function chooseDate(tab, day) {
  const [year, month, number] = day.split('-').map(Number);
  await tab.getByRole('button', { name: '写记录', exact: true }).click();
  const calendar = tab.locator('.retro-time-pop');
  await calendar.getByRole('gridcell', { name: `${year}年${month}月${number}日`, exact: true }).click();
  await calendar.getByRole('button', { name: '确定', exact: true }).click();
}

async function respond(route) {
  const request = route.request();
  const url = new URL(request.url());
  const json = (value, status = 200) => route.fulfill({ json: value, status });
  if (url.pathname === '/admin/api/auth') return json({ authenticated: true });
  if (url.pathname === '/admin/api/planning/today') {
    return json({ progress: [], attention: [], done: [], conflicts: [], recompute: {} });
  }
  if (url.pathname === prefix) {
    const kind = url.searchParams.get('kind');
    return json({ today, entries: Array.from(entries.values()).filter(row => row.kind === kind)
      .map(row => ({ ...row, preview: row.body })), next_before: null });
  }
  if (url.pathname.startsWith(prefix + '/')) {
    const [kind, day, context] = url.pathname.slice(prefix.length + 1).split('/');
    const period_start = kind === 'month' ? '2026-11-01' : kind === 'week' ? yesterday : day;
    const period_end = kind === 'month' ? '2026-11-30' : kind === 'week' ? '2026-11-15' : day;
    const key = kind + period_start;
    if (context) {
      return json({ history_incomplete: true, items: [{ day, category: 'unfinished',
        content: taskName, reason: '主动延后', seconds: null }],
      diaries: Array.from(entries.values()).filter(row => row.kind === 'day') });
    }
    if (request.method() === 'PUT') {
      const payload = request.postDataJSON();
      writes.push({ key, ...payload });
      // Emulate the gateway's Python str.strip() for the title cases in this test.
      const { advance_revision, ...text } = payload;
      const body = { ...text, title: text.title.replace(/^[\x09-\x0d\x1c-\x20\x85]+|[\x09-\x0d\x1c-\x20\x85]+$/g, '') };
      if (failSave || day === failingDay) {
        failSave = false;
        return json({ error: '测试：临时无法保存' }, 503);
      }
      if (holdWrite) await holdWrite;
      const previous = entries.get(key);
      const sameText = previous?.title === body.title && previous.body === body.body;
      if (sameText && (!advance_revision || previous.revision > body.revision)) return json(previous);
      if ((previous?.revision || 0) !== body.revision || (advance_revision && !sameText)) {
        return json({ error: '记录已在别处更新', error_code: 'summary_conflict' }, 409);
      }
      assert.ok(body.body.trim());
      const row = { ...body, kind, period_start, revision: body.revision + 1 };
      entries.set(key, row);
      if (loseSaveResponse) {
        loseSaveResponse = false;
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
      }
      return json(row);
    }
    return json({ period_start, period_end, entry: entries.get(key) || null });
  }
  if (url.pathname.startsWith('/admin/api/') || url.pathname === '/health') return json({});
  const file = path.resolve(root, url.pathname === '/admin/' ? 'index.html' : url.pathname.slice(7));
  if (!file.startsWith(root + path.sep)) return route.abort();
  try {
    await fs.access(file);
    return route.fulfill({ path: file });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return route.fulfill({ status: 404 });
  }
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    await context.addInitScript(() => localStorage.setItem('qi-token', 'local-summary-test'));
    await context.route(origin + '/**', respond);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // Shanghai is already on the next calendar day, but the journal rolls at 06:00.
    await page.clock.install({ time: new Date(today + 'T20:00:00Z') });
    const summaryTab = page.locator('[data-tab="summary"]');
    const dialog = page.locator('.summary-dialog');
    const textarea = dialog.locator('textarea');
    const reader = dialog.locator('[data-summary-read-body]');
    const edit = dialog.getByRole('button', { name: '编辑', exact: true });
    const wordCount = dialog.locator('#summary-entry-count');
    const done = dialog.getByRole('button', { name: '完成', exact: true });
    const keepDraft = dialog.getByRole('button', { name: '保留草稿并关闭' });
    await page.goto(origin + '/admin/#/planning');
    assert.equal(await page.evaluate(() => !!crypto.subtle), true);
    await summaryTab.click();
    await page.getByText('还没有记录。点击「写记录」开始写吧。').waitFor();
    assert.equal(await page.locator('#planning-summary .retro-time-field').count(), 0);
    assert.equal(await page.getByRole('button', { name: '打开日记', exact: true }).count(), 0);
    assert.equal(await page.locator('#planning-layout .detail-panel').isVisible(), false);
    const pageMain = page.locator('#planning-layout > .page-main');
    const rightPadding = () => pageMain.evaluate(el => parseFloat(getComputedStyle(el).paddingRight));
    const cardFits = () => page.locator('#planning-summary > .card').evaluate(card => {
      const main = card.closest('.page-main');
      const layout = main.parentElement;
      return layout.getBoundingClientRect().right - card.getBoundingClientRect().right
        <= main.offsetWidth - main.clientWidth + 2;
    });
    assert.equal(await rightPadding(), 0);
    assert.equal(await cardFits(), true);
    await page.locator('[data-tab="today"]').click();
    assert.ok(await rightPadding() > 0);
    await summaryTab.click();
    assert.equal(await cardFits(), true);
    const write = page.getByRole('button', { name: '写记录', exact: true });
    await write.click();
    const calendar = page.locator('.retro-time-pop');
    assert.equal(await calendar.getByRole('gridcell', { name: '2026年11月10日', exact: true }).getAttribute('aria-current'), 'date');
    assert.equal(await calendar.getByRole('gridcell', { name: '2026年11月11日', exact: true }).isDisabled(), true);
    assert.equal(await calendar.getByRole('button', { name: '下一月', exact: true }).isDisabled(), true);
    await calendar.getByRole('button', { name: '清除', exact: true }).click();
    await calendar.waitFor({ state: 'hidden' });
    assert.equal(await dialog.count(), 0);
    await write.click();
    await calendar.getByRole('button', { name: '今天', exact: true }).click();
    await calendar.getByRole('button', { name: '确定', exact: true }).click();
    await dialog.getByText(today, { exact: true }).waitFor();
    assert.equal(await wordCount.textContent(), '0 字');
    await dialog.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(writes.length, 0);
    await chooseDate(page, yesterday);
    await textarea.fill('补写周一。\n这是我的草稿。');
    await dialog.getByText('未完成 1 项').click();
    await dialog.getByText('第一条待办', { exact: false }).waitFor();
    const unfinished = dialog.locator('[data-summary-open="stats-unfinished"] > summary');
    await unfinished.focus();
    taskName = '焦点仍在统计时的新待办';
    await page.clock.fastForward(31_000);
    await dialog.getByText(taskName, { exact: false }).waitFor({ timeout: 5000 });
    assert.equal(await unfinished.evaluate(el => document.activeElement === el && el.parentElement.open), true);

    await textarea.evaluate(el => { el.focus(); el.setSelectionRange(2, 2); });
    taskName = '静默刷新后的待办';
    await page.clock.fastForward(31_000);
    await dialog.getByText(taskName, { exact: false }).waitFor();
    assert.equal(await textarea.evaluate(el => document.activeElement === el && el.selectionStart === 2), true);

    await dialog.getByText(/临时无法保存/).waitFor();
    await keepDraft.click();
    await page.reload();
    await summaryTab.click();
    await chooseDate(page, yesterday);
    await dialog.getByText('已恢复本地草稿').waitFor();
    assert.equal(await textarea.inputValue(), '补写周一。\n这是我的草稿。');
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('[data-summary-open-entry]').click();
    await dialog.getByText(/这是我的草稿/).waitFor();
    assert.equal(await edit.isVisible(), true);
    const click = await reader.evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild, 2);
      range.setEnd(el.firstChild, 3);
      const glyph = range.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const x = glyph.left + glyph.width * 0.25;
      const y = glyph.top + glyph.height * 0.5;
      return { x: x - box.left, y: y - box.top, offset: document.caretRangeFromPoint(x, y).startOffset };
    });
    const writesBeforeEdit = writes.length;
    await reader.click({ position: { x: click.x, y: click.y } });
    assert.equal(await textarea.inputValue(), '补写周一。\n这是我的草稿。');
    assert.equal(await wordCount.textContent(), '12 字');
    assert.equal(await textarea.evaluate(el => el.spellcheck), false);
    assert.equal(await dialog.getByLabel('标题（可选）').evaluate(el => el.spellcheck), false);
    assert.equal(await edit.isVisible(), false);
    assert.equal(await textarea.evaluate(el => document.activeElement === el && el.selectionStart === el.selectionEnd), true);
    assert.equal(await textarea.evaluate(el => el.selectionStart), click.offset);
    const cursor = await textarea.evaluate(async el => {
      const css = getComputedStyle(el).cursor;
      const image = new Image();
      image.src = css.match(/^url\("(.*)"\) 10 12, text$/)[1];
      await image.decode();
      return { css, width: image.naturalWidth, height: image.naturalHeight };
    });
    assert.ok(cursor.css.includes('%2339251b'));
    assert.deepEqual([cursor.width, cursor.height], [20, 24]);
    await textarea.fill('甲 A，\n🙂');
    assert.equal(await wordCount.textContent(), '4 字');
    await textarea.fill('补写周一。\n这是我的草稿。');
    assert.equal(await wordCount.textContent(), '12 字');
    assert.equal(writes.length, writesBeforeEdit);
    await page.keyboard.press('Escape');

    for (const kind of ['week', 'month']) {
      await page.locator(`[data-summary-kind="${kind}"]`).click();
      await chooseDate(page, today);
      if (kind === 'month') await dialog.getByText(yesterday + ' 起 · 1 篇').click();
      await dialog.getByText(yesterday + ' 日记').click();
      await dialog.locator('[data-summary-diaries] .summary-prose').filter({ hasText: /这是我的草稿/ }).waitFor();
      await textarea.fill(kind + ' 正文');
      await page.clock.fastForward(850);
      await dialog.getByText('已保存', { exact: true }).waitFor();
      assert.equal(await textarea.inputValue(), kind + ' 正文');
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize({ width: 390, height: 740 });
    await page.locator('[data-summary-open-entry]').click();
    await dialog.getByText('month 正文').waitFor();
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    await reader.press('Enter');
    assert.equal(await textarea.inputValue(), 'month 正文');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 950 });

    const other = await context.newPage();
    other.on('pageerror', error => errors.push(error.message));
    await other.clock.install({ time: new Date(today + 'T08:00:00Z') });
    const draftsDay = '2026-11-08';
    async function openDraftDay(tab, day) {
      await chooseDate(tab, day);
    }
    await other.goto(origin + '/admin/#/planning');
    await other.locator('[data-tab="summary"]').click();
    await page.locator('[data-summary-kind="day"]').click();
    await openDraftDay(page, draftsDay);
    await openDraftDay(other, draftsDay);
    await textarea.fill('甲标签页提交的日记');
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    const otherDialog = other.locator('.summary-dialog');
    await otherDialog.locator('textarea').fill('乙标签页尚未提交的草稿');
    await other.clock.fastForward(850);
    await otherDialog.getByText('已暂停自动保存，请核对版本。').waitFor();
    const conflictWriteCount = writes.length;
    await otherDialog.locator('textarea').fill('乙标签页核对前继续修改');
    await other.clock.fastForward(1000);
    assert.equal(writes.length, conflictWriteCount);
    await other.reload();
    await other.locator('[data-tab="summary"]').click();
    await openDraftDay(other, draftsDay);
    await otherDialog.getByText('已暂停自动保存，请核对版本。').waitFor();
    assert.equal(await otherDialog.locator('textarea').inputValue(), '乙标签页核对前继续修改');
    await otherDialog.getByRole('button', { name: '继续使用当前草稿' }).click();
    await otherDialog.getByText('已保存', { exact: true }).waitFor();
    assert.equal(entries.get('day' + draftsDay).body, '乙标签页核对前继续修改');

    const legacyDay = '2026-11-07';
    const legacyKey = 'qi-planning-summary-draft:day:' + legacyDay;
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({
      title: '', body: '旧版留下的草稿', revision: 0,
    })), legacyKey);
    await page.keyboard.press('Escape');
    await openDraftDay(page, legacyDay);
    await dialog.getByText('已恢复本地草稿').waitFor();
    assert.equal(await textarea.inputValue(), '旧版留下的草稿');
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key) !== null, legacyKey), true);
    await otherDialog.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await openDraftDay(other, legacyDay);
    await otherDialog.getByText('已恢复本地草稿').waitFor({ timeout: 5000 });
    assert.equal(await otherDialog.locator('textarea').inputValue(), '旧版留下的草稿');

    await textarea.fill('甲标签页编辑旧草稿后保存');
    await page.reload();
    await summaryTab.click();
    await openDraftDay(page, legacyDay);
    assert.equal(await textarea.inputValue(), '甲标签页编辑旧草稿后保存');
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    await openDraftDay(page, legacyDay);
    await dialog.getByText('甲标签页编辑旧草稿后保存').waitFor();
    assert.equal(await textarea.count(), 0);
    await other.reload();
    await other.locator('[data-tab="summary"]').click();
    await openDraftDay(other, legacyDay);
    await otherDialog.getByText('已暂停自动保存，请核对版本。').waitFor();
    assert.equal(await otherDialog.locator('textarea').inputValue(), '旧版留下的草稿');

    const fresh = await context.newPage();
    fresh.on('pageerror', error => errors.push(error.message));
    await fresh.clock.install({ time: new Date(today + 'T08:00:00Z') });
    await fresh.goto(origin + '/admin/#/planning');
    await fresh.locator('[data-tab="summary"]').click();
    await openDraftDay(fresh, legacyDay);
    const freshDialog = fresh.locator('.summary-dialog');
    const restoredInFreshTab = await freshDialog.locator('textarea, [data-summary-read-body]').first()
      .evaluate(el => el.tagName === 'TEXTAREA');
    await fresh.close();

    const retryDay = '2026-11-06';
    const retryEndpoint = prefix + '/day/' + retryDay;
    let reads = 0;
    const lateFailure = Promise.withResolvers();
    await page.route(origin + retryEndpoint, async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      reads += 1;
      if (reads === 1) return route.fulfill({ status: 503, json: { error: '测试：首次读取失败' } });
      if (reads === 2) return route.fallback();
      await lateFailure.promise;
      return route.fulfill({ status: 503, json: { error: '测试：迟到的读取失败' } });
    });
    await dialog.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await openDraftDay(page, retryDay);
    const retry = dialog.locator('[data-summary-retry-entry]');
    const submitted = await retry.evaluate((button, endpoint) => {
      let count = 0;
      const fetch = window.fetch;
      window.fetch = (...args) => {
        if (args[0].endsWith(endpoint)) count += 1;
        return fetch(...args);
      };
      try {
        button.click();
        button.click();
        return count;
      } finally {
        window.fetch = fetch;
      }
    }, retryEndpoint);
    await textarea.fill('读取重试后的正文');
    lateFailure.resolve();
    if (submitted > 1) await dialog.getByText(/迟到的读取失败/).waitFor({ timeout: 5000 });
    assert.deepEqual({ restoredInFreshTab, submitted }, { restoredInFreshTab: false, submitted: 1 });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(entries.get('day' + retryDay).body, '读取重试后的正文');

    const slowDay = '2026-11-05';
    const slowWrites = () => writes.filter(write => write.key === 'day' + slowDay);
    const firstWrite = Promise.withResolvers();
    holdWrite = firstWrite.promise;
    await openDraftDay(page, slowDay);
    await textarea.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    await textarea.fill('pin yin');
    await page.clock.fastForward(1000);
    assert.equal(slowWrites().length, 0);
    await textarea.fill('第一版');
    await textarea.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await page.clock.fastForward(850);
    await dialog.getByText('正在保存…').waitFor();
    await textarea.fill('慢网期间输入的中间版本');
    await page.clock.fastForward(1000);
    assert.equal(slowWrites().length, 1);
    await textarea.fill('慢网期间输入的第二版');
    await textarea.evaluate(el => { el.focus(); el.setSelectionRange(2, 2); });
    holdWrite = null;
    firstWrite.resolve();
    await dialog.getByText('等待自动保存…').waitFor();
    assert.equal(slowWrites().length, 1);
    await page.clock.fastForward(850);
    await dialog.getByText('已保存', { exact: true }).waitFor();
    assert.deepEqual(slowWrites().map(({ revision, body }) => [revision, body]),
      [[0, '第一版'], [1, '慢网期间输入的第二版']]);
    assert.equal(await textarea.evaluate(el => document.activeElement === el && el.selectionStart === 2), true);

    await textarea.fill('');
    await page.clock.fastForward(850);
    assert.equal(slowWrites().length, 2);
    await done.click();
    await keepDraft.click();
    await openDraftDay(page, slowDay);
    await dialog.getByText('已恢复本地草稿').waitFor();
    assert.equal(await textarea.inputValue(), '');
    assert.equal(entries.get('day' + slowDay).body, '慢网期间输入的第二版');

    const uncertainWrite = Promise.withResolvers();
    holdWrite = uncertainWrite.promise;
    loseSaveResponse = true;
    await textarea.fill('服务器收到但响应截断的第三版');
    await page.clock.fastForward(850);
    await dialog.getByText('正在保存…').waitFor();
    await textarea.fill('响应截断时继续输入的第四版');
    holdWrite = null;
    uncertainWrite.resolve();
    await dialog.getByText(/保存未确认/).waitFor();
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await dialog.getByText('已保存', { exact: true }).waitFor();
    assert.deepEqual(slowWrites().slice(2).map(({ revision, body }) => [revision, body]),
      [[2, '服务器收到但响应截断的第三版'], [3, '响应截断时继续输入的第四版']]);
    await dialog.getByLabel('标题（可选）').fill('\u0085  \uFEFF只改标题  \x1f');
    await page.clock.fastForward(850);
    await dialog.getByText('已保存', { exact: true }).waitFor();
    assert.equal(entries.get('day' + slowDay).title, '\uFEFF只改标题');
    assert.equal(entries.get('day' + slowDay).body, '响应截断时继续输入的第四版');
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(slowWrites().length, 5);
    assert.equal(slowWrites().at(-1).title, '\uFEFF只改标题');

    const revertDay = '2026-11-04';
    const revertKey = 'qi-planning-summary-draft:day:' + revertDay;
    entries.set('day' + revertDay, { kind: 'day', period_start: revertDay, title: '', body: '原来的内容', revision: 1 });
    const oldWrite = Promise.withResolvers();
    holdWrite = oldWrite.promise;
    await openDraftDay(page, revertDay);
    await edit.click();
    const started = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith(revertDay));
    await textarea.fill('未确认的新内容');
    await page.clock.fastForward(850);
    await started;
    await textarea.fill('原来的内容');
    await page.evaluate(({ key, oldBody }) => {
      const draft = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.setItem(key, JSON.stringify({ ...draft, submitted: { title: '', body: oldBody, revision: 1 } }));
    }, { key: revertKey, oldBody: '未确认的新内容' });
    await page.reload();
    await summaryTab.click();
    await openDraftDay(page, revertDay);
    await dialog.getByText('已恢复本地草稿，上一笔保存待确认。').waitFor();
    assert.equal(await textarea.inputValue(), '原来的内容');
    const restored = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), revertKey);
    assert.deepEqual(restored.submitted, [{ revision: 1, digest: digestOf('未确认的新内容') }]);
    assert.equal(entries.get('day' + revertDay).revision, 1);
    holdWrite = null;
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    oldWrite.resolve();
    assert.deepEqual(writes.filter(write => write.key === 'day' + revertDay)
      .map(({ revision, body, advance_revision }) => [revision, body, advance_revision]),
      [[1, '未确认的新内容', undefined], [1, '原来的内容', true]]);
    assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), revertKey), null);
    assert.equal(entries.get('day' + revertDay).body, '原来的内容');
    assert.equal(entries.get('day' + revertDay).revision, 2);

    const stalledDay = '2026-11-03';
    const stalledWrite = Promise.withResolvers();
    holdWrite = stalledWrite.promise;
    await openDraftDay(page, stalledDay);
    await textarea.fill('响应挂起时保留的草稿');
    await done.click();
    await dialog.getByText('正在保存…').waitFor();
    await keepDraft.click();
    await dialog.waitFor({ state: 'hidden' });
    await openDraftDay(page, stalledDay);
    await page.clock.fastForward(15_100);
    await dialog.getByText('已恢复本地草稿，上一笔保存待确认。').waitFor();
    assert.equal(await textarea.inputValue(), '响应挂起时保留的草稿');
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await dialog.getByText('正在保存…').waitFor();
    await page.clock.fastForward(15_100);
    await dialog.getByText(/保存未确认。网关响应超时/).waitFor();
    holdWrite = null;
    stalledWrite.resolve();
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await dialog.getByText('已保存', { exact: true }).waitFor();
    assert.equal(entries.get('day' + stalledDay).body, '响应挂起时保留的草稿');
    await done.click();
    await dialog.waitFor({ state: 'hidden' });

    const blankDay = '2026-11-02';
    const blankKey = 'qi-planning-summary-draft:day:' + blankDay;
    const lateCreate = Promise.withResolvers();
    holdWrite = lateCreate.promise;
    await openDraftDay(page, blankDay);
    const createStarted = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith(blankDay));
    await textarea.fill('正文清空前已经发出的写入');
    await page.clock.fastForward(850);
    await createStarted;
    await textarea.fill('   ');
    await page.clock.fastForward(15_100);
    await dialog.getByText(/保存未确认。网关响应超时/).waitFor();
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await dialog.getByText('上一笔保存仍待确认。填写正文后才能保存。').waitFor();
    await keepDraft.click();
    await dialog.waitFor({ state: 'hidden' });
    await page.reload();
    await summaryTab.click();
    await openDraftDay(page, blankDay);
    await dialog.getByText('已恢复本地草稿，上一笔保存待确认。').waitFor();
    assert.equal(await textarea.inputValue(), '   ');
    const blankDraft = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), blankKey);
    assert.equal(blankDraft.submitted[0].digest, digestOf('正文清空前已经发出的写入'));
    assert.equal(writes.filter(write => write.key === 'day' + blankDay).length, 1);
    holdWrite = null;
    lateCreate.resolve();
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await dialog.getByText('填写正文后会自动保存。').waitFor();
    assert.equal(await textarea.inputValue(), '   ');
    const settledBlankDraft = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), blankKey);
    assert.equal(settledBlankDraft.revision, 1);
    assert.equal(settledBlankDraft.submitted, null);
    assert.equal(writes.filter(write => write.key === 'day' + blankDay).length, 1);
    await keepDraft.click();
    await dialog.waitFor({ state: 'hidden' });

    const editDuringRetryDay = '2026-11-01';
    const editDuringRetryKey = 'qi-planning-summary-draft:day:' + editDuringRetryDay;
    const retryUrl = origin + prefix + '/day/' + editDuringRetryDay;
    const previousBody = '查询前已经保存的正文';
    const firstBody = '可能迟到的第一笔写入';
    const secondBody = '核对期间输入的正文';
    entries.set('day' + editDuringRetryDay,
      { kind: 'day', period_start: editDuringRetryDay, title: '', body: previousBody, revision: 1 });

    const lateFirstWrite = Promise.withResolvers();
    holdWrite = lateFirstWrite.promise;
    await openDraftDay(page, editDuringRetryDay);
    await reader.click();
    const firstWriteStarted = page.waitForRequest(request => request.url() === retryUrl && request.method() === 'PUT');
    await textarea.fill(firstBody);
    await page.clock.fastForward(850);
    await firstWriteStarted;
    await page.clock.fastForward(15_100);
    await dialog.getByText(/保存未确认。网关响应超时/).waitFor();

    const retryReadStarted = Promise.withResolvers();
    const retryRead = Promise.withResolvers();
    const delayRetryRead = async route => {
      if (route.request().method() === 'GET') {
        retryReadStarted.resolve();
        await retryRead.promise;
      }
      return route.fallback();
    };
    await page.route(retryUrl, delayRetryRead);
    await dialog.getByRole('button', { name: '重试保存' }).click();
    await retryReadStarted.promise;
    await textarea.fill(secondBody);
    retryRead.resolve();
    await dialog.getByText('等待自动保存…').waitFor();
    await page.unroute(retryUrl, delayRetryRead);

    await textarea.fill(previousBody);
    const reverted = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), editDuringRetryKey);
    assert.equal(reverted.body, previousBody);
    assert.deepEqual(reverted.submitted.map(write => write.digest), [digestOf(firstBody)]);
    const lateSecondWrite = Promise.withResolvers();
    holdWrite = lateSecondWrite.promise;
    const secondWriteStarted = page.waitForRequest(request => request.url() === retryUrl && request.method() === 'PUT');
    await textarea.fill(secondBody);
    await page.clock.fastForward(850);
    await secondWriteStarted;
    await textarea.fill(previousBody);
    const duringSecondWrite = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), editDuringRetryKey);
    assert.deepEqual(duringSecondWrite.submitted.map(write => write.digest), [digestOf(firstBody), digestOf(secondBody)]);

    await done.click();
    holdWrite = null;
    lateFirstWrite.resolve();
    lateSecondWrite.resolve();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(entries.get('day' + editDuringRetryDay).body, previousBody);
    assert.deepEqual(writes.filter(write => write.key === 'day' + editDuringRetryDay).map(({ revision, body }) => [revision, body]),
      [[1, firstBody], [1, secondBody], [2, previousBody]]);
    assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), editDuringRetryKey), null);

    const quotaKey = 'qi-planning-summary-draft:day:' + today;
    const largeBody = index => String(index) + '文'.repeat(49_990);
    failingDay = today;
    await openDraftDay(page, today);
    for (let index = 0; index < 70; index += 1) {
      await textarea.fill(largeBody(index));
      if (index === 0) await page.clock.fastForward(850);
      else await dialog.getByRole('button', { name: '重试保存' }).click();
      await dialog.getByText(/保存未确认。.*临时无法保存/).waitFor();
    }
    const rawDraft = await page.evaluate(key => sessionStorage.getItem(key), quotaKey);
    const quotaDraft = JSON.parse(rawDraft);
    assert.equal(quotaDraft.body, largeBody(69));
    assert.ok(rawDraft.length < quotaDraft.body.length + 7_000);
    assert.equal(quotaDraft.submitted.length, 65);
    assert.deepEqual(quotaDraft.submitted[0], { revision: 0 });
    assert.equal(quotaDraft.submitted.at(-1).digest, digestOf(largeBody(69)));
    assert.equal(quotaDraft.submitted.some(write => 'body' in write), false);
    await keepDraft.click();
    await dialog.waitFor({ state: 'hidden' });
    await page.reload();
    await summaryTab.click();
    await openDraftDay(page, today);
    await dialog.getByText('已恢复本地草稿，上一笔保存待确认。').waitFor();
    assert.equal(await textarea.inputValue(), largeBody(69));

    // Simulate a late write after recovery. Its digest should allow the latest draft to continue.
    failingDay = null;
    entries.set('day' + today, { kind: 'day', period_start: today, title: '', body: largeBody(67), revision: 1 });
    await done.click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(entries.get('day' + today).body, largeBody(69));
    assert.equal(entries.get('day' + today).revision, 2);

    const insecureOrigin = 'http://summary.test';
    await context.route(insecureOrigin + '/**', respond);
    const insecure = await context.newPage();
    insecure.on('pageerror', error => errors.push(error.message));
    await insecure.clock.install({ time: new Date(today + 'T08:00:00Z') });
    await insecure.goto(insecureOrigin + '/admin/#/planning');
    assert.equal(await insecure.evaluate(() => !!crypto.subtle), false);
    await insecure.locator('[data-tab="summary"]').click();
    await openDraftDay(insecure, today);
    const insecureDialog = insecure.locator('.summary-dialog');
    await insecureDialog.locator('[data-summary-read-body]').click();
    failingDay = today;
    for (let index = 0; index < 4; index += 1) {
      await insecureDialog.locator('textarea').fill('无摘要的正文 ' + index);
      if (index === 0) await insecure.clock.fastForward(850);
      else await insecureDialog.getByRole('button', { name: '重试保存' }).click();
      await insecureDialog.getByText(/保存未确认。.*临时无法保存/).waitFor();
    }
    const insecureDraft = await insecure.evaluate(key => JSON.parse(sessionStorage.getItem(key)), quotaKey);
    assert.deepEqual(insecureDraft.submitted.map(write => write.body), [undefined, '无摘要的正文 2', '无摘要的正文 3']);
    // A pruned write may still land. Treat it as a conflict and preserve the newer local text.
    failingDay = null;
    entries.set('day' + today, { kind: 'day', period_start: today, title: '', body: '无摘要的正文 0', revision: 3 });
    await insecure.reload();
    await insecure.locator('[data-tab="summary"]').click();
    await openDraftDay(insecure, today);
    await insecureDialog.getByText('已暂停自动保存，请核对版本。').waitFor();
    assert.equal(await insecureDialog.locator('textarea').inputValue(), '无摘要的正文 3');
    assert.equal(entries.get('day' + today).body, '无摘要的正文 0');
    await insecure.close();
    assert.deepEqual(errors, []);
    console.log('每日总结浏览器验证通过');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
