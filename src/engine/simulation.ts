import type { Method } from './ast';
import type { ModuleInfo } from './analyze';
import type { Action, Num } from './compile';
import { DelayLine, Mem, Recorder, type DelaySnapshot, type SimEvent } from './memory';

export type LeafKind = 'module' | 'in' | 'out' | 'expr';

/** One flattened module instance: the unit the scheduler runs. */
export interface Leaf {
  /** Full dotted path from the root system, e.g. "plant.upper". */
  path: string;
  name: string;
  kind: LeafKind;
  typeName: string;
  info: ModuleInfo;
  /** First memory slot of this instance. */
  base: number;
  /** Per input: the instance and slot feeding it, when connected. */
  sources: (Leaf | undefined)[];
  sourceSlots: (number | undefined)[];
  delays: DelayLine[];
  /** Runs the whole behaviour of the instance. */
  run: Action;
  /** One action per stage of the module: computes that stage's outputs only. */
  stageRuns: Action[];
}

/** One entry of the evaluation order. */
export interface Task {
  leaf: Leaf;
  run: Action;
  /** True when this run is also the one whose rates, events and updates are kept. */
  record: boolean;
}

/** A value the user can change while the simulation runs. */
export interface Tunable {
  /** Dotted path, e.g. "kp" for a root param or "upper.area" for an instance param. */
  id: string;
  /** Path of the owning instance; "" for the root system. */
  owner: string;
  name: string;
  kind: 'param' | 'input';
  slot: number;
  compute: Num;
  override?: number;
  min?: number;
  max?: number;
  unit?: string;
  doc?: string;
  /** Range expressions from "from ... to ...", evaluated once params are known. */
  minExpr?: Num;
  maxExpr?: Num;
  /** True for plumbing the user never sees (params mirrored into expressions). */
  internal?: boolean;
}

export interface SignalRef {
  /** Dotted path used in charts, e.g. "upper.level". */
  id: string;
  label: string;
  slot: number;
  unit?: string;
  kind: 'output' | 'state' | 'input' | 'param';
}

export interface ResolvedChart {
  kind: 'time' | 'phase';
  title: string;
  series: SignalRef[];
}

export interface GraphPort {
  name: string;
  slot: number;
  unit?: string;
  doc?: string;
  connected?: boolean;
}

export interface GraphNode {
  id: string;
  kind: 'module' | 'system' | 'in' | 'out' | 'expr';
  type: string;
  /** Full path of the instance (or of the subsystem scope). */
  path: string;
  about?: string;
  /** Source text for expression nodes. */
  text?: string;
  inputs: GraphPort[];
  outputs: GraphPort[];
}

export interface GraphEdge {
  from: { node: string; port: string };
  to: { node: string; port: string };
  /**
   * True when the source does not react within the same step (it is a state, or
   * is computed from states only). Such edges are where feedback loops close.
   */
  delayed: boolean;
}

/** The wiring of one system, for the diagram. */
export interface ScopeGraph {
  path: string;
  system: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SimSettings {
  timestep: number;
  method: Method;
  speed: number;
  seed: number;
  stopAt?: number;
  /** Span of simulated time the charts show by default. */
  window: number;
}

export interface Snapshot {
  time: number;
  states: Map<string, number>;
  hidden: Map<string, { text: string; values: number[]; delays: DelaySnapshot[] }>;
  overrides: Map<string, number>;
}

const MAX_EVENTS = 400;

export class Simulation {
  readonly mem: Mem;
  readonly recorder = new Recorder();
  leaves: Leaf[] = [];
  /** Output computations in evaluation order. */
  schedule: Task[] = [];
  /** Instances whose state updates run after every output is known. */
  second: Leaf[] = [];
  tunables: Tunable[] = [];
  private tunableById = new Map<string, Tunable>();
  charts: ResolvedChart[] = [];
  graphs = new Map<string, ScopeGraph>();
  signals: SignalRef[] = [];
  private signalById = new Map<string, SignalRef>();
  /** Slots of continuous states (declared states plus integral/smooth memory). */
  contSlots: number[] = [];
  resetters: Action[] = [];

  private x0 = new Float64Array(0);
  private k1 = new Float64Array(0);
  private k2 = new Float64Array(0);
  private k3 = new Float64Array(0);
  private timeBase = 0;
  private stepsSinceBase = 0;
  /** Set when the simulation cannot continue (for example a value became infinite). */
  failure: string | undefined;
  finished = false;
  /** Total events emitted, including ones no longer kept in `events`. */
  eventCount = 0;
  private droppedEvents = 0;

  constructor(readonly systemName: string, readonly settings: SimSettings, size: number) {
    this.mem = new Mem(size);
    this.mem.dt = settings.timestep;
  }

