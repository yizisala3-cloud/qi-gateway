// Regressions #68/#69: real editor, native events, explicitly gated context reads.
const { chromium } = require('C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const part = process.env.NOTE_STATE_PART;
const alarms = { alarm_start: false, alarm_end: false, timer_minutes: null };
const selectors = { name: '[data-edit-title]', duration: '[data-edit-field="estimated_minutes"]', window: '#pe-window-start',
  alarm_start: '[data-alarm-start]', alarm_end: '[data-alarm-end]', timer_minutes: '[data-timer-input]' };
const context = (remote, noteOnly) => ({ task: { id: 1, content: 'Review task', note: 'old note', task_type: 'daily',
  is_active: true, is_hollow: false, estimated_minutes: 30, ...remote },
  occurrences: [{ id: 1, task_id: 1, status: 'pending', task_content: 'Review task', estimated_minutes: 30 }],
  scope: { text: 'current_and_future', time: 'current_and_future', name: 'current_and_future' },
  occurrence_id: 1, token: noteOnly ? 'note-token' : 'general-token', note_only: noteOnly });
function gate() {
  let release, entered;
  const promise = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  return { release, started, async hold() { entered(); await promise; } };
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const passed = [], errors = [], observations = [], jobs = [];
  async function fixture(answer, initial = alarms) {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/admin/api/planning/tasks/1/**', async route => {
      const r = route.request();
      const request = { method: r.method(), path: new URL(r.url()).pathname, body: r.postDataJSON(), key: r.headers()['idempotency-key'] };
      requests.push(request);
      const response = await answer(request, requests);
      request.outcome = response === 'abort' ? 'unknown' : response.status || 200;
      if (response === 'abort') return route.abort('failed');
      await route.fulfill({ status: response.status || 200, contentType: 'application/json', body: JSON.stringify(response.data || response) });
    });
    await page.goto(process.env.NOTE_PREVIEW_URL);
    await page.evaluate(async initial => {
      const { createPlanningDetailEdit } = await import('/admin/js/lib/planning_detail_edit.js');
      const { createRetroTimeField } = await import('/admin/js/lib/retro_time.js');
      document.body.innerHTML = '<div id="root"><div class="detail-title">Review task</div><div data-detail-edit-slot></div>'
        + '<div data-detail-field="note"><textarea readonly>old note</textarea></div><div data-detail-field="duration"></div><div data-detail-field="window"></div>'
        + '<div data-alarm-controls><input type="checkbox" data-alarm-start><input type="checkbox" data-alarm-end><input data-timer-input></div>'
        + '<div data-detail-save-slot></div><div class="detail-foot"></div></div><button id="outside">outside</button>';
      for (const [key, selector] of [['alarm_start', '[data-alarm-start]'], ['alarm_end', '[data-alarm-end]'], ['timer_minutes', '[data-timer-input]']]) {
        const input = document.querySelector(selector);
        if (input.type === 'checkbox') input.checked = input.defaultChecked = !!initial[key];
        else input.value = input.defaultValue = initial[key] || '';
      }
      const root = document.querySelector('#root');
      window.saved = [];
      window.editor = createPlanningDetailEdit({ getDetail: () => ({ el: root, body: root }), captureOwner: () => ({}),
        isCurrent: () => true, initRetroFields: scope => scope.querySelectorAll('.retro-time').forEach(host => createRetroTimeField(host,
          { id: host.dataset.retroFor, value: host.dataset.retroValue || '', mode: host.dataset.retroMode || 'datetime' })),
        onSaved: result => window.saved.push(result), onCancel: () => {} });
    }, initial);
    return { page, requests, open: field => page.evaluate(field => { window.lastOpen = window.editor.open(1, { id: 1, note: 'old note' }, field); }, field),
      ready: () => page.locator('[data-edit-save]').waitFor(),
      detach: () => page.evaluate(() => window.editor.detach()),
      settled: () => page.waitForFunction(() => !window.editor.isBlocked(1)),
      posts: () => requests.filter(r => r.method === 'POST') };
  }
  const record = (f, scenario, remote, expected) => {
    observations.push({ scenario, remote, expected, requests: f.requests });
    passed.push(scenario);
    process.stderr.write(`verified ${scenario}\n`);
  };
  async function fill(f, key, value) {
    const locator = f.page.locator(selectors[key]);
    if (key.startsWith('alarm_')) await locator.setChecked(value);
    else if (key === 'window') await locator.evaluate((input, value) => {
      input.value = value; input.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    else await locator.fill(value || '');
  }
  async function manualSave(f) {
    await f.page.locator('[data-edit-save]').click();
    await f.page.waitForFunction(() => window.saved.length === 1);
  }
  if (['drafts409', 'drafts422'].includes(part)) {
    for (const field of ['name', 'duration', 'window']) for (const status of [Number(part.slice(6))])
      for (const action of ['switch', 'close']) for (const noteAction of ['untouched', 'edited', 'clear']) {
        jobs.push(async () => {
          const held = gate(); let gets = 0, posts = 0;
          const f = await fixture(async request => {
            if (request.method === 'GET' && ++gets === 2) await held.hold();
            if (request.method === 'POST' && ++posts === 1) return { status, data: { error: 'rejected draft',
              error_code: status === 409 ? 'concurrent_modified' : 'invalid_value' } };
            return context(alarms, request.path.endsWith('/note'));
          });
          try {
            const value = { name: 'preserved name', duration: '45', window: '08:15' }[field];
            const expected = { note: noteAction === 'untouched' ? 'old note' : noteAction === 'clear' ? null : 'new note draft', ...alarms,
              [field === 'name' ? 'content' : field === 'duration' ? 'estimated_minutes' : 'window_start_tod']: value };
            await f.open(field); await f.ready(); await fill(f, field, value);
            await f.page.locator('[data-edit-save]').click();
            await f.page.locator('[data-edit-feedback]').filter({ hasText: '未保存' }).waitFor();
            await f.detach(); await f.open('note'); await held.started;
            if (noteAction !== 'untouched') await f.page.locator('#pe-note').fill(expected.note || '');
            await f.page.evaluate(action => { window.editor.detach(); document.querySelector('#root').hidden = action === 'close'; }, action);
            const response = f.page.waitForResponse(r => r.request().method() === 'GET');
            held.release(); await (await response).finished(); await f.settled();
            assert.equal(f.posts().length, 1, 'prior rejected drafts require review, never an implicit new write');
            await f.page.evaluate(() => { document.querySelector('#root').hidden = false; });
            await f.open(field); await f.ready();
            await f.page.evaluate(field => window.editor.open(1, { id: 1 }, field), field);
            assert.equal(await f.page.locator(selectors[field]).inputValue(), value);
            await f.page.evaluate(() => window.editor.open(1, { id: 1 }, 'note'));
            assert.equal(await f.page.locator('#pe-note').inputValue(), expected.note || '');
            if (await f.page.locator('[data-edit-reload]').isVisible()) {
              await f.page.locator('[data-edit-reload]').click();
              await f.page.locator('[data-edit-feedback]').filter({ hasText: '已重读' }).waitFor();
            }
            await manualSave(f);
            const accepted = f.posts().at(-1);
            assert.equal(accepted.path.endsWith('/detail-edit'), true);
            const changes = { [field === 'name' ? 'content' : field === 'duration' ? 'estimated_minutes' : 'window_start_tod']: value };
            if (field === 'window') changes.window_end_tod = null;
            if (noteAction !== 'untouched') changes.note = expected.note;
            assert.deepEqual(accepted.body.changes, changes);
            record(f, `${field}/${status}/${action}/${noteAction}`, alarms, expected);
          } finally { held.release(); await f.page.close(); }
        });
      }
    for (const field of part === 'drafts409' ? ['name', 'note'] : []) jobs.push(async () => {
      const held = gate(); let gets = 0, posts = 0;
      const f = await fixture(async request => {
        if (request.method === 'GET' && ++gets === 2) await held.hold();
        if (request.method === 'POST' && ++posts === 1) return 'abort';
        return context(alarms, request.path.endsWith('/note'));
      });
      try {
        await f.open(field); await f.ready();
        await f.page.locator(field === 'note' ? '#pe-note' : selectors.name).fill('unknown original');
        await f.page.locator('[data-edit-save]').click();
        await f.page.locator('[data-edit-save]').filter({ hasText: '核实保存结果' }).waitFor();
        await f.detach(); await f.open('note'); await held.started;
        assert.equal(await f.page.locator('#pe-note').isDisabled(), true);
        for (const key of Object.keys(alarms)) assert.equal(await f.page.locator(selectors[key]).isDisabled(), true);
        await f.detach();
        const response = f.page.waitForResponse(r => r.request().method() === 'GET');
        held.release(); await (await response).finished(); await f.page.evaluate(() => window.lastOpen);
        // isBlocked intentionally remains true until the original request is verified.
        await f.open(field); await f.ready();
        assert.equal(f.posts().length, 1);
        await manualSave(f);
        const [first, second] = f.posts();
        assert.equal(second.key, first.key); assert.equal(second.path, first.path); assert.deepEqual(second.body, first.body);
        record(f, `unknown/${field}/preload-detach`, alarms, { note: field === 'note' ? 'unknown original' : 'old note',
          content: field === 'name' ? 'unknown original' : 'Review task', ...alarms });
      } finally { held.release(); await f.page.close(); }
    });
  } else if (['remindersBoolean', 'remindersTimerAndLocal'].includes(part)) {
    const transitions = [['alarm_start', false, true], ['alarm_start', true, false], ['alarm_end', false, true],
      ['alarm_end', true, false], ['timer_minutes', null, '15'], ['timer_minutes', '15', '30'], ['timer_minutes', '15', null]];
    for (const [key, before, after] of transitions.filter(([key]) => part === 'remindersBoolean' ? key.startsWith('alarm_') : key === 'timer_minutes'))
      for (const mode of ['manual', 'automatic', 'untouched']) jobs.push(async () => {
      const initial = { ...alarms, [key]: before }, remote = { ...alarms, [key]: after };
      const f = await fixture(async request => context(remote, request.path.endsWith('/note')), initial);
      try {
        await f.open('note'); await f.ready();
        for (const [alarm, expected] of Object.entries(remote)) {
          const input = f.page.locator(selectors[alarm]);
          assert.equal(alarm.startsWith('alarm_') ? await input.isChecked() : await input.inputValue(), expected ?? '');
          assert.equal(await input.evaluate(input => input.type === 'checkbox' ? input.defaultChecked : input.defaultValue), expected ?? '');
        }
        if (mode === 'untouched') { await f.detach(); assert.equal(f.posts().length, 0); }
        else {
          await f.page.locator('#pe-note').fill('local note only');
          if (mode === 'manual') await manualSave(f);
          else { await f.page.locator('#outside').click(); await f.page.waitForFunction(() => window.saved.length === 1); }
          assert.equal(f.posts().length, 1);
          assert.equal(f.posts()[0].path.endsWith('/note'), true);
          assert.deepEqual(f.posts()[0].body.changes, { note: 'local note only' });
          assert.equal(f.requests.filter(r => r.method === 'GET').length, 1, 'note-only saves keep their fast path');
        }
        record(f, `${key}/${JSON.stringify(before)}->${JSON.stringify(after)}/${mode}`, remote,
          { ...remote, note: mode === 'untouched' ? 'old note' : 'local note only' });
      } finally { await f.page.close(); }
    });
    for (const key of part === 'remindersTimerAndLocal' ? Object.keys(alarms) : []) for (const mode of ['local', 'preload-conflict']) jobs.push(async () => {
      const held = gate(); let gets = 0;
      const remote = { alarm_start: true, alarm_end: true, timer_minutes: '20' };
      const local = key.startsWith('alarm_') ? mode === 'local' ? false : true : '30';
      const f = await fixture(async request => {
        if (mode === 'preload-conflict' && request.method === 'GET' && ++gets === 1) await held.hold();
        return context(remote, request.path.endsWith('/note'));
      });
      try {
        await f.open('note');
        if (mode === 'local') await f.ready(); else await held.started;
        await fill(f, key, local); await f.page.locator('#pe-note').fill('explicit mixed edit');
        if (mode === 'preload-conflict') {
          held.release(); await f.ready();
          assert.equal(await f.page.locator('[data-edit-reload]').isVisible(), true);
          await f.page.locator('[data-edit-save]').click(); assert.equal(f.posts().length, 0);
          await f.page.locator('[data-edit-reload]').click();
          await f.page.locator('[data-edit-feedback]').filter({ hasText: '已重读' }).waitFor();
        }
        await manualSave(f);
        const expectedChanges = { note: 'explicit mixed edit' };
        if (local !== remote[key]) expectedChanges[key] = local;
        assert.deepEqual(f.posts()[0].body.changes, expectedChanges);
        assert.equal(f.posts()[0].path.endsWith('/detail-edit'), local !== remote[key]);
        record(f, `${key}/${mode}`, remote, { ...remote, [key]: local, note: 'explicit mixed edit' });
      } finally { held.release(); await f.page.close(); }
    });
  } else if (part === 'inheritedVisible') {
    for (const key of ['note', ...Object.keys(alarms)]) jobs.push(async () => {
      const held = gate(); let failed = false, heldOnce = false;
      const value = key === 'note' ? 'prior note draft' : key === 'timer_minutes' ? '30' : true;
      const remote = { ...alarms, note: key === 'note' ? 'remote note change' : 'old note',
        ...(key === 'timer_minutes' ? { timer_minutes: '20' } : {}) };
      const f = await fixture(async request => {
        if (request.method === 'POST' && !failed) {
          failed = true;
          return { status: 422, data: { error: 'retain prior intent', error_code: 'invalid_value' } };
        }
        if (request.method === 'GET' && failed && !heldOnce) { heldOnce = true; await held.hold(); }
        return context(failed ? remote : alarms, request.path.endsWith('/note'));
      });
      try {
        await f.open(key === 'note' ? 'note' : 'alarm'); await f.ready();
        if (key === 'note') await f.page.locator('#pe-note').fill(value); else await fill(f, key, value);
        await f.page.locator('[data-edit-save]').click();
        await f.page.locator('[data-edit-feedback]').filter({ hasText: '未保存' }).waitFor();
        await f.detach();
        // A later detail render can already display the intended value while
        // the failed request's genuine draft still exists in the editor.
        await f.page.evaluate(({ key, value, selector }) => {
          const input = document.querySelector(selector);
          if (input.type === 'checkbox') input.defaultChecked = input.checked = value;
          else input.defaultValue = input.value = value;
        }, { key, value, selector: key === 'note' ? '[data-detail-field="note"] textarea' : selectors[key] });
        await f.open('note'); await held.started; await f.detach();
        held.release(); await f.page.evaluate(() => window.lastOpen); await f.settled();
        assert.equal(f.posts().length, 1, 'a matching visible value must not erase genuine inherited intent');
        await f.open('note'); await f.ready();
        const input = f.page.locator(key === 'note' ? '#pe-note' : selectors[key]);
        assert.equal(key.startsWith('alarm_') ? await input.isChecked() : await input.inputValue(), value);
        assert.equal(await f.page.locator('[data-edit-reload]').isVisible(), true);
        await f.page.locator('[data-edit-reload]').click();
        await f.page.locator('[data-edit-feedback]').filter({ hasText: '已重读' }).waitFor();
        await manualSave(f);
        assert.deepEqual(f.posts().at(-1).body.changes, { [key]: value });
        record(f, `inherited-matches-visible/${key}`, remote, { ...remote, [key]: value });
      } finally { held.release(); await f.page.close(); }
    });
  } else throw new Error('Unknown NOTE_STATE_PART');
  try {
    let cursor = 0;
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (cursor < jobs.length) await jobs[cursor++]();
    }));
    passed.sort(); observations.sort((a, b) => a.scenario.localeCompare(b.scenario));
    const result = { passed, errors, observations };
    if (process.env.NOTE_STATE_OUTPUT) {
      await fs.mkdir(process.env.NOTE_STATE_OUTPUT, { recursive: true });
      await fs.writeFile(path.join(process.env.NOTE_STATE_OUTPUT, `${process.env.NOTE_STATE_PART}.json`), JSON.stringify(result, null, 2));
    }
    assert.deepEqual(errors, []);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally { await browser.close(); }
})().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1; });
