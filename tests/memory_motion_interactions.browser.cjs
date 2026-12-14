// Real UI against RAM-only preview endpoints, with gates for request feedback.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const { server } = require('../tools/preview_memory.cjs');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const output = path.resolve(__dirname, 'memory-motion-20261028');
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };
const flush = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

(async () => {
  let browser;
  const errors = [], results = [];
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/admin/`;
    await fs.mkdir(output, { recursive: true });
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base + '#/memories?memory=501');
    await page.locator('.memory-content').first().waitFor();
    await page.waitForTimeout(400);

    // Reordering keeps the list rendered during requests and moves surviving cards.
    const sorting = gate();
    await page.route('**/admin/api/data/memories?*', async route => {
      if (new URL(route.request().url()).searchParams.get('order') === 'importance') await sorting.promise;
      await route.continue();
    });
    await page.selectOption('#lib-sort', 'importance', { force: true });
    assert.equal(await page.locator('#lib-list .mem-card').count(), 20);
    sorting.release();
    await page.waitForFunction(() => [...document.querySelectorAll('#lib-list .mem-card')]
      .some(el => el.getAnimations().some(animation => animation.playState === 'running')));
    await page.waitForFunction(() => document.querySelector('#lib-list .mem-card:nth-child(2)')?.dataset.id === '506');
    await page.unroute('**/admin/api/data/memories?*');
    results.push('sort preserves cards and animates surviving rows');

    const all = page.locator('.subtab[data-tab="all"]');
    const verified = page.locator('.subtab[data-tab="verified"]');
    await verified.click();
    await flush(page);
    const tabs = await verified.evaluate(el => ({ expected: el.offsetLeft,
      actual: parseFloat(el.parentElement.style.getPropertyValue('--memory-tab-x')) }));
    assert.equal(tabs.actual, tabs.expected);
    await all.click();
    results.push('gold indicator follows selected library tab');

    const more = page.locator('.memory-more');
    await more.locator('summary').click();
    await page.waitForTimeout(70);
    assert.equal(await more.evaluate(el => el.open), true);
    await more.locator('summary').click();
    await page.waitForTimeout(300);
    assert.equal(await more.evaluate(el => el.open), false);
    assert.equal(await more.evaluate(el => el.style.overflow), '');
    await more.locator('summary').click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await flush(page);
    assert.equal(await more.evaluate(el => el.open), true);
    assert.equal(await more.evaluate(el => el.style.overflow), '');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    results.push('details reverse mid-animation and settle on reduced-motion change');

    // Only an actual completed refresh may produce its completion checkmark.
    const refreshGate = gate();
    await page.route('**/admin/api/data/memories?*', async route => { await refreshGate.promise; await route.continue(); });
    const refresh = page.locator('[data-act="refresh"]');
    await refresh.click();
    await page.locator('[data-act="refresh"].memory-is-loading').waitFor();
    assert.equal(await refresh.getAttribute('aria-busy'), 'true');
    refreshGate.release();
    await page.locator('[data-act="refresh"].memory-is-success').waitFor();
    await page.unroute('**/admin/api/data/memories?*');
    results.push('refresh spinner and completion follow the real response');

    const saveGate = gate();
    await page.route('**/memories/501/edit', async route => { await saveGate.promise; await route.continue(); });
    await page.locator('[data-act="mem-edit"]').click();
    await page.locator('#mf-title').fill('动效验证：写入本地测试记忆');
    await page.locator('.modal [data-submit]').click();
    await page.locator('.modal [data-submit].memory-is-loading').waitFor();
    assert.equal(await page.locator('.modal [data-submit].memory-is-success').count(), 0);
    saveGate.release();
    await page.locator('.modal [data-submit].memory-is-success').waitFor();
    await page.locator('.detail-title').filter({ hasText: '动效验证：写入本地测试记忆' }).waitFor();
    await page.unroute('**/memories/501/edit');
    const saved = await context.request.get(base.replace('/admin/', '') + '/admin/api/data/memories/501',
      { headers: { Authorization: 'Bearer local-log-preview' } });
    assert.equal((await saved.json()).data[0].title, '动效验证：写入本地测试记忆');
    results.push('save acknowledgement occurs after a successful RAM-only write');

    await page.route('**/memories/501/archive', route => route.fulfill({ status: 503, json: { error: 'fixture failure' } }));
    await page.locator('[data-act="mem-archive"]').click();
    await page.locator('[data-ok]').click();
    await page.getByText(/操作失败/).waitFor();
    assert.equal(await page.locator('[data-act="open-mem"][data-id="501"]').count(), 1);
    assert.equal(await page.locator('[data-act="mem-archive"]').isEnabled(), true);
    await page.unroute('**/memories/501/archive');
    results.push('failed archive preserves the card and allows retry');

    await page.locator('[data-act="mem-archive"]').click();
    await page.locator('[data-ok]').click();
    await page.waitForFunction(() => document.querySelector('[data-act="open-mem"][data-id="501"]')
      ?.getAnimations().some(animation => animation.playState === 'running'));
    await page.locator('[data-act="open-mem"][data-id="501"]').waitFor({ state: 'detached' });
    await page.locator('[data-act="mem-restore"]').waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(output, 'archive-completed.png') });
    results.push('successful archive collapses card and refreshes authoritative state');

    await context.close();
    for (const width of [1024, 390]) {
      const dragContext = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: 'no-preference',
        ...(width <= 480 ? { isMobile: true, hasTouch: true } : {}) });
      const dragPage = await dragContext.newPage();
      dragPage.on('pageerror', error => errors.push(error.message));
      await dragPage.goto(base + '#/memories?memory=502');
      await dragPage.locator('.memory-content').first().waitFor();
      await dragPage.waitForTimeout(400);
      const panel = dragPage.locator('.detail-panel');
      const normalShadow = await panel.evaluate(el => getComputedStyle(el).boxShadow);
      const target = await dragPage.locator(width <= 480 ? '.detail-sheet-handle' : '.detail-title').boundingBox();
      await dragPage.mouse.move(target.x + 40, target.y + 10);
      await dragPage.mouse.down();
      await dragPage.mouse.move(target.x + 45, target.y + 25, { steps: 5 });
      await dragPage.waitForTimeout(180);
      assert.equal(await panel.evaluate(el => el.classList.contains('detail-dragging')), true);
      assert.notEqual(await panel.evaluate(el => getComputedStyle(el).boxShadow), normalShadow);
      await dragPage.mouse.up();
      await dragPage.waitForTimeout(200);
      assert.equal(await panel.evaluate(el => getComputedStyle(el).boxShadow), normalShadow);
      results.push(`${width}: drag deepens shadow and restores it after release`);
      await dragContext.close();
    }
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, errors }) + '\n');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  process.stderr.write(JSON.stringify({ operation: 'memory_motion_interactions', stack: error.stack }) + '\n');
  process.exitCode = 1;
});