  get time(): number {
    return this.mem.time;
  }
  get events(): SimEvent[] {
    return this.mem.events;
  }

  // ------------------------------------------------------------------- set-up

  /** Called by the builder once all leaves are compiled and ordered. */
  finalize(): void {
    const n = this.contSlots.length;
    this.x0 = new Float64Array(n);
    this.k1 = new Float64Array(n);
    this.k2 = new Float64Array(n);
    this.k3 = new Float64Array(n);
    for (const t of this.tunables) this.tunableById.set(t.id, t);
    for (const s of this.signals) this.signalById.set(s.id, s);
    for (const chart of this.charts) for (const s of chart.series) this.recorder.track(s.slot);
    this.reset();
  }

  addSignal(signal: SignalRef): void {
    this.signals.push(signal);
  }

  signal(id: string): SignalRef | undefined {
    return this.signalById.get(id);
  }

  tunable(id: string): Tunable | undefined {
    return this.tunableById.get(id);
  }

  // ------------------------------------------------------------------ control

  private applyTunables(): void {
    const V = this.mem.V;
    for (const t of this.tunables) V[t.slot] = t.override ?? t.compute();
  }

  /** Change a param or unconnected input while running. Pass undefined to return to its defined value. */
  setTunable(id: string, value: number | undefined): void {
    const t = this.tunableById.get(id);
    if (!t) return;
    t.override = value;
    this.applyTunables();
  }

  reset(): void {
    const mem = this.mem;
    mem.V.fill(0);
    mem.R.fill(0);
    mem.nextFlag.fill(0);
    mem.nextList.length = 0;
    mem.pendingDelays.length = 0;
    mem.events.length = 0;
    mem.time = 0;
    mem.step = 0;
    mem.seed(this.settings.seed);
    this.timeBase = 0;
    this.stepsSinceBase = 0;
    this.failure = undefined;
    this.finished = false;
    this.eventCount = 0;
    this.droppedEvents = 0;
    this.applyTunables();
    for (const r of this.resetters) r();
    this.recorder.clear();
    this.refresh();
  }

  /** Recompute outputs for display without advancing time or triggering events. */
  refresh(): void {
    this.evaluate(false);
  }

  private evaluate(major: boolean): void {
    const mem = this.mem;
    const R = mem.R;
    const cont = this.contSlots;
    for (let i = 0; i < cont.length; i++) R[cont[i]] = 0;
    mem.major = major;
    const schedule = this.schedule;
    for (let i = 0; i < schedule.length; i++) {
      const task = schedule[i];
      mem.record = task.record;
      task.run();
    }
    mem.record = true;
    const second = this.second;
    for (let i = 0; i < second.length; i++) second[i].run();
  }

  /** Advance the simulation by one timestep. */
  step(): void {
    if (this.failure || this.finished) return;
    const mem = this.mem;
    const V = mem.V;
    const R = mem.R;
    const cont = this.contSlots;
    const n = cont.length;
    const dt = mem.dt;
    const t0 = mem.time;

    this.evaluate(true);
    this.recorder.sample(t0, V);

    if (this.settings.method === 'rk4' && n > 0) {
      const { x0, k1, k2, k3 } = this;
      for (let i = 0; i < n; i++) {
        x0[i] = V[cont[i]];
        k1[i] = R[cont[i]];
        V[cont[i]] = x0[i] + 0.5 * dt * k1[i];
      }
      mem.time = t0 + 0.5 * dt;
      this.evaluate(false);
      for (let i = 0; i < n; i++) {
        k2[i] = R[cont[i]];
        V[cont[i]] = x0[i] + 0.5 * dt * k2[i];
      }
      this.evaluate(false);
      for (let i = 0; i < n; i++) {
        k3[i] = R[cont[i]];
        V[cont[i]] = x0[i] + dt * k3[i];
      }
      mem.time = t0 + dt;
      this.evaluate(false);
      for (let i = 0; i < n; i++) {
        V[cont[i]] = x0[i] + (dt / 6) * (k1[i] + 2 * k2[i] + 2 * k3[i] + R[cont[i]]);
      }
    } else {
      for (let i = 0; i < n; i++) V[cont[i]] += dt * R[cont[i]];
    }

    // Discrete updates scheduled with `next` win over continuous integration.
    const list = mem.nextList;
    for (let i = 0; i < list.length; i++) {
      const slot = list[i];
      V[slot] = mem.NX[slot];
      mem.nextFlag[slot] = 0;
    }
    list.length = 0;
    const delays = mem.pendingDelays;
    for (let i = 0; i < delays.length; i++) {
      delays[i].push(t0, delays[i].pending);
      delays[i].hasPending = false;
    }
    delays.length = 0;

    this.stepsSinceBase++;
    mem.time = this.timeBase + this.stepsSinceBase * dt;
    mem.step++;

    for (let i = 0; i < n; i++) {
      const x = V[cont[i]];
      if (x - x !== 0) {
        this.fail(cont[i]);
        break;
      }
    }
    if (mem.events.length > MAX_EVENTS * 2) {
      this.droppedEvents += mem.events.length - MAX_EVENTS;
      mem.events.splice(0, mem.events.length - MAX_EVENTS);
    }
    this.eventCount = this.droppedEvents + mem.events.length;
    if (this.settings.stopAt !== undefined && mem.time >= this.settings.stopAt - dt * 1e-6) this.finished = true;
  }

