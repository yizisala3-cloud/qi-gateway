// Regressions #66/#67 against actual editor modules and native Edge events.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const context = (note, noteOnly) => ({ task: { id: 1, content: 'Synthetic task', note, task_type: 'daily',
  is_active: true, is_hollow: false, estimated_minutes: 30, alarm_start: false, alarm_end: false, timer_minutes: null },
  occurrences: [{ id: 1, task_id: 1, status: 'pending', task_content: 'Synthetic task', estimated_minutes: 30 }],
  scope: { text: 'current_and_future', time: 'current_and_future', name: 'current_and_future' },
  occurrence_id: 1, token: noteOnly ? 'note-token' : 'general-token', note_only: noteOnly });

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const passed = [], errors = [], observations = [];
  async function fixture(answer, note = 'old note') {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    const requests = [];
    await page.route('**/admin/api/planning/tasks/1/**', async route => {
      const request = route.request();
      const captured = { method: request.method(), path: new URL(request.url()).pathname,
        body: request.postDataJSON(), key: request.headers()['idempotency-key'] };
      requests.push(captured);
      const data = await answer(captured, requests);
      if (data === 'abort') return route.abort('failed');
      if (data === 'invalid-json') return route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
      return route.fulfill({ status: data.status || 200, contentType: 'application/json', body: JSON.stringify(data.data || data) });
    });
    await page.goto(process.env.NOTE_PREVIEW_URL);
    await page.evaluate(async note => {
      const { createPlanningDetailEdit } = await import('/admin/js/lib/planning_detail_edit.js');
      const { createRetroTimeField } = await import('/admin/js/lib/retro_time.js');
      document.body.innerHTML = '<div id="root"><div class="detail-title">Synthetic task</div><div data-detail-edit-slot></div>'
        + '<div data-detail-field="note"><textarea readonly></textarea></div><div data-detail-field="duration"></div><div data-detail-field="window"></div>'
        + '<div data-alarm-controls><input type="checkbox" data-alarm-start><input type="checkbox" data-alarm-end><input data-timer-input value=""></div>'
        + '<div data-detail-save-slot></div><div class="detail-foot"></div></div>';
      document.querySelector('[data-detail-field="note"] textarea').value = note || '';
      const root = document.querySelector('#root');
      window.saved = [];
      window.editor = createPlanningDetailEdit({ getDetail: () => ({ el: root, body: root }), captureOwner: () => ({}),
        isCurrent: () => true, initRetroFields: scope => scope.querySelectorAll('.retro-time').forEach(host => createRetroTimeField(host,
          { id: host.dataset.retroFor, value: host.dataset.retroValue || '', mode: host.dataset.retroMode || 'datetime' })),
        onSaved: result => window.saved.push(result), onCancel: () => {} });
      window.openNote = () => { void window.editor.open(1, { id: 1, note }, 'note'); };
    }, note);
    return { page, requests, open: () => page.evaluate(() => window.openNote()),
      ready: () => page.locator('[data-edit-save]').waitFor(),
      settled: () => page.waitForFunction(() => !window.editor.isBlocked(1)) };
  }
  const record = (f, scenario, expectedNote, expectedPosts) => {
    const posts = f.requests.filter(r => r.method === 'POST');
    assert.equal(posts.length, expectedPosts, scenario);
    observations.push({ scenario, expectedNote, requests: f.requests });
    passed.push(scenario);
  };
  try {
    for (const [visible, remote] of [['old note', 'remote newer note'], ['', 'remote newer note'], ['old note', null]]) {
      for (const action of ['switch', 'close']) {
        const f = await fixture(async request => {
          if (request.method === 'GET') await wait(180);
          return context(remote, request.path.endsWith('/note'));
        }, visible);
        await f.open();
        await f.page.evaluate(action => { window.editor.detach(); if (action === 'close') document.querySelector('#root').remove(); }, action);
        // A subsequent open queues behind the first read only when an edit exists.
        await wait(320);
        record(f, `untouched ${JSON.stringify(visible)} -> ${JSON.stringify(remote)} ${action}`, remote, 0);
        assert.equal(await f.page.locator('#pe-note').count(), 0);
        await f.page.close();
      }
    }
    for (const [draft, remote] of [['local draft', 'old note'], [null, 'old note'], ['local draft', 'remote newer note']]) {
      const f = await fixture(async request => { if (request.method === 'GET') await wait(180); return context(remote, request.path.endsWith('/note')); });
      await f.open(); await f.page.locator('#pe-note').fill(draft || ''); await f.page.evaluate(() => window.editor.detach());
      await f.settled();
      const conflict = remote !== 'old note';
      record(f, `actual edit ${JSON.stringify(draft)} remote ${JSON.stringify(remote)}`, conflict ? remote : draft, conflict ? 0 : 1);
      if (conflict) {
        await f.open(); await f.ready();
        assert.equal(await f.page.locator('#pe-note').inputValue(), draft || '');
        assert.equal(await f.page.locator('[data-edit-reload]').isVisible(), true);
      }
      await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await wait(180); return context('remote newer note', request.path.endsWith('/note')); });
      await f.open(); await f.page.locator('[data-alarm-start]').check(); await f.page.evaluate(() => window.editor.detach());
      await f.settled(); await f.page.waitForFunction(() => window.saved.length === 1);
      record(f, 'changed reminder with untouched stale note', 'remote newer note', 1);
      const post = f.requests.find(r => r.method === 'POST');
      assert.equal(post.path.endsWith('/detail-edit'), true);
      assert.deepEqual(post.body.changes, { alarm_start: true });
      await f.page.close();
    }
    for (const failure of ['abort', 401, 503, 'invalid-json']) {
      for (const field of ['name', 'duration', 'window', 'alarm']) {
        const f = await fixture(async (request, requests) => {
          if (request.method === 'GET' && requests.length === 1) {
            await wait(80);
            return typeof failure === 'number' ? { status: failure, data: { error: 'synthetic failure' } } : failure;
          }
          return context('old note', request.path.endsWith('/note'));
        });
        await f.open(); await f.page.locator('#pe-note').fill('recovery draft');
        await f.page.locator('[data-edit-retry]').waitFor();
        await f.page.evaluate(field => window.editor.open(1, { id: 1 }, field), field);
        await f.ready();
        const expected = { note: 'recovery draft' };
        if (field === 'name') { await f.page.locator('[data-edit-title]').fill('new title'); expected.content = 'new title'; }
        if (field === 'duration') { await f.page.locator('[data-edit-field="estimated_minutes"]').fill('45'); expected.estimated_minutes = '45'; }
        if (field === 'window') {
          await f.page.locator('#pe-window-start').evaluate(input => { input.value = '08:00'; input.dispatchEvent(new Event('input', { bubbles: true })); });
          expected.window_start_tod = '08:00'; expected.window_end_tod = null;
        }
        if (field === 'alarm') { await f.page.locator('[data-alarm-start]').check(); expected.alarm_start = true; }
        await f.page.locator('[data-edit-save]').click(); await f.page.waitForFunction(() => window.saved.length === 1);
        record(f, `first ${failure} then ${field}`, 'recovery draft', 1);
        const post = f.requests.find(r => r.method === 'POST');
        assert.equal(post.path.endsWith('/detail-edit'), true);
        assert.equal(post.body.token, 'general-token');
        assert.deepEqual(post.body.changes, expected);
        await f.page.close();
      }
    }
    {
      const f = await fixture(async (request, requests) => {
        if (request.method === 'GET' && requests.length === 1) return { status: 503, data: { error: 'failed' } };
        await wait(200); return context('old note', false);
      });
      await f.open(); await f.page.locator('[data-edit-retry]').waitFor();
      await f.page.locator('#pe-note').fill('cancel retry');
      await f.page.evaluate(() => { void window.editor.open(1, { id: 1 }, 'name'); });
      await f.page.locator('#pe-note').press('Escape'); await wait(350);
      record(f, 'cancel during first-context recovery', 'old note', 0);
      assert.equal(await f.page.locator('#pe-note').count(), 0);
      await f.page.close();
    }
    {
      const f = await fixture(async (request, requests) => {
        if (request.method === 'GET' && requests.length <= 2) return { status: 503, data: { error: 'failed twice' } };
        return context('old note', request.path.endsWith('/note'));
      });
      await f.open(); await f.page.locator('[data-edit-retry]').waitFor();
      await f.page.locator('#pe-note').fill('retry original note protocol');
      await f.page.evaluate(() => window.editor.open(1, { id: 1 }, 'name'));
      await f.page.locator('[data-edit-retry]').waitFor();
      await f.page.evaluate(() => window.editor.open(1, { id: 1 }, 'note'));
      await f.ready(); await f.page.locator('[data-edit-save]').click();
      await f.page.waitForFunction(() => window.saved.length === 1);
      record(f, 'failed field transition preserves original note protocol', 'retry original note protocol', 1);
      const post = f.requests.find(r => r.method === 'POST');
      assert.equal(post.path.endsWith('/note'), true);
      assert.equal(post.body.token, 'note-token');
      await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await wait(180); return context('old note', true); });
      await f.open();
      await f.page.locator('#pe-note').evaluate(input => {
        input.value = '正在组词';
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      });
      await f.page.evaluate(() => window.editor.detach()); await f.settled();
      record(f, 'uncommitted IME during detach remains a draft', 'old note', 0);
      await f.page.close();
    }
    const result = { passed, errors, observations };
    if (process.env.NOTE_REVIEW_FIX_OUTPUT) {
      await fs.mkdir(process.env.NOTE_REVIEW_FIX_OUTPUT, { recursive: true });
      await fs.writeFile(path.join(process.env.NOTE_REVIEW_FIX_OUTPUT, 'browser-results.json'), JSON.stringify(result, null, 2));
    }
    assert.deepEqual(errors, []);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
