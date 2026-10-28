const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const base = process.argv[2] || 'http://127.0.0.1:8880';
const output = path.resolve(process.argv[3] || 'codex/临时验证/人设多方案-20261028');
const headers = { Authorization: 'Bearer local-persona-preview' };

(async () => {
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await context.addInitScript(() => localStorage.setItem('qi-token', 'local-persona-preview'));
  const page = await context.newPage();
  const errors = [], results = [];
  page.on('pageerror', error => errors.push(error.message));
  const url = c => base + '/admin/api/persona/channels/' + c;
  const get = async c => {
    const response = await context.request.get(url(c), { headers });
    assert.equal(response.status(), 200);
    return response.json();
  };
  const group = c => page.locator(`[data-persona-group="${c}"]`);
  const card = (c, id) => group(c).locator(`[data-profile-id="${id}"]`);
  const ready = () => group('sky').waitFor();
  const editor = c => page.locator(c === 'default' ? '#ed-content' : '#channel-persona-content');
  const save = async () => {
    await page.locator('.modal [data-save]').click();
    await page.locator('.modal').waitFor({ state: 'detached' });
    await ready();
  };
  try {
    await context.request.post(base + '/_test/control', { data: { reset: true } });
    await page.goto(base + '/admin/index.html#/persona');
    await ready();
    assert.equal(await page.locator('.tabs .tab').count(), 3);
    for (const channel of ['default', 'qq', 'sky']) {
      const initial = await get(channel);
      const otherBefore = {};
      for (const other of ['default', 'qq', 'sky'].filter(c => c !== channel)) otherBefore[other] = await get(other);
      await group(channel).locator('[data-act="add-channel"]').click();
      assert.equal(await editor(channel).inputValue(), '');
      await page.locator('#persona-name').fill('候选-' + channel);
      await save();
      let doc = await get(channel);
      assert.equal(doc.profiles.length, 2);
      const added = doc.profiles.find(p => p.id !== initial.active_id);
      assert.equal(added.content, '');
      assert.equal(added.is_active, false);
      assert.equal(doc.active_id, initial.active_id);
      assert.equal(await card(channel, added.id).locator('[data-act="activate-channel"]').isDisabled(), true);
      await card(channel, added.id).getByRole('button', { name: '编辑', exact: true }).click();
      await editor(channel).fill('new-persona-' + channel);
      await save();
      assert.equal((await get(channel)).active_id, initial.active_id);
      await card(channel, added.id).locator('[data-act="activate-channel"]').click();
      await page.waitForFunction(({ c, id }) => document.querySelector(`[data-persona-group="${c}"] [data-profile-id="${id}"] [data-act="activate-channel"]`)?.textContent === '启用中', { c: channel, id: added.id });
      doc = await get(channel);
      assert.equal(doc.active_id, added.id);
      assert.equal(doc.content, 'new-persona-' + channel);
      assert.equal(doc.profiles.filter(p => p.is_active).length, 1);
      assert.equal(await group(channel).getByRole('button', { name: '停用', exact: true }).count(), 0);
      for (const [other, old] of Object.entries(otherBefore)) assert.deepEqual(await get(other), old);
      await page.reload();
      await ready();
      assert.equal((await get(channel)).active_id, added.id);
      results.push(`${channel}: create blank/inactive, edit, exclusive activate, refresh and channel isolation`);
    }

    for (const channel of ['default', 'qq', 'sky']) {
      const before = await get(channel);
      await group(channel).locator('[data-act="add-channel"]').click();
      await page.locator('#persona-name').fill('首次保存回执丢失-' + channel);
      let lost = false;
      const drop = async route => {
        if (route.request().method() !== 'POST' || lost) return route.continue();
        lost = true;
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
      };
      await page.route('**/admin/api/persona/channels/' + channel, drop);
      await page.locator('.modal [data-save]').click();
      await page.locator('#channel-persona-error').filter({ hasText: '草稿已保留' }).waitFor();
      await page.waitForFunction(() => document.querySelector('.modal [data-save]')?.disabled === false);
      await editor(channel).fill('continued-after-create-' + channel);
      await page.locator('#persona-name').fill('继续编辑的新名称-' + channel);
      await save();
      const doc = await get(channel);
      assert.equal(doc.profiles.length, before.profiles.length + 1);
      assert.equal(doc.active_id, before.active_id);
      assert.equal(doc.profiles.find(p => p.name === '继续编辑的新名称-' + channel).content, 'continued-after-create-' + channel);
      await page.unroute('**/admin/api/persona/channels/' + channel, drop);
      results.push(`${channel}: lost create receipt recovers the same identity without duplicating profiles`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.toast').evaluateAll(nodes => nodes.forEach(node => node.remove()));
    await page.screenshot({ path: path.join(output, 'collections-mobile.png'), fullPage: true, animations: 'disabled' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.screenshot({ path: path.join(output, 'collections-desktop.png'), fullPage: true, animations: 'disabled' });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'night'; });
    await page.screenshot({ path: path.join(output, 'collections-night.png'), fullPage: true, animations: 'disabled' });
    results.push('multi-profile mobile, desktop and night layouts without overflow');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'collections-browser-results.json'), JSON.stringify({ results, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, results, errors }) + '\n');
  } catch (error) {
    await page.screenshot({ path: path.join(output, 'collections-failure.png'), animations: 'disabled' });
    throw error;
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
