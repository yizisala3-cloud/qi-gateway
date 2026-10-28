// Synthetic responses only; actual production modules and native browser input.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const BASE = process.env.NOTE_PREVIEW_URL;
const output = process.env.NOTE_LATENCY_OUTPUT;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const context = (note = 'old note', noteOnly = true) => ({
  task: { id: 1, content: 'Synthetic task', note, task_type: 'daily', is_active: true, is_hollow: false, estimated_minutes: 30 },
  occurrences: [{ id: 1, task_id: 1, status: 'pending', task_content: 'Synthetic task', estimated_minutes: 30 }],
  scope: { text: 'current_and_future', time: 'current_and_future', name: 'current_and_future' },
  occurrence_id: 1, token: noteOnly ? 'note-token' : 'general-token', note_only: noteOnly,
});

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const passed = [], errors = [], measurements = [];
  async function fixture(handler, width = 1440) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.on('pageerror', error => errors.push(error.message));
    const requests = [];
    await page.route('**/admin/api/planning/tasks/1/**', async route => {
      const request = route.request();
      requests.push({ method: request.method(), path: new URL(request.url()).pathname,
        key: request.headers()['idempotency-key'], body: request.postDataJSON() });
      const answer = await handler(requests.at(-1), requests);
      if (answer === 'abort') return route.abort('failed');
      return route.fulfill({ status: answer.status || 200, contentType: 'application/json', body: JSON.stringify(answer.data || answer) });
    });
    await page.goto(BASE);
    await page.evaluate(async () => {
      const { createPlanningDetailEdit } = await import('/admin/js/lib/planning_detail_edit.js');
      document.body.innerHTML = '<div id="editor-root"><div class="detail-title">Synthetic task</div><div data-detail-edit-slot></div>'
        + '<div data-detail-field="note"><div data-act="task-detail-edit" class="plan-task-note"><textarea readonly>old note</textarea></div></div>'
        + '<div data-detail-save-slot></div><div class="detail-foot"></div></div>';
      const root = document.querySelector('#editor-root');
      window.saved = []; window.cancelled = 0;
      window.editor = createPlanningDetailEdit({ getDetail: () => ({ el: root, body: root }), captureOwner: () => ({}),
        isCurrent: () => true, initRetroFields: () => {}, onSaved: result => window.saved.push(result), onCancel: () => window.cancelled++ });
      window.openNote = () => { void window.editor.open(1, { id: 1, note: 'old note' }, 'note'); };
    });
    return { page, requests, open: () => page.evaluate(() => window.openNote()), ready: () => page.locator('[data-edit-save]').waitFor() };
  }
  try {
    for (const width of [1440, 800, 390]) {
      const f = await fixture(async request => {
        await delay(800);
        return request.method === 'GET' ? context() : context(request.body.changes.note);
      }, width);
      const started = performance.now(); await f.open();
      const input = f.page.locator('#pe-note');
      assert.equal(await input.isEnabled(), true);
      await input.fill('typed before read');
      await f.page.evaluate(() => { window.originalInput = document.querySelector('#pe-note'); window.originalInput.setSelectionRange(5, 5); });
      measurements.push({ width, usable_input_ms: Math.round(performance.now() - started), artificial_read_ms: 800 });
      await f.ready();
      assert.equal(await input.inputValue(), 'typed before read');
      assert.equal(await f.page.evaluate(() => window.originalInput === document.querySelector('#pe-note')), true);
      assert.equal(await input.evaluate(el => el.selectionStart), 5);
      await f.page.locator('[data-edit-save]').click();
      await f.page.waitForFunction(() => window.saved.length === 1);
      assert.equal(f.requests[1].path.endsWith('/note'), true);
      assert.equal(f.requests[1].body.changes.note, 'typed before read');
      passed.push(`immediate input, retained DOM/caret and atomic note route at ${width}px`);
      await f.page.close();
    }
    {
      let reads = 0;
      const f = await fixture(async request => {
        if (request.method === 'GET' && ++reads === 1) return { status: 503, data: { error: 'synthetic read failure' } };
        return context();
      });
      await f.open(); await f.page.locator('#pe-note').fill('draft survives failure');
      await f.page.locator('[data-edit-retry]').waitFor();
      assert.equal(await f.page.locator('#pe-note').inputValue(), 'draft survives failure');
      await f.page.locator('[data-edit-retry]').click(); await f.ready();
      assert.equal(await f.page.locator('#pe-note').inputValue(), 'draft survives failure');
      passed.push('read failure and retry retain draft'); await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await delay(600); return context(); });
      await f.open(); await f.page.locator('#pe-note').fill('enter before context returns');
      await f.page.locator('#pe-note').press('Enter');
      await f.page.waitForFunction(() => window.saved.length === 1);
      assert.equal(f.requests.filter(r => r.method === 'POST').length, 1);
      assert.equal(f.requests.at(-1).body.changes.note, 'enter before context returns');
      passed.push('early Enter queues exactly one save until the context is ready'); await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await delay(600); return context(); });
      await f.open(); await f.page.locator('#pe-note').fill('IME draft');
      await f.page.locator('#pe-note').evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })));
      await f.page.evaluate(() => {
        const button = document.createElement('button'); button.id = 'other-focus'; document.body.appendChild(button); button.focus();
      });
      await f.ready();
      assert.equal(f.requests.filter(r => r.method === 'POST').length, 0);
      assert.equal(await f.page.evaluate(() => document.activeElement.id), 'other-focus');
      passed.push('IME confirmation does not save and a delayed read cannot steal focus'); await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await delay(400); return context('remote note'); });
      await f.open(); await f.page.locator('#pe-note').fill('local draft'); await f.ready();
      assert.equal(await f.page.locator('#pe-note').inputValue(), 'local draft');
      await f.page.locator('[data-edit-save]').click(); assert.equal(f.requests.length, 1);
      assert.equal(await f.page.locator('[data-edit-reload]').isVisible(), true);
      await f.page.locator('[data-edit-reload]').click();
      await f.page.locator('[data-edit-feedback]').filter({ hasText: '已重读' }).waitFor();
      assert.equal(await f.page.locator('#pe-note').inputValue(), 'local draft');
      passed.push('concurrent remote note requires explicit reread without overwriting draft'); await f.page.close();
    }
    {
      const f = await fixture(async request => context('old note', request.path.endsWith('/note')));
      await f.open(); await f.ready(); await f.page.locator('#pe-note').fill('note plus name');
      await f.page.evaluate(() => window.editor.open(1, { id: 1 }, 'name'));
      await f.page.locator('[data-edit-title]').fill('new title');
      await f.page.locator('[data-edit-save]').click(); await f.page.waitForFunction(() => window.saved.length === 1);
      const posted = f.requests.find(r => r.method === 'POST');
      assert.equal(posted.path.endsWith('/detail-edit'), true);
      assert.equal(posted.body.changes.note, 'note plus name'); assert.equal(posted.body.changes.content, 'new title');
      passed.push('switching fields upgrades context and commits note plus name together'); await f.page.close();
    }
    {
      let posts = 0;
      const f = await fixture(async request => {
        if (request.method === 'POST' && ++posts === 1) return 'abort';
        return context();
      });
      await f.open(); await f.ready(); await f.page.locator('#pe-note').fill('uncertain note');
      await f.page.locator('[data-edit-save]').click();
      await f.page.locator('[data-edit-save]').filter({ hasText: '核实保存结果' }).waitFor();
      await f.page.locator('[data-edit-save]').click(); await f.page.waitForFunction(() => window.saved.length === 1);
      const requests = f.requests.filter(r => r.method === 'POST');
      assert.deepEqual(requests[0], requests[1]);
      passed.push('unknown result repeats the same endpoint, key and body'); await f.page.close();
    }
    {
      const f = await fixture(async request => context(request.path.endsWith('/note') ? 'old note' : 'remote revision', request.path.endsWith('/note')));
      await f.open(); await f.ready(); await f.page.locator('#pe-note').fill('local combined draft');
      await f.page.evaluate(() => window.editor.open(1, { id: 1 }, 'name'));
      await f.page.locator('[data-edit-title]').fill('new title');
      await f.page.locator('[data-edit-save]').click();
      assert.equal(f.requests.filter(r => r.method === 'POST').length, 0);
      assert.equal(await f.page.locator('[data-edit-reload]').isVisible(), true);
      passed.push('automatic mixed-field upgrade cannot silently rebase a conflicting note'); await f.page.close();
    }
    {
      const f = await fixture(async request => { if (request.method === 'GET') await delay(400); return context(); });
      await f.open(); await f.page.locator('#pe-note').fill('autosave after selection leaves');
      await f.page.evaluate(() => window.editor.detach());
      await f.page.waitForFunction(() => window.saved.length === 1);
      assert.equal(f.requests.at(-1).body.changes.note, 'autosave after selection leaves');
      assert.equal(await f.page.locator('#pe-note').count(), 0);
      passed.push('selection leave during context read saves the original draft without reopening'); await f.page.close();
    }
    {
      const f = await fixture(async () => { await delay(300); return context(); });
      await f.open(); await f.page.locator('#pe-note').fill('cancelled draft');
      await f.page.locator('#pe-note').press('Escape'); await delay(450);
      assert.equal(await f.page.locator('#pe-note').count(), 0);
      assert.equal(f.requests.filter(r => r.method === 'POST').length, 0);
      passed.push('cancel ignores late context response'); await f.page.close();
    }
    {
      const f = await fixture(async request => request.method === 'GET' ? context() : { status: 409, data: { error: 'changed', error_code: 'concurrent_modified' } });
      await f.open(); await f.ready(); await f.page.locator('#pe-note').fill('retained after conflict');
      await f.page.locator('[data-edit-save]').click(); await f.page.locator('[data-edit-reload]').waitFor({ state: 'visible' });
      assert.equal(await f.page.locator('#pe-note').inputValue(), 'retained after conflict');
      assert.equal(await f.page.locator('#pe-note').isEnabled(), true);
      passed.push('save conflict keeps editable draft and reread action'); await f.page.close();
    }
    const result = { passed, errors, measurements };
    if (output) { await fs.mkdir(output, { recursive: true }); await fs.writeFile(path.join(output, 'browser-results.json'), JSON.stringify(result, null, 2)); }
    assert.deepEqual(errors, []);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
