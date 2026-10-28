// Committed scheduling fields can move between caches without copying facts.
const ESTIMATE_FIELDS = ['est_start', 'est_end', 'nominal_start',
  'estimated_time_source', 'fixed_source', 'schedule_managed', 'is_fixed'];
const COMMITTED_FIELDS = [...ESTIMATE_FIELDS, 'sort_order'];
const openOrderRows = board => [...(board?.progress || []), ...(board?.attention || [])
  .filter(row => row.is_parked && ['pending', 'in_progress', 'deferred', 'partial'].includes(row.status))];

export function acceptsOccurrenceReceipt(before, receipt) {
  const oldTime = timestampMicros(before?.updated_at);
  const newTime = timestampMicros(receipt?.updated_at);
  return oldTime === null || newTime === null || oldTime <= newTime;
}

export function mergeOccurrenceReceipt(board, receipt, { allowInsert = false } = {}) {
  if (!board || !receipt?.id || !receipt.status) return board;
  const sections = ['progress', 'attention', 'done'];
  const before = sections.flatMap(key => board[key] || []).find(row => row.id === receipt.id);
  if (!before && !(allowInsert && receipt.display_cycle_date === board.date)) return board;
  if (!acceptsOccurrenceReceipt(before, receipt)) return board;
  const next = { ...board };
  sections.forEach(key => { next[key] = (board[key] || []).filter(row => row.id !== receipt.id); });
  if (receipt.superseded_at || board.superseded_ids?.includes(receipt.id)) return next;
  const destination = ['pending', 'in_progress', 'deferred', 'partial'].includes(receipt.status)
    ? (receipt.is_parked ? 'attention' : 'progress') : receipt.status === 'timeout' ? 'attention' : 'done';
  next[destination].push(receipt);
  next.progress.sort((a, b) => Number(!!a.is_parked) - Number(!!b.is_parked) || a.sort_order - b.sort_order || a.id - b.id);
  next.done.sort((a, b) => (b.closed_at || '').localeCompare(a.closed_at || '') || b.id - a.id);
  return next;
}

function timestampMicros(value) {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  const fraction = value.match(/\.(\d+)/)?.[1] || '';
  return BigInt(milliseconds) * 1000n + BigInt(fraction.padEnd(6, '0').slice(3, 6));
}

