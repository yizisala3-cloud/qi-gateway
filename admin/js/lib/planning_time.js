// Planning inputs use Beijing wall time, matching the server's UTC+08:00 clock.
export const PLANNING_TIME_ZONE = 'Asia/Shanghai';

export function toShanghaiInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 16);
}

export function fromShanghaiInput(value, original = null) {
  // Minute-only controls must not overwrite seconds/microseconds on untouched
  // endpoints. Return the original ISO string without a Date round-trip.
  if (original && value === toShanghaiInput(original)) return original;
  // The picker returns a timezone-free datetime. An explicit offset prevents
  // Date from interpreting it in the device timezone (including its DST rules).
  return new Date(`${value}+08:00`).toISOString();
}
