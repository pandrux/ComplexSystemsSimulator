/** Compact, readable number for live readouts. */
export function formatValue(v: number): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? '–' : v > 0 ? '∞' : '−∞';
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e9 || a < 1e-4) return v.toExponential(2).replace('-', '−');
  let text: string;
  if (a >= 1e6) text = `${(v / 1e6).toFixed(2)}M`;
  else if (a >= 1e4) text = `${(v / 1e3).toFixed(1)}K`;
  else if (a >= 100) text = v.toFixed(1);
  else if (a >= 1) text = v.toFixed(2);
  else text = v.toPrecision(3);
  return text.replace('-', '−');
}

/** Tick positions at round numbers covering lo..hi. */
export function niceTicks(lo: number, hi: number, target: number): { ticks: number[]; step: number } {
  const span = hi - lo;
  if (!(span > 0) || !Number.isFinite(span)) return { ticks: [lo], step: 1 };
  const raw = span / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const ticks: number[] = [];
  const first = Math.ceil(lo / step - 1e-9) * step;
  for (let v = first; v <= hi + step * 1e-9; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { ticks, step };
}

/** Axis label for a tick, with just enough decimals for the step between ticks. */
export function formatTick(v: number, step: number): string {
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e9 || (a !== 0 && a < 1e-4)) return v.toExponential(1).replace('-', '−');
  if (Math.abs(step) >= 1e6 || a >= 1e7) return `${+(v / 1e6).toFixed(2)}M`.replace('-', '−');
  if (a >= 1e4 && step >= 100) return `${+(v / 1e3).toFixed(2)}K`.replace('-', '−');
  const decimals = Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9)));
  return v.toFixed(decimals).replace('-', '−');
}

/** Number as the user would type it into a field. */
export function formatInput(v: number): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? '' : v > 0 ? 'inf' : '-inf';
  return String(+v.toPrecision(6));
}

export function parseInput(text: string): number | undefined {
  const t = text.trim().toLowerCase();
  if (t === 'inf' || t === '+inf' || t === '∞') return Infinity;
  if (t === '-inf' || t === '−inf' || t === '-∞' || t === '−∞') return -Infinity;
  if (t === '') return undefined;
  const v = Number(t.replace('−', '-'));
  return Number.isNaN(v) ? undefined : v;
}