function sameValue(key, left, right) {
  if (left === right) return true;
  // RPC timestamptz and GET serialization may use different UTC offsets.
  if (typeof left === 'string' && typeof right === 'string'
      && /(_at|_start|_end)$/.test(key) && /^\d{4}-\d{2}-\d{2}T/.test(left)
      && /^\d{4}-\d{2}-\d{2}T/.test(right)) {
    const parsed = timestampMicros(left);
    return parsed !== null && parsed === timestampMicros(right);
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

function matchesSnapshot(occ, before, committed = null) {
  if (!before) return false;
  return Object.keys({ ...before, ...occ }).every((key) =>
    ['time_updating', 'schedule_label'].includes(key)
    || sameValue(key, occ[key], before[key])
    || (COMMITTED_FIELDS.includes(key) && committed && Object.hasOwn(committed, key)
      && sameValue(key, occ[key], committed[key])));
}

// Keep planning_serialization.schedule_label semantics, using the server board
// clock rather than the browser clock. No lifecycle or scheduling writes occur.
export function scheduleLabel(occ, now) {
  if (occ.status === 'timeout') return '超时';
  if (occ.is_parked) return '已沉底';
  if (occ.status === 'deferred') return '落后';
  const clock = timestampMicros(now);
  if (clock === null) return occ.schedule_label;
  const start = timestampMicros(occ.est_start);
  if (start !== null && start < clock && occ.status === 'pending') return '落后';
  const nominal = timestampMicros(occ.nominal_start);
  if (start !== null && nominal !== null && start < nominal - 60000000n) return '前进';
  return '正常';
}

function mergeFields(occ, committed, now) {
  const fields = Object.fromEntries(COMMITTED_FIELDS.filter((key) => Object.hasOwn(committed, key))
    .map((key) => [key, committed[key]]));
  const merged = { ...occ, ...fields, time_updating: !!committed.time_updating };
  merged.schedule_label = scheduleLabel(merged, now);
  const changed = COMMITTED_FIELDS.some((key) => !sameValue(key, merged[key], occ[key]))
    || merged.schedule_label !== occ.schedule_label || !!merged.time_updating !== !!occ.time_updating;
  return changed ? merged : occ;
}

export function mergeOrderReceipt(board, ids, result, expectedBoard, priorOrderBoard = null) {
  if (result?.replayed || !expectedBoard) return board;
  const source = board || expectedBoard;
  const positions = new Map(ids.map((id, index) => [id, index]));
  const members = openOrderRows(source);
  if (members.length !== positions.size
      || members.some((occ) => !positions.has(occ.id))) return board;
  const estimates = new Map((result?.estimates || []).map((occ) => [occ.id, occ]));
  const committed = new Map(openOrderRows(expectedBoard).map((occ) => {
    const estimate = result?.schedule_applied ? estimates.get(occ.id) : null;
    const fields = estimate ? Object.fromEntries(ESTIMATE_FIELDS.filter((key) => Object.hasOwn(estimate, key))
      .map((key) => [key, estimate[key]])) : {};
    return [occ.id, { ...occ, ...fields, sort_order: positions.get(occ.id),
      time_updating: result?.recompute_enabled !== false && !result?.schedule_applied }];
  }));
  const expected = new Map(openOrderRows(expectedBoard).map((occ) => [occ.id, occ]));
  const prior = new Map(openOrderRows(priorOrderBoard).map((occ) => [occ.id, occ]));
  if (members.some((occ) => !matchesSnapshot(occ, expected.get(occ.id), committed.get(occ.id))
      && !matchesSnapshot(occ, prior.get(occ.id), committed.get(occ.id)))) return board;

  // Order/time and the automatic switch have independent authority. A read
  // matching this receipt is compatible; a contradictory newer switch survives.
  const currentEnabled = source.recompute?.enabled;
  const incomingEnabled = result?.recompute_enabled;
  const canApplySwitch = !board || currentEnabled === expectedBoard.recompute?.enabled
    || currentEnabled === incomingEnabled;
  const recompute = { ...source.recompute };
  if (canApplySwitch) {
    if (typeof incomingEnabled === 'boolean') recompute.enabled = incomingEnabled;
    const priorMark = expectedBoard.recompute || {};
    const sameMark = ['pending', 'requested_at', 'request_token', 'reason']
      .every((key) => sameValue(key, recompute[key], priorMark[key]));
    if ((sameMark && result?.schedule_applied) || incomingEnabled === false) {
      Object.assign(recompute, { pending: false, requested_at: null,
        request_token: null, wait_minutes: null, reason: null });
    }
  }
  return { ...source, recompute,
    conflicts: result?.schedule_applied ? [] : source.conflicts,
    attention: (source.attention || []).map(occ => committed.has(occ.id)
      ? mergeFields(occ, committed.get(occ.id), source.now || expectedBoard.now) : occ),
    progress: source.progress.map((occ) => mergeFields(occ, committed.get(occ.id), source.now || expectedBoard.now))
      .sort((a, b) => Number(!!a.is_parked) - Number(!!b.is_parked) || a.sort_order - b.sort_order),
  };
}

// A filtered/history list keeps its members and row order. Only compatible
// scheduling fields of the same occurrences are synchronized from the board.
export function mergeOccurrencesFromBoard(occurrences, board, previousBoard) {
  if (!board || !previousBoard) return occurrences;
  const latest = new Map(openOrderRows(board).map((occ) => [occ.id, occ]));
  const before = new Map(openOrderRows(previousBoard).map((occ) => [occ.id, occ]));
  const updated = occurrences.map((occ) => {
    const committed = latest.get(occ.id);
    return committed && matchesSnapshot(occ, before.get(occ.id), committed)
      ? mergeFields(occ, committed, board.now || previousBoard.now) : occ;
  });
  return updated.some((occ, index) => occ !== occurrences[index]) ? updated : occurrences;
}
