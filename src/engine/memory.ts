// Runtime memory shared by every compiled module instance of one simulation.

export interface SimEvent {
  time: number;
  /** Path of the module instance that emitted the event. */
  source: string;
  message: string;
  value?: number;
  kind: 'event' | 'error';
}

/** A kind of message, as the runtime sees it. */
export interface MsgType {
  id: number;
  name: string;
  /** Field names in order; `members` labels the values of an enum-typed field. */
  fields: { name: string; members?: string[] }[];
}

export interface Msg {
  type: MsgType;
  values: number[];
}

/** What compiled statements call to make things happen outside their own instance. */
export interface EventHost {
  /** Send a new message from an outbox of an instance. */
  post(leaf: number, outbox: number, type: MsgType, values: number[], after: number): void;
  /** Pass on the message currently being handled. */
  forward(leaf: number, outbox: number, after: number): void;
  startTimer(leaf: number, timer: number, duration: number, repeat: boolean): void;
  cancelTimer(leaf: number, timer: number): void;
}

export interface DelaySnapshot {
  times: number[];
  values: number[];
  first: number | undefined;
}

/** Samples of one signal over time, for delay(x, duration). */
export class DelayLine {
  private times: number[] = [];
  private values: number[] = [];
  private head = 0;
  pending = 0;
  hasPending = false;
  /** Longest delay asked for recently; history older than this can be dropped. */
  horizon = 0;
  /** First value ever recorded, used before enough history exists. */
  first: number | undefined;

  clear(): void {
    this.times = [];
    this.values = [];
    this.head = 0;
    this.hasPending = false;
    this.first = undefined;
  }

  push(time: number, value: number): void {
    if (this.first === undefined) this.first = value;
    this.times.push(time);
    this.values.push(value);
    this.trim(time - this.horizon);
  }

  /** Forget samples that are older than anything a read can ask for. */
  trim(oldestNeeded: number): void {
    while (this.head + 1 < this.times.length && this.times[this.head + 1] <= oldestNeeded) this.head++;
    if (this.head > 1024 && this.head > this.times.length / 2) {
      this.times = this.times.slice(this.head);
      this.values = this.values.slice(this.head);
      this.head = 0;
    }
  }

  /** Value at `time`, linearly interpolated. `fallback` is used before any history exists. */
  read(time: number, fallback: number): number {
    const n = this.times.length;
    if (n === this.head) return fallback;
    if (time <= this.times[this.head]) return time < this.times[this.head] ? fallback : this.values[this.head];
    if (time >= this.times[n - 1]) return this.values[n - 1];
    let lo = this.head;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.times[mid] <= time) lo = mid;
      else hi = mid;
    }
    const t0 = this.times[lo];
    const t1 = this.times[hi];
    return this.values[lo] + ((this.values[hi] - this.values[lo]) * (time - t0)) / (t1 - t0);
  }

  snapshot(): DelaySnapshot {
    return { times: this.times.slice(this.head), values: this.values.slice(this.head), first: this.first };
  }
  restore(data: DelaySnapshot): void {
    this.times = data.times.slice();
    this.values = data.values.slice();
    this.first = data.first;
    this.head = 0;
  }
}

export class Mem {
  /** Current value of every param, input default, output, state and hidden memory slot. */
  V: Float64Array;
  /** Rate of change recorded for continuous states during the current evaluation. */
  R: Float64Array;
  /** Values scheduled with `next` (and by memory functions) for the end of the step. */
  NX: Float64Array;
  nextFlag: Uint8Array;
  nextList: number[] = [];

  time = 0;
  dt = 0.01;
  /** Index of the current step; random draws are held constant within one step. */
  step = 0;
  /** True while evaluating the start of a step (events and `next` are honoured). */
  major = true;
  /** True on the evaluation pass whose rates and updates are kept. */
  record = true;

  events: SimEvent[] = [];
  /** Set by the simulation; lets statements send messages and run timers. */
  host: EventHost | undefined;
  /** The message being handled, while an "on <Message>" handler runs. */
  current: Msg | undefined;
  delays: DelayLine[] = [];
  pendingDelays: DelayLine[] = [];

  private rngState = 1;

  constructor(size: number) {
    this.V = new Float64Array(size);
    this.R = new Float64Array(size);
    this.NX = new Float64Array(size);
    this.nextFlag = new Uint8Array(size);
  }

  setNext(slot: number, value: number): void {
    this.NX[slot] = value;
    if (this.nextFlag[slot] === 0) {
      this.nextFlag[slot] = 1;
      this.nextList.push(slot);
    }
  }

  seed(seed: number): void {
    this.rngState = (Math.floor(seed) ^ 0x9e3779b9) >>> 0 || 1;
  }

  /** Uniform in [0, 1). Deterministic for a given seed (mulberry32). */
  random(): number {
    let z = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  }

  /** Standard normal (Box-Muller). */
  gaussian(): number {
    const u = Math.max(this.random(), 1e-300);
    const v = this.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

/** Ring buffer of sampled signals for the charts. */
export class Recorder {
  readonly capacity: number;
  private times: Float64Array;
  private series = new Map<number, Float32Array>();
  private head = 0;
  count = 0;
  /** Minimum simulated time between two samples. 0 records every step. */
  minInterval = 0;
  private lastTime = -Infinity;
  /** Bumped whenever a sample is added or the buffer is cleared. */
  version = 0;

  constructor(capacity = 6000) {
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
  }

  track(slot: number): void {
    if (this.series.has(slot)) return;
    const buf = new Float32Array(this.capacity);
    buf.fill(NaN);
    this.series.set(slot, buf);
  }

  retainOnly(slots: Set<number>): void {
    for (const slot of [...this.series.keys()]) if (!slots.has(slot)) this.series.delete(slot);
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.lastTime = -Infinity;
    for (const buf of this.series.values()) buf.fill(NaN);
    this.version++;
  }

  sample(time: number, V: Float64Array): void {
    if (time - this.lastTime < this.minInterval - 1e-12) return;
    this.lastTime = time;
    const i = (this.head + this.count) % this.capacity;
    this.times[i] = time;
    for (const [slot, buf] of this.series) buf[i] = V[slot];
    if (this.count < this.capacity) this.count++;
    else this.head = (this.head + 1) % this.capacity;
    this.version++;
  }

  /** Time of the i-th retained sample (0 = oldest). */
  timeAt(i: number): number {
    return this.times[(this.head + i) % this.capacity];
  }
  valueAt(slot: number, i: number): number {
    const buf = this.series.get(slot);
    return buf ? buf[(this.head + i) % this.capacity] : NaN;
  }
  /** Index of the first retained sample at or after `time`. */
  indexAtOrAfter(time: number): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.timeAt(mid) < time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
