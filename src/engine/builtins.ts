// Functions available inside SimLang expressions.
//
// Pure functions map numbers to a number. Memory functions ("intrinsics") keep
// hidden per-call-site state between steps: each place one is written gets its
// own private memory in each module instance.

export interface PureFunction {
  min: number;
  /** Infinity for variadic functions. */
  max: number;
  fn: (...args: number[]) => number;
  signature: string;
  doc: string;
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

/** Piecewise-linear table: lookup(x, x0, y0, x1, y1, ...). Holds the end values outside the table. */
function lookup(x: number, ...pts: number[]): number {
  const n = pts.length >> 1;
  if (x <= pts[0]) return pts[1];
  for (let i = 1; i < n; i++) {
    const x1 = pts[2 * i];
    if (x <= x1) {
      const x0 = pts[2 * i - 2];
      const y0 = pts[2 * i - 1];
      const y1 = pts[2 * i + 1];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return pts[2 * n - 1];
}

export const PURE: Record<string, PureFunction> = {
  sin: { min: 1, max: 1, fn: Math.sin, signature: 'sin(x)', doc: 'Sine (radians).' },
  cos: { min: 1, max: 1, fn: Math.cos, signature: 'cos(x)', doc: 'Cosine (radians).' },
  tan: { min: 1, max: 1, fn: Math.tan, signature: 'tan(x)', doc: 'Tangent (radians).' },
  asin: { min: 1, max: 1, fn: Math.asin, signature: 'asin(x)', doc: 'Inverse sine.' },
  acos: { min: 1, max: 1, fn: Math.acos, signature: 'acos(x)', doc: 'Inverse cosine.' },
  atan: { min: 1, max: 1, fn: Math.atan, signature: 'atan(x)', doc: 'Inverse tangent.' },
  atan2: { min: 2, max: 2, fn: Math.atan2, signature: 'atan2(y, x)', doc: 'Angle of the point (x, y).' },
  sinh: { min: 1, max: 1, fn: Math.sinh, signature: 'sinh(x)', doc: 'Hyperbolic sine.' },
  cosh: { min: 1, max: 1, fn: Math.cosh, signature: 'cosh(x)', doc: 'Hyperbolic cosine.' },
  tanh: { min: 1, max: 1, fn: Math.tanh, signature: 'tanh(x)', doc: 'Hyperbolic tangent; a smooth step between -1 and 1.' },
  exp: { min: 1, max: 1, fn: Math.exp, signature: 'exp(x)', doc: 'e raised to x.' },
  ln: { min: 1, max: 1, fn: Math.log, signature: 'ln(x)', doc: 'Natural logarithm.' },
  log: { min: 1, max: 1, fn: Math.log, signature: 'log(x)', doc: 'Natural logarithm (same as ln).' },
  log10: { min: 1, max: 1, fn: Math.log10, signature: 'log10(x)', doc: 'Base-10 logarithm.' },
  log2: { min: 1, max: 1, fn: Math.log2, signature: 'log2(x)', doc: 'Base-2 logarithm.' },
  sqrt: { min: 1, max: 1, fn: Math.sqrt, signature: 'sqrt(x)', doc: 'Square root.' },
  abs: { min: 1, max: 1, fn: Math.abs, signature: 'abs(x)', doc: 'Absolute value.' },
  sign: { min: 1, max: 1, fn: Math.sign, signature: 'sign(x)', doc: '-1, 0 or 1.' },
  floor: { min: 1, max: 1, fn: Math.floor, signature: 'floor(x)', doc: 'Round down.' },
  ceil: { min: 1, max: 1, fn: Math.ceil, signature: 'ceil(x)', doc: 'Round up.' },
  round: { min: 1, max: 1, fn: Math.round, signature: 'round(x)', doc: 'Round to the nearest whole number.' },
  pow: { min: 2, max: 2, fn: Math.pow, signature: 'pow(x, y)', doc: 'x raised to y (same as x ^ y).' },
  hypot: { min: 1, max: Infinity, fn: Math.hypot, signature: 'hypot(a, b, ...)', doc: 'Square root of the sum of squares.' },
  min: { min: 1, max: Infinity, fn: Math.min, signature: 'min(a, b, ...)', doc: 'Smallest value.' },
  max: { min: 1, max: Infinity, fn: Math.max, signature: 'max(a, b, ...)', doc: 'Largest value.' },
  clamp: { min: 3, max: 3, fn: clamp, signature: 'clamp(x, low, high)', doc: 'x limited to the range low..high.' },
  mod: { min: 2, max: 2, fn: (a, b) => a - b * Math.floor(a / b), signature: 'mod(a, b)', doc: 'Remainder of a / b, always between 0 and b.' },
  lerp: { min: 3, max: 3, fn: (a, b, k) => a + (b - a) * k, signature: 'lerp(a, b, k)', doc: 'Blend from a (k = 0) to b (k = 1).' },
  between: { min: 3, max: 3, fn: (x, lo, hi) => (x >= lo && x <= hi ? 1 : 0), signature: 'between(x, low, high)', doc: 'True when low <= x <= high.' },
  deadband: {
    min: 2, max: 2,
    fn: (x, w) => (x > w ? x - w : x < -w ? x + w : 0),
    signature: 'deadband(x, width)', doc: 'Zero inside -width..width, shifted towards zero outside.',
  },
  smoothstep: {
    min: 3, max: 3,
    fn: (lo, hi, x) => {
      const k = clamp((x - lo) / (hi - lo), 0, 1);
      return k * k * (3 - 2 * k);
    },
    signature: 'smoothstep(low, high, x)', doc: 'Smooth 0 to 1 transition as x goes from low to high.',
  },
  lookup: { min: 5, max: Infinity, fn: lookup, signature: 'lookup(x, x0, y0, x1, y1, ...)', doc: 'Piecewise-linear table through the points (x0, y0), (x1, y1), ...' },
};

export type IntrinsicName = 'integral' | 'smooth' | 'previous' | 'derivative' | 'delay' | 'random' | 'normal';

export interface IntrinsicInfo {
  min: number;
  max: number;
  /** Number of hidden memory slots each call site needs. */
  slots: number;
  /** True when the result reacts to its first argument within the same step. */
  feedthrough: boolean;
  /** True when the call site has memory that must be updated every step. */
  updates: boolean;
  signature: string;
  doc: string;
}

export const INTRINSICS: Record<IntrinsicName, IntrinsicInfo> = {
  integral: {
    min: 1, max: 2, slots: 1, feedthrough: false, updates: true,
    signature: 'integral(x, initial = 0)', doc: 'Running integral of x over time.',
  },
  smooth: {
    min: 2, max: 3, slots: 1, feedthrough: false, updates: true,
    signature: 'smooth(x, tau, initial = x)', doc: 'First-order lag: follows x with time constant tau.',
  },
  previous: {
    min: 1, max: 2, slots: 1, feedthrough: false, updates: true,
    signature: 'previous(x, initial = x)', doc: 'Value of x one step ago. Breaks feedback loops.',
  },
  derivative: {
    min: 1, max: 1, slots: 1, feedthrough: true, updates: true,
    signature: 'derivative(x)', doc: 'Rate of change of x per unit of time.',
  },
  delay: {
    min: 2, max: 3, slots: 0, feedthrough: false, updates: true,
    signature: 'delay(x, duration, initial = x)', doc: 'Value x had `duration` time units ago (transport delay).',
  },
  random: {
    min: 0, max: 2, slots: 2, feedthrough: true, updates: false,
    signature: 'random() or random(low, high)', doc: 'Uniform random number, drawn once per step.',
  },
  normal: {
    min: 0, max: 2, slots: 2, feedthrough: true, updates: false,
    signature: 'normal() or normal(mean, sd)', doc: 'Normally distributed random number, drawn once per step.',
  },
};

export const isIntrinsic = (name: string): name is IntrinsicName => Object.prototype.hasOwnProperty.call(INTRINSICS, name);
export const isPure = (name: string): boolean => Object.prototype.hasOwnProperty.call(PURE, name);

/** Reference list for the in-app language guide. */
export const FUNCTION_REFERENCE: { name: string; signature: string; doc: string; memory: boolean }[] = [
  ...Object.entries(INTRINSICS).map(([name, f]) => ({ name, signature: f.signature, doc: f.doc, memory: true })),
  ...Object.entries(PURE).map(([name, f]) => ({ name, signature: f.signature, doc: f.doc, memory: false })),
];
