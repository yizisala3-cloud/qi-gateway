// Real browser UI with synthetic API data only; no .env or database access.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { server: baseServer } = require('../tools/preview_gateway_logs.cjs');
const baseHandler = baseServer.listeners('request')[0];
const output = path.resolve(process.argv[2] || 'codex/临时验证/待办上海时区-20261026');
const original = {
  id: 1, task_id: 1, content: '上海时区验证', task_content: '上海时区验证',
  task_type: 'daily', status: 'pending', estimated_minutes: 30, schedule_date: '2026-10-26',
  display_cycle_date: '2026-10-26', task_is_active: true,
  est_start: '2026-10-26T01:00:00Z', est_end: '2026-10-26T01:30:00Z',
  actual_start: '2026-10-25T16:10:00Z', actual_end: '2026-10-25T16:40:00Z',
  window_start_at: '2026-10-25T23:00:00Z', window_end_at: '2026-10-26T02:00:00Z',
};
const task = { id: 1, content: original.content, task_type: 'daily', is_active: true };
let occurrence = structuredClone(original);
const writes = [];
const json = (res, body) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/admin/api/planning/')) return await baseHandler(req, res);
    if (req.method !== 'GET') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      writes.push({ path: url.pathname, body });
      Object.assign(occurrence, body);
      return json(res, occurrence);
    }
    if (url.pathname.endsWith('/today')) return json(res, {
      progress: [occurrence], attention: [], done: [], conflicts: [], recompute: {},
    });
    if (url.pathname.endsWith('/cycle')) return json(res, {
      timezone: 'Asia/Shanghai', refresh_boundary_time: '06:00', daily_refresh_enabled: true,
      auto_recompute_enabled: true, auto_recompute_wait_minutes: 5,
      pending_boundary: { previous_time: '05:00', effective_at: '2026-10-26T22:00:00Z' },
    });
    return json(res, url.pathname.endsWith('/tasks') ? [task] : [occurrence]);
  } catch (error) {
    process.stderr.write(JSON.stringify({ location: 'planning_timezone.preview', route: req.url, stack: error.stack }) + '\n');
    res.writeHead(500); res.end('Synthetic preview failed');
  }
});

