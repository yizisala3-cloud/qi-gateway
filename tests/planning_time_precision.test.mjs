// Production dialogs in a deterministic DOM; run in all supported device zones.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { document, flush } from './support/frontend_dom_fixture.mjs';

const workspace = process.argv[2];
const version = (await readFile(join(workspace, 'admin/js/ui.js'), 'utf8')).match(/ASSET_VERSION = '([^']+)'/)[1];
const load = name => import(pathToFileURL(join(workspace, 'admin/js', name)).href + `?v=${version}`);
const { createPlanningDialogs } = await load('lib/planning_dialogs.js');
window.location = { origin: 'http://precision.test' };
globalThis.localStorage = { getItem: () => '' };
const requests = [];
let fail = false;
globalThis.fetch = async (url, options = {}) => {
  requests.push({ url, body: JSON.parse(options.body || '{}') });
  return { ok: !fail, status: fail ? 422 : 200, statusText: 'Rejected',
    json: async () => fail ? { error: '保留草稿重试' } : {} };
};
const activeModal = () => document.body.children.findLast(node => node.className === 'modal-mask').querySelector('.modal');
const originalStart = '2026-10-26T01:00:59.900123Z';
const originalEnd = '2026-10-26T09:02:00.100456+08:00';
let checked = 0;
for (const [method, prefix, ids] of [
  ['askEditTime', 'window', ['planning-adj-window-start', 'planning-adj-window-end']],
  ['askEstimateTime', 'est', ['planning-estimate-start', 'planning-estimate-end']],
  ['askBackfill', 'actual', ['planning-backfill-start', 'planning-backfill-end']],
]) {
  const keys = prefix === 'window' ? ['window_start_at', 'window_end_at'] : [`${prefix}_start`, `${prefix}_end`];
  for (const action of ['unchanged', 'start', 'end', 'clear-start', 'clear-end', 'same-minute', 'live-refresh', 'retry']) {
    const occurrence = { id: 1, task_id: 1, [keys[0]]: originalStart, [keys[1]]: originalEnd };
    const dialogs = createPlanningDialogs({ findOccurrence: () => occurrence, getOccurrences: () => [],
      getTasks: () => [], loadToday: async () => {}, loadOccurrences: async () => {}, loadTasks: async () => {} });
    requests.length = 0;
    await dialogs[method](1); await flush();
    const root = activeModal();
    const start = root.querySelector(`#${ids[0]}`), end = root.querySelector(`#${ids[1]}`);
    assert.equal(start.value, '2026-10-26T09:00');
    assert.equal(end.value, '2026-10-26T09:02');
    const expected = { [keys[0]]: originalStart, [keys[1]]: originalEnd };
    if (action === 'start') {
      start._applyRetroValue('2026-10-26T08:59', true); expected[keys[0]] = '2026-10-26T00:59:00.000Z';
    } else if (action === 'end') {
      end._applyRetroValue('2026-10-26T09:03', true); expected[keys[1]] = '2026-10-26T01:03:00.000Z';
    } else if (action === 'clear-start') {
      start._applyRetroValue('', true); expected[keys[0]] = null;
    } else if (action === 'clear-end') {
      end._applyRetroValue('', true);
      if (prefix === 'est') delete expected[keys[1]];
      else expected[keys[1]] = null;
    } else if (action === 'same-minute') {
      start._applyRetroValue('2026-10-26T08:59', true);
      start._applyRetroValue('2026-10-26T09:00', true);
    } else if (action === 'live-refresh') {
      occurrence[keys[0]] = '2026-10-26T02:00:00Z';
      occurrence[keys[1]] = '2026-10-26T03:00:00Z';
    }
    if (prefix === 'est') {
      expected.explicit_est_start = action === 'start' || action === 'clear-start';
      if (Object.hasOwn(expected, keys[1])) expected.explicit_est_end = action === 'end';
    }
    if (action === 'retry') {
      fail = true; await root.querySelector('[data-ok]').onclick(); fail = false;
      assert.ok(root.isConnected, 'rejected save retains the same draft and baseline');
      assert.deepEqual(requests.at(-1).body, expected);
    }
    await root.querySelector('[data-ok]').onclick();
    if (action === 'clear-start' && prefix === 'est') {
      assert.equal(requests.length, 0, 'estimated start remains required');
      root.querySelector('[data-cancel]').click();
    } else {
      assert.deepEqual(requests.at(-1).body, expected, `${method}/${action}: retain every untouched byte, including microseconds and offset`);
    }
    checked++;
  }
}
process.stdout.write(`PASS precision ${checked} scenarios in ${process.env.TZ}\n`);
