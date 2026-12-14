function decimal(value) {
  if (!(Number(value) > 0) || !Number.isFinite(Number(value))) return null;
  const match = /^(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) return null;
  return [BigInt(match[1] + (match[2] || '')), Number(match[3] || 0) - (match[2]?.length || 0)];
}

export function plannedExecutions(target, amount) {
  const total = decimal(target), each = decimal(amount);
  if (!total || !each) return '';
  const exponent = total[1] - each[1];
  // Exact decimal division: a ratio like 0.14 / 0.02 must give 7, never 8.
  const numerator = total[0] * 10n ** BigInt(Math.max(0, exponent));
  const denominator = each[0] * 10n ** BigInt(Math.max(0, -exponent));
  const count = (numerator + denominator - 1n) / denominator;
  return count <= BigInt(Number.MAX_SAFE_INTEGER) ? String(count) : '';
}

export function amountPerExecution(target, count) {
  if (!decimal(String(target)) || !Number.isSafeInteger(Number(count)) || Number(count) < 1) return '';
  return String(Number((Number(target) / Number(count)).toPrecision(12)));
}

export function bindGoalEstimate(root, goal) {
  const target = root.querySelector('#goal-value');
  const unit = root.querySelector('#goal-unit');
  const suffix = root.querySelector('[data-goal-unit]');
  const amount = root.querySelector('#goal-amount');
  const count = root.querySelector('#goal-planned');
  let source = goal?.amount_per_execution != null ? 'amount' : 'count';
  if (source === 'amount') amount.value = goal.amount_per_execution;
  const update = () => {
    if (source === 'amount') count.value = plannedExecutions(target.value, amount.value);
    else amount.value = amountPerExecution(target.value, count.value);
  };
  const updateUnit = () => { suffix.textContent = unit.value.trim() || '单位'; };
  target.addEventListener('input', update);
  unit.addEventListener('input', updateUnit);
  amount.addEventListener('input', () => { source = 'amount'; update(); });
  count.addEventListener('input', () => { source = 'count'; update(); });
  update(); updateUnit();
  return () => {
    if (source === 'count') return null;
    if (!decimal(amount.value)) throw new Error('预计每次完成量必须为正数');
    if (!count.value) throw new Error('计算出的次数超出允许范围，请调整每次完成量');
    return amount.value;
  };
}
