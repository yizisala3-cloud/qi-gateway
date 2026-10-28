// Regression for BUG-01/02 using the real local page/API and synthetic data.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const base = process.argv[2] || 'http://127.0.0.1:8880';
const output = path.resolve(process.argv[3] || 'codex/临时验证/人设两项修复-20261028');
const headers = { Authorization: 'Bearer local-persona-preview' };
const normalize = text => text.replace(/\r\n?/g, '\n');

(async () => {
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  const results = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await context.addInitScript(() => localStorage.setItem('qi-token', 'local-persona-preview'));
  const url = channel => base + '/admin/api/persona/channels/' + channel;
  const get = async channel => {
    const response = await context.request.get(url(channel), { headers });
    assert.equal(response.status(), 200);
    const body = await response.json();
    return body;
  };
  const put = async (channel, content) => {
    const before = await get(channel);
    const response = await context.request.put(url(channel), { headers, data: { content, updated_at: before.updated_at } });
    assert.equal(response.status(), 200);
  };
  const ready = () => page.locator('[data-persona-channel="sky"] [data-act="edit-channel"]').waitFor();
  const enter = async () => { await page.goto(base + '/admin/index.html#/persona'); await ready(); };
  const open = async channel => {
    if (channel === 'default') await page.locator('.mem-card').first().locator('[data-act="edit"]').click();
    else await page.locator(`[data-persona-channel="${channel}"] [data-act="edit-channel"]`).click();
    const editor = page.locator(channel === 'default' ? '#ed-content' : '#channel-persona-content');
    await editor.waitFor();
    return editor;
  };
  const save = async () => {
    await page.locator('.modal [data-save]').click();
    await page.locator('.modal').waitFor({ state: 'detached' });
    await ready();
  };
  const feedback = text => page.locator('#channel-persona-error').filter({ hasText: text }).waitFor();
  const cancel = () => page.locator('.modal [data-cancel]').click();
  try {
    await context.request.post(base + '/_test/control', { data: { reset: true } });
    const samples = [
      ['one-leading-LF', '\nmiddle\n  末尾  '],
      ['multiple-leading-LF', '\n\n\nmiddle\n  末尾  '],
      ['CRLF', '\r\n\r\n第一行\r\nmiddle\r\n  '],
      ['mixed-endings', '\r\n第一行\nmiddle\r尾行\r\n  '],
      ['CR', '\rmiddle\r  '],
      ['HTML-text', '\n</textarea><script>window.injected=true</script>\r\nmiddle\r\n  '],
    ];
    for (const channel of ['default', 'qq', 'sky']) {
      for (const [label, original] of samples) {
        await put(channel, original);
        const others = Object.fromEntries(await Promise.all(['default', 'qq', 'sky'].filter(x => x !== channel)
          .map(async other => [other, (await get(other)).content])));
        await enter();
        let editor = await open(channel);
        assert.equal(await editor.inputValue(), normalize(original));
        await save();
        assert.equal((await get(channel)).content, original);
        editor = await open(channel);
        await editor.fill(normalize(original).replace('middle', 'edited-middle'));
        await save();
        assert.equal((await get(channel)).content, original.replace('middle', 'edited-middle'));
        assert.equal(await page.evaluate(() => window.injected), undefined);
        for (const [other, content] of Object.entries(others)) assert.equal((await get(other)).content, content);
        results.push(`${channel}: ${label}, unchanged/middle edit, exact source and channel isolation`);
      }
    }

    for (const channel of ['qq', 'sky']) {
      for (const failure of ['invalid-json', 'connection-reset', 'two-lost-receipts']) {
        await put(channel, 'original-' + channel);
        await enter();
        const editor = await open(channel);
        let remaining = failure === 'two-lost-receipts' ? 2 : 1;
        const statuses = [];
        const lose = async route => {
          if (route.request().method() !== 'PUT') return route.continue();
          const response = await route.fetch();
          statuses.push(response.status());
          if (remaining-- > 0) {
            if (failure === 'connection-reset') await route.abort('connectionreset');
            else await route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
          } else await route.fulfill({ response });
        };
        await page.route('**/admin/api/persona/channels/' + channel, lose);
        const count = failure === 'two-lost-receipts' ? 2 : 1;
        for (let attempt = 0; attempt < count; attempt++) {
          await editor.fill('committed-but-lost-' + attempt);
          await page.locator('.modal [data-save]').click();
          await feedback('草稿已保留');
          await page.waitForFunction(() => document.querySelector('.modal [data-save]')?.disabled === false);
          await page.locator('.modal [data-reload]').waitFor();
          assert.equal((await get(channel)).content, 'committed-but-lost-' + attempt);
        }
        await editor.fill('continued-current-draft');
        await save();
        assert.equal((await get(channel)).content, 'continued-current-draft');
        assert.deepEqual(statuses, Array(count + 1).fill(200));
        await page.unroute('**/admin/api/persona/channels/' + channel, lose);
        results.push(`${channel}: ${failure}, continued draft saved after automatic read verification`);
      }

      await put(channel, 'before-reload-test');
      await enter();
      let editor = await open(channel);
      let loseOnce = true;
      const lose = async route => {
        if (route.request().method() !== 'PUT' || !loseOnce) return route.continue();
        loseOnce = false;
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
      };
      await page.route('**/admin/api/persona/channels/' + channel, lose);
      await editor.fill('saved-before-reload');
      await page.locator('.modal [data-save]').click();
      await feedback('草稿已保留');
      await editor.fill('current-unsaved-draft');
      await context.request.post(base + '/_test/control', { data: { fail: true } });
      await page.locator('.modal [data-reload]').click();
      await feedback('重新读取失败');
      assert.equal(await editor.inputValue(), 'current-unsaved-draft');
      await context.request.post(base + '/_test/control', { data: { fail: false } });
      await page.locator('.modal [data-reload]').click();
      await feedback('已核对上次保存成功');
      assert.equal(await editor.inputValue(), 'current-unsaved-draft');
      assert.equal((await get(channel)).content, 'saved-before-reload');
      await save();
      assert.equal((await get(channel)).content, 'current-unsaved-draft');
      await page.unroute('**/admin/api/persona/channels/' + channel, lose);
      results.push(`${channel}: explicit reread failure/retry retains draft without auto-writing`);

      await enter();
      editor = await open(channel);
      await editor.fill('draft-awaiting-conflict-choice');
      const latest = '\r\n另一个窗口的最新正文\r\n  ';
      await put(channel, latest);
      await page.locator('.modal [data-save]').click();
      await feedback('409');
      await page.locator('.modal [data-reload]').click();
      await page.locator('#channel-persona-conflict').waitFor();
      assert.equal(await editor.inputValue(), 'draft-awaiting-conflict-choice');
      assert.equal(await page.locator('#channel-persona-latest').inputValue(), normalize(latest));
      await page.locator('.modal [data-save]').click();
      await feedback('检测到其他版本');
      assert.equal((await get(channel)).content, latest);
      await page.locator('[data-use-latest]').click();
      assert.equal(await editor.inputValue(), normalize(latest));
      await save();
      assert.equal((await get(channel)).content, latest);
      results.push(`${channel}: real conflict blocks silent overwrite; explicit adoption keeps exact source`);

      await enter();
      editor = await open(channel);
      await editor.fill('explicit-overwrite-draft');
      await put(channel, 'external-version-1');
      await page.locator('.modal [data-save]').click();
      await feedback('409');
      await page.locator('.modal [data-reload]').click();
      await page.locator('#channel-persona-conflict').waitFor();
      await put(channel, 'external-version-2');
      await page.locator('[data-overwrite]').click();
      await feedback('409');
      assert.equal((await get(channel)).content, 'external-version-2');
      assert.equal(await editor.inputValue(), 'explicit-overwrite-draft');
      await page.locator('.modal [data-reload]').click();
      await page.locator('#channel-persona-conflict').waitFor();
      if (channel === 'sky') {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.locator('.toast').evaluateAll(nodes => nodes.forEach(node => node.remove()));
        await page.locator('#channel-persona-conflict').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(output, 'conflict-mobile.png'), fullPage: true, animations: 'disabled' });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.setViewportSize({ width: 1440, height: 1100 });
      }
      await page.locator('[data-overwrite]').click();
      await page.locator('.modal').waitFor({ state: 'detached' });
      assert.equal((await get(channel)).content, 'explicit-overwrite-draft');
      results.push(`${channel}: explicit overwrite still checks the reviewed version and rejects newer changes`);
    }
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'recovery-browser-results.json'), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, errors, results }) + '\n');
  } catch (error) {
    await page.screenshot({ path: path.join(output, 'failure.png'), animations: 'disabled' });
    throw error;
  } finally {
    await context.request.post(base + '/_test/control', { data: { fail: false } });
    await browser.close();
  }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
