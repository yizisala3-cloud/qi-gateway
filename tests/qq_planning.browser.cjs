// Actual dashboard UI against an in-memory API. Never reads .env or contacts QQ.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { server: baseServer } = require('../tools/preview_planning.cjs');
const baseHandler = baseServer.listeners('request')[0];
const output = path.resolve(process.argv[2] || 'tests/qq-planning-20261029-browser');
const preferences = new Map();
const writes = [];
let failRead = false, failSave = false, loseSave = false;
const flags = { enabled: true, proactive_enabled: false, planning_enabled: false, planning_paused: false,
  configured: true, proactive_configured: true, running: true, connected: true, writable: true,
  timezone: 'Asia/Shanghai', active_start: '08:00', active_end: '24:00', daily_limit: 30,
  owner_paused: true, silence_until: 0, error: '', planning_counter: { day: '2026-10-29', count: 2 } };
function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const reminder = url.pathname.match(/^\/admin\/api\/planning\/tasks\/(\d+)\/qq-reminders$/);
    if (reminder) {
      const id = Number(reminder[1]);
      let value = preferences.get(id) || { task_id: id, start: false, end: false, version: 0 };
      if (req.method === 'GET') return json(res, failRead ? { error: '模拟读取失败' } : value, failRead ? 503 : 200);
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      writes.push({ id, body });
      if (failSave) return json(res, { error: '模拟保存失败' }, 503);
      if (body.version !== value.version) return json(res, { error: '设置已改变' }, 409);
      value = { task_id: id, start: body.start, end: body.end, version: value.version + 1 };
      preferences.set(id, value);
      if (loseSave) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{'); return; }
      return json(res, value);
    }
    if (url.pathname === '/admin/api/qqbot/settings') {
      if (req.method === 'PUT') {
        const chunks=[]; for await (const chunk of req) chunks.push(chunk);
        Object.assign(flags, JSON.parse(Buffer.concat(chunks)));
      }
      return json(res, flags);
    }
    return await baseHandler(req, res);
  } catch (error) { json(res, { error: error.message }, 500); }
});

(async () => {
  await fs.mkdir(output, { recursive: true });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const results = [], errors = [];
  try {
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport });
      await context.addInitScript(() => { localStorage.setItem('qi-token', 'local-log-preview'); localStorage.setItem('qi-visited', '1'); });
      const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
      await page.goto(`${address}/admin/#planning`);
      const button = page.locator('[data-qq-reminder]').first();
      await button.waitFor(); const taskId = Number(await button.getAttribute('data-qq-reminder'));
      await button.click();
      const dialog = page.getByRole('dialog', { name: 'QQ 待办提醒' });
      await dialog.locator('[data-qq-save]').waitFor();
      await dialog.locator('[data-qq-start]').check();
      await dialog.locator('[data-qq-end]').check();
      await dialog.locator('[data-qq-save]').click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(preferences.get(taskId).start, true);
      await button.click();
      await page.getByRole('dialog', { name: 'QQ 待办提醒' }).locator('[data-qq-start]:enabled').waitFor();
      assert.equal(await page.locator('[data-qq-start]').isChecked(), true);
      await page.waitForTimeout(250); // Let shared checkbox/modal transitions settle for visual QA.
      await page.screenshot({ path: path.join(output, `reminder-${viewport.width}.png`), fullPage: true });
      await page.locator('[data-qq-cancel]').click();
      failRead = true; await button.click();
      await page.locator('[data-qq-feedback]').filter({ hasText: '读取失败' }).waitFor();
      assert.equal(await page.locator('[data-qq-save]').isDisabled(), true);
      await page.locator('[data-qq-cancel]').click(); failRead = false;
      loseSave = true; await button.click();
      await page.locator('[data-qq-start]:enabled').waitFor();
      await page.locator('[data-qq-start]').uncheck();
      await page.locator('[data-qq-save]').click();
      await page.locator('[data-qq-feedback]').filter({ hasText: '保存结果需核实' }).waitFor();
      assert.equal(await page.locator('[data-qq-save]').isDisabled(), true);
      await page.locator('[data-qq-cancel]').click(); loseSave = false;
      // Desktop starts with a previously saved pause; mobile starts disabled.
      flags.planning_enabled = flags.planning_paused = viewport.width === 1440;
      await page.goto(`${address}/admin/#config`);
      const enabled = page.locator('[data-act="toggle-planning-reminders"]');
      await enabled.waitFor();
      assert.equal(await page.locator('[data-act="toggle-planning-pause"]').count(), 0);
      assert.equal(await enabled.getAttribute('aria-checked'), 'false');
      await enabled.click();
      await page.waitForFunction(() => document.querySelector('[data-act="toggle-planning-reminders"]')?.getAttribute('aria-checked') === 'true');
      assert.equal(flags.planning_enabled, true); assert.equal(flags.planning_paused, false);
      await enabled.click();
      await page.waitForFunction(() => document.querySelector('[data-act="toggle-planning-reminders"]')?.getAttribute('aria-checked') === 'false');
      assert.equal(flags.planning_enabled, false);
      assert.equal(flags.proactive_enabled, false); assert.equal(flags.owner_paused, true);
      await enabled.click();
      await page.waitForFunction(() => document.querySelector('[data-act="toggle-planning-reminders"]')?.getAttribute('aria-checked') === 'true');
      await page.screenshot({ path: path.join(output, `settings-${viewport.width}.png`), fullPage: true });
      await page.reload();
      await page.waitForFunction(() => document.querySelector('[data-act="toggle-planning-reminders"]')?.getAttribute('aria-checked') === 'true');
      assert.equal(flags.planning_paused, false);
      results.push({ viewport, taskId, checks: ['per-task-save','persistence','read-failure','unknown-save','single-switch','independent-disable','reload'] });
      flags.planning_enabled = false;
      await context.close();
    }
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ results, writes, errors }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length * 7, screenshots: 4, errors }));
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { process.stderr.write(error.stack); process.exitCode = 1; });