  private fail(slot: number): void {
    let name = 'a value';
    for (const leaf of this.leaves) {
      if (slot >= leaf.base && slot < leaf.base + leaf.info.size) {
        const state = leaf.info.states.find((s) => leaf.base + s.offset === slot);
        name = state ? `${leaf.path}.${state.name}` : `memory inside ${leaf.path}`;
        break;
      }
    }
    this.failure = `${name} stopped being a finite number at time ${formatTime(this.mem.time)}. The model is unstable here: try a smaller timestep, "method rk4", or check for a division by zero.`;
    this.mem.events.push({ time: this.mem.time, source: 'simulator', message: this.failure, kind: 'error' });
  }

  /**
   * Step until simulated time reaches `target`, or until `budgetMs` of real time is used.
   * Returns the number of steps taken.
   */
  advance(target: number, budgetMs = Infinity): number {
    const dt = this.mem.dt;
    const start = budgetMs === Infinity ? 0 : performance.now();
    let steps = 0;
    while (this.mem.time + dt * 0.5 <= target && !this.failure && !this.finished) {
      this.step();
      steps++;
      if ((steps & 31) === 0 && budgetMs !== Infinity && performance.now() - start > budgetMs) break;
    }
    return steps;
  }

  /** Run a fixed number of steps (used by tests and the "step" button). */
  run(steps: number): void {
    for (let i = 0; i < steps && !this.failure && !this.finished; i++) this.step();
  }

  read(slot: number): number {
    return this.mem.V[slot];
  }

  /** Read a signal by its dotted path, e.g. "upper.level". */
  value(id: string): number {
    const s = this.signalById.get(id);
    return s ? this.mem.V[s.slot] : NaN;
  }

  // ---------------------------------------------------------------- hot reload

  /** Capture state so an edited model can continue from where this one is. */
  capture(): Snapshot {
    const V = this.mem.V;
    const snap: Snapshot = { time: this.mem.time, states: new Map(), hidden: new Map(), overrides: new Map() };
    for (const leaf of this.leaves) {
      for (const s of leaf.info.states) snap.states.set(`${leaf.path}.${s.name}`, V[leaf.base + s.offset]);
      const firstHidden = leaf.info.symbols.size;
      if (leaf.info.size > firstHidden || leaf.delays.length > 0) {
        snap.hidden.set(leaf.path, {
          text: leaf.info.def.text,
          values: Array.from(V.subarray(leaf.base + firstHidden, leaf.base + leaf.info.size)),
          delays: leaf.delays.map((d) => d.snapshot()),
        });
      }
    }
    for (const t of this.tunables) if (t.override !== undefined) snap.overrides.set(t.id, t.override);
    return snap;
  }

  restore(snap: Snapshot): void {
    const V = this.mem.V;
    for (const t of this.tunables) {
      const value = snap.overrides.get(t.id);
      if (value !== undefined) t.override = value;
    }
    this.applyTunables();
    for (const leaf of this.leaves) {
      for (const s of leaf.info.states) {
        const value = snap.states.get(`${leaf.path}.${s.name}`);
        if (value !== undefined) V[leaf.base + s.offset] = value;
      }
      const hidden = snap.hidden.get(leaf.path);
      const firstHidden = leaf.info.symbols.size;
      if (hidden && hidden.text === leaf.info.def.text && hidden.values.length === leaf.info.size - firstHidden && hidden.delays.length === leaf.delays.length) {
        V.set(hidden.values, leaf.base + firstHidden);
        leaf.delays.forEach((d, i) => d.restore(hidden.delays[i]));
      }
    }
    this.mem.time = snap.time;
    this.timeBase = snap.time;
    this.stepsSinceBase = 0;
    this.mem.step = Math.round(snap.time / this.mem.dt);
    this.refresh();
  }
}

export function formatTime(t: number): string {
  return Math.abs(t) >= 100 ? t.toFixed(1) : t.toFixed(2);
}
