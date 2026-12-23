import type { Method } from './ast';
import type { ModuleInfo } from './analyze';
import type { Action, Num } from './compile';
import { DelayLine, Mem, Recorder, type DelaySnapshot, type EventHost, type Msg, type MsgType, type SimEvent } from './memory';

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
  /** Position among all instances of the simulation. */
  index: number;
  /** Per outbox: every inbox its messages reach. */
  routes: Route[][];
  /** Per inbox: the handler for each message type, and the "on any" handler. */
  onMessage: Map<number, MessageHandler>[];
  onAny: (MessageHandler | undefined)[];
  /** Per timer: what runs when it expires. */
  onTimer: (Action | undefined)[];
  onStart: Action | undefined;
}

/** Properties of one message connection. Each is evaluated when a message is sent. */
export interface Link {
  delay?: Num;
  jitter?: Num;
  loss?: Num;
}

/** Where messages from an outbox end up, and the links they cross on the way. */
export interface Route {
  leaf: Leaf;
  inbox: number;
  hops: Link[];
}

export interface MessageHandler {
  run: Action;
  /** First slot the message's fields are copied into before the handler runs; -1 for "on any". */
  slot: number;
}

export type MessageStatus = 'in flight' | 'delivered' | 'lost' | 'unhandled' | 'no receiver';

/** One message, from the moment it is sent. Kept for the sequence chart and the message log. */
export interface MessageRecord {
  id: number;
  type: MsgType;
  values: number[];
  /** Path of the sending instance. */
  from: string;
  /** Path of the receiving instance; undefined when the outbox is not connected. */
  to: string | undefined;
  sentAt: number;
  /** When it arrives (or would have arrived, if lost). */
  arriveAt: number;
  status: MessageStatus;
}

/** A timer running out. */
export interface TimerRecord {
  time: number;
  source: string;
  timer: string;
}

interface QueuedEvent {
  time: number;
  /** Tie-break: events at the same time run in the order they were scheduled. */
  seq: number;
  kind: 'deliver' | 'timer';
  leaf: Leaf;
  /** Inbox index or timer index. */
  index: number;
  msg?: Msg;
  record?: MessageRecord;
  generation?: number;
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
  /** True for an inbox or outbox. Message ports carry no value, so `slot` is -1. */
  message?: boolean;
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
  /** True for a connection that carries messages rather than a signal. */
  message?: boolean;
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
  /** Source text of each instance's module, to tell unchanged instances from edited ones. */
  texts: Map<string, string>;
  /** Messages on their way when the snapshot was taken. */
  pending: { time: number; to: string; inbox: string; type: string; values: number[]; record: MessageRecord }[];
  messages: MessageRecord[];
  timerLog: TimerRecord[];
  messageCount: number;
  events: SimEvent[];
  eventCount: number;
}

const MAX_EVENTS = 400;
const MAX_MESSAGES = 1500;
const MAX_EVENTS_PER_STEP = 100000;

export class Simulation implements EventHost {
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

  /** Instances that send or receive messages, in the order they were declared. */
  lifelines: string[] = [];
  msgTypes = new Map<string, MsgType>();
  /** Recent messages, oldest first. */
  messages: MessageRecord[] = [];
  /** Total messages sent, including ones no longer kept in `messages`. */
  messageCount = 0;
  /** Bumped whenever a message is sent or arrives. */
  messageVersion = 0;
  timerLog: TimerRecord[] = [];
  /** Pending deliveries and timer expiries: a binary heap ordered by time. */
  private queue: QueuedEvent[] = [];
  private queueSeq = 0;
  private unhandledNoted = new Set<string>();

