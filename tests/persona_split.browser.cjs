// Actual admin shell and token-protected API with a local synthetic store only.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const base = process.argv[2] || 'http://127.0.0.1:8878';
const output = path.resolve(process.argv[3] || 'codex/临时验证/人设注入拆分-20261028');
const token = 'local-persona-preview';
const headers = { Authorization: 'Bearer ' + token };

(async () => {
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [], results = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await context.addInitScript(value => localStorage.setItem('qi-token', value), token);
  const read = async channel => {
    const response = await context.request.get(base + '/admin/api/persona/channels/' + channel, { headers });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const defaults = async () => {
    const response = await context.request.get(base + '/admin/api/persona/channels/default', { headers });
    assert.equal(response.status(), 200);
    return [await response.json()];
  };
  const ready = async () => {
    await page.locator('[data-persona-channel="qq"] [data-act="edit-channel"]').waitFor();
    await page.locator('[data-persona-channel="sky"] [data-act="edit-channel"]').waitFor();
  };
  const open = async channel => {
    await page.locator(`[data-persona-channel="${channel}"] [data-act="edit-channel"]`).click();
    await page.locator('#channel-persona-content').waitFor();
  };
  const save = async () => {
    await page.locator('.modal [data-save]').click();
    await page.locator('.modal').waitFor({ state: 'detached' });
    await ready();
  };
  try {
    await context.request.post(base + '/_test/control', { data: { reset: true, fail: false } });
    await page.goto(base + '/admin/index.html#/persona');
    await ready();
    const original = (await defaults())[0].content;
    assert.equal((await read('qq')).content, original);
    assert.equal((await read('sky')).content, original);
    const titles = await page.locator('.mem-card .mem-title').allTextContents();
    assert.ok(titles[0].includes('默认人设') && titles[1].includes('QQBot 人设') && titles[2].includes('光遇人设'));
    assert.equal(await page.locator('.tabs .tab').count(), 3);
    await page.screenshot({ path: path.join(output, 'persona-initial-desktop.png'), fullPage: true, animations: 'disabled' });
    results.push('three same-page cards, copied text, unchanged tabs');

    const qqText = '  QQ独立正文\n</textarea><script>window.personaInjected=true</script>\n末尾空格  ';
    await open('qq');
    assert.equal(await page.locator('#channel-persona-content').inputValue(), original);
    await page.locator('#channel-persona-content').fill(qqText);
    await save();
    assert.equal((await read('qq')).content, qqText);
    assert.equal((await read('sky')).content, original);
    assert.equal((await defaults())[0].content, original);
    await open('qq');
    assert.equal(await page.locator('#channel-persona-content').inputValue(), qqText);
    assert.equal(await page.evaluate(() => window.personaInjected), undefined);
    await page.locator('.modal [data-cancel]').click();
    results.push('QQ saves exact whitespace/HTML safely without changing default or Sky');

    await open('sky');
    const draft = '  光遇草稿\n保存失败时仍然保留  ';
    await page.locator('#channel-persona-content').fill(draft);
    await context.request.post(base + '/_test/control', { data: { fail: true } });
    await page.locator('.modal [data-save]').click();
    await page.locator('#channel-persona-error').filter({ hasText: '草稿已保留' }).waitFor();
    assert.equal(await page.locator('#channel-persona-content').inputValue(), draft);
    assert.equal(await page.locator('.modal [data-save]').isEnabled(), true);
    await context.request.post(base + '/_test/control', { data: { fail: false } });
    await save();
    assert.equal((await read('sky')).content, draft);
    assert.equal((await read('qq')).content, qqText);
    results.push('Sky failed save preserves draft and retries successfully');

    await open('sky');
    await page.locator('#channel-persona-content').fill('stale browser draft');
    const current = await read('sky');
    const concurrent = await context.request.put(base + '/admin/api/persona/channels/sky', {
      headers, data: { content: '另一窗口的新内容', updated_at: current.updated_at },
    });
    assert.equal(concurrent.status(), 200);
    await page.locator('.modal [data-save]').click();
    await page.locator('#channel-persona-error').filter({ hasText: '草稿已保留' }).waitFor();
    assert.equal(await page.locator('#channel-persona-content').inputValue(), 'stale browser draft');
    assert.equal((await read('sky')).content, '另一窗口的新内容');
    await page.locator('.modal [data-cancel]').click();
    await open('sky');
    assert.equal(await page.locator('#channel-persona-content').inputValue(), '另一窗口的新内容');
    await page.locator('.modal [data-cancel]').click();
    results.push('stale browser editor cannot overwrite a newer save');

    await page.locator('.mem-card').first().locator('[data-act="edit"]').click();
    await page.locator('#ed-content').fill('  新默认人设正文\n  保留排版  ');
    await page.locator('.modal [data-save]').click();
    await page.locator('.modal').waitFor({ state: 'detached' });
    await ready();
    assert.equal((await defaults())[0].content, '  新默认人设正文\n  保留排版  ');
    assert.equal((await read('qq')).content, qqText);
    assert.equal((await read('sky')).content, '另一窗口的新内容');
    await page.reload();
    await ready();
    assert.equal((await read('qq')).content, qqText);
    results.push('default editing and page refresh keep both independent personas');

    await context.request.post(base + '/_test/control', { data: { fail: true } });
    await page.reload();
    await page.locator('[data-persona-channel="qq"] [data-act="reload-persona"]').waitFor();
    assert.equal(await page.locator('[data-persona-channel="qq"] [data-act="edit-channel"]').count(), 0);
    await context.request.post(base + '/_test/control', { data: { fail: false } });
    await page.locator('[data-persona-channel="qq"] [data-act="reload-persona"]').click();
    await ready();
    results.push('failed read is visible and retry restores editing without blank saves');

    let releaseRead, announceRead;
    const readGate = new Promise(resolve => { releaseRead = resolve; });
    const readStarted = new Promise(resolve => { announceRead = resolve; });
    let holdOne = true;
    const holdRead = async route => {
      if (holdOne && route.request().method() === 'GET') {
        holdOne = false;
        announceRead();
        await readGate;
      }
      await route.continue();
    };
    await page.route('**/admin/api/persona/channels/sky*', holdRead);
    await page.locator('[data-persona-channel="sky"] [data-act="edit-channel"]').click();
    await readStarted;
    await page.evaluate(() => { location.hash = '#/persona?tab=persona'; });
    await ready();
    const readFinished = page.waitForResponse(response => response.url().includes('/persona/channels/sky'));
    releaseRead();
    await readFinished;
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.modal').count(), 0);
    await page.unroute('**/admin/api/persona/channels/sky*', holdRead);
    results.push('late editor read cannot reopen a dialog after page remount');

    await page.evaluate(() => { document.documentElement.dataset.theme = 'night'; });
    await page.screenshot({ path: path.join(output, 'persona-night-desktop.png'), fullPage: true, animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'day'; });
    await ready();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await open('sky');
    await page.locator('#channel-persona-content').fill('手机上的光遇人设');
    await page.screenshot({ path: path.join(output, 'persona-mobile-editor.png'), fullPage: true, animations: 'disabled' });
    await save();
    assert.equal((await read('sky')).content, '手机上的光遇人设');
    await page.screenshot({ path: path.join(output, 'persona-mobile.png'), fullPage: true, animations: 'disabled' });
    results.push('night theme and 390px mobile editing, no horizontal overflow');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'browser-results.json'), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, results, errors }) + '\n');
  } finally {
    await context.request.post(base + '/_test/control', { data: { fail: false } });
    await browser.close();
  }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