(async () => {
  await fs.mkdir(output, { recursive: true });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const results = [], errors = [];
  try {
    for (const timezoneId of ['Asia/Shanghai', 'America/Los_Angeles', 'UTC']) {
      occurrence = structuredClone(original);
      const context = await browser.newContext({ timezoneId, viewport: { width: 1440, height: 1000 } });
      await context.addInitScript(() => {
        localStorage.setItem('qi-token', 'local-log-preview');
        Date.now = () => Date.parse('2026-10-26T18:34:56Z');
      });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push({ timezoneId, message: error.message }));
      try {
        await page.goto(`${base}/admin/#/planning`);
        await page.locator('#planning-progress .plan-item').waitFor();
        assert.match(await page.locator('#planning-progress').innerText(), /09:00 ～ 09:30/);
        await page.evaluate(async data => {
          const version = new URL(document.querySelector('script[type="module"]').src).searchParams.get('v');
          const { createPlanningDialogs } = await import(`/admin/js/lib/planning_dialogs.js?v=${version}`);
          window.timezoneDialogs = createPlanningDialogs({
            findOccurrence: () => data, getOccurrences: () => [data], getTasks: () => [],
            loadToday: async () => {}, loadOccurrences: async () => {}, loadTasks: async () => {},
          });
          window.timezoneVersion = version;
        }, original);
        for (const [method, fields, expected, values] of [
          ['askEditTime', ['planning-adj-window-start', 'planning-adj-window-end'],
            { window_start_at: original.window_start_at, window_end_at: original.window_end_at }, ['2026-10-26T07:00', '2026-10-26T10:00']],
          ['askEstimateTime', ['planning-estimate-start', 'planning-estimate-end'],
            { est_start: original.est_start, est_end: original.est_end }, ['2026-10-26T09:00', '2026-10-26T09:30']],
          ['askBackfill', ['planning-backfill-start', 'planning-backfill-end'],
            { actual_start: original.actual_start, actual_end: original.actual_end }, ['2026-10-26T00:10', '2026-10-26T00:40']],
        ]) {
          await page.evaluate(method => window.timezoneDialogs[method](1), method);
          for (const [index, field] of fields.entries()) assert.equal(await page.locator(`#${field}`).inputValue(), values[index]);
          await page.locator('.modal [data-ok]').click();
          await page.locator('.modal-mask').waitFor({ state: 'detached' });
          assert.deepEqual(writes.at(-1).body, method === 'askEstimateTime'
            ? { ...expected, explicit_est_start: false, explicit_est_end: false } : expected);
          results.push({ timezoneId, check: `${method}: Shanghai echo and unchanged instant` });
        }
        for (const [method, keys, ids] of [
          ['askEditTime', ['window_start_at', 'window_end_at'], ['planning-adj-window-start', 'planning-adj-window-end']],
          ['askEstimateTime', ['est_start', 'est_end'], ['planning-estimate-start', 'planning-estimate-end']],
          ['askBackfill', ['actual_start', 'actual_end'], ['planning-backfill-start', 'planning-backfill-end']],
        ]) for (const action of ['unchanged', 'start', 'end', 'clear-start', 'clear-end']) {
          const source = { ...original, [keys[0]]: '2026-10-26T01:00:59.900123Z',
            [keys[1]]: '2026-10-26T09:02:00.100456+08:00' };
          await page.evaluate(async ({ method, source }) => {
            const { createPlanningDialogs } = await import(`/admin/js/lib/planning_dialogs.js?v=${window.timezoneVersion}`);
            window.precisionDialogs = createPlanningDialogs({
              findOccurrence: () => source, getOccurrences: () => [source], getTasks: () => [],
              loadToday: async () => {}, loadOccurrences: async () => {}, loadTasks: async () => {},
            });
            window.precisionDialogs[method](1);
          }, { method, source });
          assert.equal(await page.locator(`#${ids[0]}`).inputValue(), '2026-10-26T09:00');
          assert.equal(await page.locator(`#${ids[1]}`).inputValue(), '2026-10-26T09:02');
          const expected = { [keys[0]]: source[keys[0]], [keys[1]]: source[keys[1]] };
          if (action === 'start' || action === 'end') {
            const index = action === 'start' ? 0 : 1;
            const value = action === 'start' ? '2026-10-26T08:59' : '2026-10-26T09:03';
            await page.locator(`#${ids[index]}`).evaluate((input, value) => input._applyRetroValue(value, true), value);
            expected[keys[index]] = action === 'start' ? '2026-10-26T00:59:00.000Z' : '2026-10-26T01:03:00.000Z';
          } else if (action.startsWith('clear-')) {
            const index = action === 'clear-start' ? 0 : 1;
            await page.locator(`#${ids[index]}`).evaluate(input => input._applyRetroValue('', true));
            if (method === 'askEstimateTime' && index === 1) delete expected[keys[index]];
            else expected[keys[index]] = null;
          }
          if (method === 'askEstimateTime') {
            expected.explicit_est_start = action === 'start' || action === 'clear-start';
            if (Object.hasOwn(expected, keys[1])) expected.explicit_est_end = action === 'end';
          }
          const before = writes.length;
          await page.locator('.modal [data-ok]').click();
          if (method === 'askEstimateTime' && action === 'clear-start') {
            assert.match(await page.locator('[data-time-feedback]').innerText(), /请选择预估开始时间/);
            assert.equal(writes.length, before);
            await page.locator('.modal [data-cancel]').click();
          } else {
            await page.locator('.modal-mask').waitFor({ state: 'detached' });
            assert.equal(writes.length, before + 1);
            assert.deepEqual(writes.at(-1).body, expected, `${method}/${action}: full untouched timestamp is preserved`);
          }
          results.push({ timezoneId, check: `${method}/${action}: seconds and microseconds preserved` });
        }
        for (const status of ['deferred', 'pending', 'timeout']) {
          await page.evaluate(status => status === 'timeout' ? window.timezoneDialogs.askRescheduleTimeout(1)
            : window.timezoneDialogs.askNewTime(1, status, '安排时间'), status);
          const id = status === 'timeout' ? 'planning-reschedule-time' : 'planning-new-time';
          await page.locator(`#${id}`).evaluate(input => input._applyRetroValue('2026-10-27T00:15', true));
          await page.locator('.modal [data-ok]').click();
          await page.locator('.modal-mask').waitFor({ state: 'detached' });
          assert.equal(writes.at(-1).body.est_start, '2026-10-26T16:15:00.000Z');
          results.push({ timezoneId, check: `${status}: Shanghai input serialized across midnight` });
        }
        await page.evaluate(() => window.timezoneDialogs.askEstimateTime(1));
        await page.locator('[data-retro-for="planning-estimate-start"] button').click();
        await page.locator('.retro-time-pop [data-act="now"]').click();
        await page.locator('.retro-time-pop [data-act="ok"]').click();
        assert.equal(await page.locator('#planning-estimate-start').inputValue(), '2026-10-27T02:34');
        await page.locator('.modal [data-cancel]').click();
        await page.evaluate(async () => {
          const { openCycleSettings } = await import(`/admin/js/lib/cycle_settings.js?v=${window.timezoneVersion}`);
          await openCycleSettings();
        });
        assert.match(await page.locator('.modal').innerText(), /10\/27 06:00/);
        await page.screenshot({ path: path.join(output, `${timezoneId.replaceAll('/', '-')}.png`) });
        results.push({ timezoneId, check: 'list, picker now and boundary effective date use Shanghai' });
      } finally { await context.close(); }
    }
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'browser-results.json'), JSON.stringify({ results, errors, synthetic_data_only: true }, null, 2));
    process.stdout.write(JSON.stringify({ passed: results.length, errors: errors.length, output }) + '\n');
  } finally {
    await browser.close(); await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  process.stderr.write(JSON.stringify({ location: 'planning_timezone.browser', stack: error.stack }) + '\n');
  server.close(); process.exitCode = 1;
});