  constructor(readonly systemName: string, readonly settings: SimSettings, size: number) {
    this.mem = new Mem(size);
    this.mem.dt = settings.timestep;
    this.mem.host = this;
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

  /** Back to time 0. `runStart` is false only while restoring a snapshot. */
  reset(runStart = true): void {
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
    this.queue.length = 0;
    this.queueSeq = 0;
    this.messages = [];
    this.messageCount = 0;
    this.messageVersion++;
    this.timerLog = [];
    this.unhandledNoted.clear();
    mem.current = undefined;
    this.applyTunables();
    for (const r of this.resetters) r();
    this.recorder.clear();
    if (runStart) this.runStart(this.leaves);
    this.refresh();
  }

  // ------------------------------------------------------- messages and timers

  private runStart(leaves: Leaf[]): void {
    const mem = this.mem;
    mem.major = true;
    mem.record = true;
    for (const leaf of leaves) leaf.onStart?.();
  }

  private enqueue(event: Omit<QueuedEvent, 'seq'>): void {
    const q = this.queue;
    const item: QueuedEvent = { ...event, seq: this.queueSeq++ };
    let i = q.length;
    q.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (q[parent].time < item.time || (q[parent].time === item.time && q[parent].seq < item.seq)) break;
      q[i] = q[parent];
      i = parent;
    }
    q[i] = item;
  }

  private dequeue(): QueuedEvent {
    const q = this.queue;
    const top = q[0];
    const last = q.pop()!;
    const n = q.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= n) break;
        const right = child + 1;
        if (right < n && (q[right].time < q[child].time || (q[right].time === q[child].time && q[right].seq < q[child].seq))) child = right;
        if (last.time < q[child].time || (last.time === q[child].time && last.seq < q[child].seq)) break;
        q[i] = q[child];
        i = child;
      }
      q[i] = last;
    }
    return top;
  }

  private logMessage(record: Omit<MessageRecord, 'id'>): MessageRecord {
    const full: MessageRecord = { ...record, id: this.messageCount++ };
    this.messages.push(full);
    if (this.messages.length > MAX_MESSAGES * 2) this.messages.splice(0, this.messages.length - MAX_MESSAGES);
    this.messageVersion++;
    return full;
  }

  post(leafIndex: number, outbox: number, type: MsgType, values: number[], after: number): void {
    const mem = this.mem;
    const leaf = this.leaves[leafIndex];
    const routes = leaf.routes[outbox];
    const now = mem.time;
    if (routes.length === 0) {
      this.logMessage({ type, values, from: leaf.path, to: undefined, sentAt: now, arriveAt: now + after, status: 'no receiver' });
      return;
    }
    for (const route of routes) {
      let delay = after;
      let lost = false;
      for (const hop of route.hops) {
        let d = hop.delay ? hop.delay() : 0;
        if (hop.jitter) d += hop.jitter() * mem.random();
        if (d > 0) delay += d;
        if (hop.loss && mem.random() < hop.loss()) lost = true;
      }
      const record = this.logMessage({
        type, values, from: leaf.path, to: route.leaf.path, sentAt: now, arriveAt: now + delay, status: lost ? 'lost' : 'in flight',
      });
      if (!lost) this.enqueue({ time: now + delay, kind: 'deliver', leaf: route.leaf, index: route.inbox, msg: { type, values }, record });
    }
  }

  forward(leafIndex: number, outbox: number, after: number): void {
    const msg = this.mem.current;
    if (msg) this.post(leafIndex, outbox, msg.type, msg.values, after);
  }

  startTimer(leafIndex: number, timer: number, duration: number, repeat: boolean): void {
    const leaf = this.leaves[leafIndex];
    const slot = leaf.base + leaf.info.timers[timer].offset;
    const V = this.mem.V;
    if (!(duration > 0)) {
      if (repeat || duration !== duration) {
        V[slot] = Infinity;
        V[slot + 1]++;
        this.mem.events.push({
          time: this.mem.time, source: leaf.path, kind: 'error',
          message: `Timer "${leaf.info.timers[timer].name}" was started with a duration of ${duration}. A repeating timer needs a period greater than zero, so it was not started.`,
        });
        return;
      }
      duration = 0;
    }
    V[slot] = this.mem.time + duration;
    V[slot + 1]++;
    V[slot + 2] = repeat ? duration : 0;
    this.enqueue({ time: V[slot], kind: 'timer', leaf, index: timer, generation: V[slot + 1] });
  }

  cancelTimer(leafIndex: number, timer: number): void {
    const leaf = this.leaves[leafIndex];
    const slot = leaf.base + leaf.info.timers[timer].offset;
    this.mem.V[slot] = Infinity;
    // Any expiry already queued for this timer now belongs to an old generation and is ignored.
    this.mem.V[slot + 1]++;
  }

  /** Deliver every message and fire every timer that is due by `upTo`, in time order. */
  private processEvents(upTo: number): void {
    const mem = this.mem;
    const V = mem.V;
    const limit = upTo + mem.dt * 1e-9;
    mem.major = true;
    mem.record = true;
    let handled = 0;
    while (this.queue.length > 0 && this.queue[0].time <= limit) {
      const event = this.dequeue();
      const leaf = event.leaf;
      mem.time = event.time;
      if (event.kind === 'timer') {
        const slot = leaf.base + leaf.info.timers[event.index].offset;
        if (V[slot + 1] !== event.generation) continue;
        const period = V[slot + 2];
        if (period > 0) {
          V[slot] = event.time + period;
          this.enqueue({ time: V[slot], kind: 'timer', leaf, index: event.index, generation: event.generation });
        } else {
          V[slot] = Infinity;
        }
        this.timerLog.push({ time: event.time, source: leaf.path, timer: leaf.info.timers[event.index].name });
        if (this.timerLog.length > MAX_MESSAGES * 2) this.timerLog.splice(0, this.timerLog.length - MAX_MESSAGES);
        leaf.onTimer[event.index]?.();
      } else {
        const msg = event.msg!;
        const handler = leaf.onMessage[event.index]?.get(msg.type.id) ?? leaf.onAny[event.index];
        const record = event.record;
        if (!handler) {
          if (record) record.status = 'unhandled';
          const key = `${leaf.path}/${msg.type.name}`;
          if (!this.unhandledNoted.has(key)) {
            this.unhandledNoted.add(key);
            mem.events.push({
              time: event.time, source: leaf.path, kind: 'event',
              message: `received ${msg.type.name} at "${leaf.info.inboxes[event.index].name}" but has no handler for it, so it was ignored`,
            });
          }
        } else {
          if (handler.slot >= 0) for (let i = 0; i < msg.values.length; i++) V[handler.slot + i] = msg.values[i];
          mem.current = msg;
          handler.run();
          mem.current = undefined;
          if (record) record.status = 'delivered';
        }
        this.messageVersion++;
      }
      if (++handled > MAX_EVENTS_PER_STEP) {
        this.failure = `More than ${MAX_EVENTS_PER_STEP} messages and timers were due at time ${formatTime(event.time)}. This usually means modules answer each other with no delay, or a timer restarts itself with a period of zero.`;
        mem.events.push({ time: event.time, source: 'simulator', message: this.failure, kind: 'error' });
        break;
      }
    }
    mem.time = upTo;
  }

  /** Step until the next message is sent or arrives (for walking through an exchange). */
  stepToNextMessage(maxSteps = 200000): number {
    const before = this.messageVersion;
    let steps = 0;
    while (steps < maxSteps && this.messageVersion === before && !this.failure && !this.finished) {
      this.step();
      steps++;
    }
    return steps;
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

    // Messages and timers that are due happen first, so this step sees their effects.
    if (this.queue.length > 0 && this.queue[0].time <= t0 + dt * 1e-9) {
      this.processEvents(t0);
      if (this.failure) return;
    }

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
    const snap: Snapshot = {
      time: this.mem.time, states: new Map(), hidden: new Map(), overrides: new Map(), texts: new Map(),
      pending: [], messages: this.messages.slice(), timerLog: this.timerLog.slice(), messageCount: this.messageCount,
      events: this.mem.events.slice(), eventCount: this.eventCount,
    };
    for (const leaf of this.leaves) {
      snap.texts.set(leaf.path, leaf.info.def.text);
      for (const s of leaf.info.states) snap.states.set(`${leaf.path}.${s.name}`, V[leaf.base + s.offset]);
      const firstHidden = leaf.info.declaredSize;
      if (leaf.info.size > firstHidden || leaf.delays.length > 0) {
        snap.hidden.set(leaf.path, {
          text: leaf.info.def.text,
          values: Array.from(V.subarray(leaf.base + firstHidden, leaf.base + leaf.info.size)),
          delays: leaf.delays.map((d) => d.snapshot()),
        });
      }
    }
    for (const t of this.tunables) if (t.override !== undefined) snap.overrides.set(t.id, t.override);
    for (const event of this.queue) {
      if (event.kind !== 'deliver' || !event.msg || !event.record) continue;
      snap.pending.push({
        time: event.time, to: event.leaf.path, inbox: event.leaf.info.inboxes[event.index].name,
        type: event.msg.type.name, values: event.msg.values, record: event.record,
      });
    }
    return snap;
  }

  restore(snap: Snapshot): void {
    const mem = this.mem;
    const V = mem.V;
    for (const t of this.tunables) {
      const value = snap.overrides.get(t.id);
      if (value !== undefined) t.override = value;
    }
    this.reset(false);
    mem.time = snap.time;
    this.timeBase = snap.time;
    this.stepsSinceBase = 0;
    mem.step = Math.round(snap.time / mem.dt);
    this.messages = snap.messages.slice();
    this.timerLog = snap.timerLog.slice();
    this.messageCount = snap.messageCount;
    mem.events.push(...snap.events);
    this.droppedEvents = snap.eventCount - snap.events.length;
    this.eventCount = snap.eventCount;

    // Instances whose module text is unchanged carry on exactly; new or edited ones start afresh.
    const fresh: Leaf[] = [];
    const byPath = new Map<string, Leaf>();
    for (const leaf of this.leaves) {
      byPath.set(leaf.path, leaf);
      for (const s of leaf.info.states) {
        const value = snap.states.get(`${leaf.path}.${s.name}`);
        if (value !== undefined) V[leaf.base + s.offset] = value;
      }
      const hidden = snap.hidden.get(leaf.path);
      const hiddenSize = leaf.info.size - leaf.info.declaredSize;
      let same = snap.texts.get(leaf.path) === leaf.info.def.text;
      if (same && (hiddenSize > 0 || leaf.delays.length > 0)) {
        if (hidden && hidden.values.length === hiddenSize && hidden.delays.length === leaf.delays.length) {
          V.set(hidden.values, leaf.base + leaf.info.declaredSize);
          leaf.delays.forEach((d, i) => d.restore(hidden.delays[i]));
        } else {
          same = false;
        }
      }
      if (!same) {
        fresh.push(leaf);
        continue;
      }
      // Running timers were captured with the hidden memory; put their expiries back in the queue.
      leaf.info.timers.forEach((timer, i) => {
        const slot = leaf.base + timer.offset;
        if (V[slot] !== Infinity) this.enqueue({ time: V[slot], kind: 'timer', leaf, index: i, generation: V[slot + 1] });
      });
    }
    for (const item of snap.pending) {
      const leaf = byPath.get(item.to);
      const inbox = leaf ? leaf.info.inboxes.findIndex((p) => p.name === item.inbox) : -1;
      const type = this.msgTypes.get(item.type);
      if (leaf && inbox >= 0 && type && type.fields.length === item.values.length) {
        this.enqueue({ time: item.time, kind: 'deliver', leaf, index: inbox, msg: { type, values: item.values }, record: item.record });
      } else {
        item.record.status = 'lost';
      }
    }
    this.runStart(fresh);
    this.messageVersion++;
    this.refresh();
  }
}

export function formatTime(t: number): string {
  return Math.abs(t) >= 100 ? t.toFixed(1) : t.toFixed(2);
}
