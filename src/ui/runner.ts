// Drives a Simulation in real time from the browser's animation frames.

import type { Simulation } from '../engine';

type Listener = () => void;

/** Real time one frame may spend stepping, so the page stays responsive. */
const FRAME_BUDGET_MS = 10;

export class Runner {
  sim: Simulation | undefined;
  running = false;
  /** User speed multiplier on top of the system's own speed. Infinity runs as fast as possible. */
  multiplier = 1;
  /** Span of simulated time the charts show. */
  window = 30;
  /** Simulated time units per real second, measured. */
  rate = 0;
  /** True when the model is too heavy to keep up with the requested speed. */
  lagging = false;
  /** Signals the user picked to plot, by id. */
  probes: string[] = [];
  /** Span of time the sequence chart shows, as a fraction of `window`. Messages need a closer view than signals. */
  sequenceZoom = 0.25;

  private target = 0;
  private last = 0;
  private raf = 0;
  private frameListeners = new Set<Listener>();
  private stateListeners = new Set<Listener>();
  /** Bumped whenever something the React tree renders from changes. */
  version = 0;

  onFrame(listener: Listener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }
  onState = (listener: Listener): (() => void) => {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  };
  getVersion = (): number => this.version;

  private emitState(): void {
    this.version++;
    for (const l of this.stateListeners) l();
  }
  /** Ask every chart and readout to redraw once. */
  invalidate(): void {
    for (const l of this.frameListeners) l();
  }

  setSim(sim: Simulation | undefined, options: { window?: number } = {}): void {
    this.sim = sim;
    if (options.window !== undefined) this.window = options.window;
    this.target = sim?.time ?? 0;
    this.rate = 0;
    this.lagging = false;
    this.syncRecorder();
    if (!sim || sim.failure || sim.finished) this.running = false;
    this.emitState();
    this.invalidate();
    if (this.running) this.schedule();
  }

  setWindow(window: number): void {
    this.window = window;
    this.syncRecorder();
    this.emitState();
    this.invalidate();
  }

  setSequenceZoom(zoom: number): void {
    this.sequenceZoom = zoom;
    this.emitState();
    this.invalidate();
  }

  setMultiplier(multiplier: number): void {
    this.multiplier = multiplier;
    this.target = this.sim?.time ?? 0;
    this.emitState();
  }

  /** Record the charted signals and the probes, at a resolution that covers the window. */
  syncRecorder(): void {
    const sim = this.sim;
    if (!sim) return;
    const slots = new Set<number>();
    for (const chart of sim.charts) for (const s of chart.series) slots.add(s.slot);
    this.probes = this.probes.filter((id) => sim.signal(id));
    for (const id of this.probes) slots.add(sim.signal(id)!.slot);
    sim.recorder.retainOnly(slots);
    for (const slot of slots) sim.recorder.track(slot);
    sim.recorder.minInterval = this.window / (sim.recorder.capacity - 1);
  }

  toggleProbe(id: string): void {
    this.probes = this.probes.includes(id) ? this.probes.filter((p) => p !== id) : [...this.probes, id].slice(-8);
    this.syncRecorder();
    this.emitState();
    this.invalidate();
  }

  play(): void {
    const sim = this.sim;
    if (!sim || this.running) return;
    if (sim.failure || sim.finished) sim.reset();
    this.running = true;
    this.target = sim.time;
    this.last = 0;
    this.emitState();
    this.schedule();
  }

  pause(): void {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.sim?.refresh();
    this.emitState();
    this.invalidate();
  }

  toggle(): void {
    if (this.running) this.pause();
    else this.play();
  }

  stepOnce(): void {
    const sim = this.sim;
    if (!sim) return;
    this.pause();
    sim.step();
    sim.refresh();
    this.target = sim.time;
    this.emitState();
    this.invalidate();
  }

  /** Pause, then advance until the next message is sent or arrives. */
  nextMessage(): void {
    const sim = this.sim;
    if (!sim) return;
    this.pause();
    const before = sim.messageVersion;
    const started = performance.now();
    // Give up after a moment if nothing is sending, so the page never hangs.
    while (sim.messageVersion === before && !sim.failure && !sim.finished && performance.now() - started < 400) {
      sim.stepToNextMessage(500);
    }
    sim.refresh();
    this.target = sim.time;
    this.emitState();
    this.invalidate();
  }

  reset(): void {
    const sim = this.sim;
    if (!sim) return;
    sim.reset();
    this.target = 0;
    this.rate = 0;
    this.lagging = false;
    this.emitState();
    this.invalidate();
  }

  /** Jump ahead without waiting, e.g. to fill the charts when the app opens. */
  fastForward(duration: number): void {
    const sim = this.sim;
    if (!sim) return;
    sim.advance(sim.time + duration, 250);
    sim.refresh();
    this.target = sim.time;
    this.invalidate();
  }

  setTunable(id: string, value: number | undefined): void {
    const sim = this.sim;
    if (!sim) return;
    sim.setTunable(id, value);
    if (!this.running) sim.refresh();
    this.emitState();
    this.invalidate();
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    this.running = false;
  }

  private schedule(): void {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number): void => {
    const sim = this.sim;
    if (!sim || !this.running) return;
    // Cap the gap so a background tab does not come back with minutes to catch up.
    const elapsed = this.last === 0 ? 0 : Math.min(now - this.last, 100) / 1000;
    this.last = now;
    const before = sim.time;
    const wasLagging = this.lagging;
    if (this.multiplier === Infinity) {
      sim.advance(Infinity, FRAME_BUDGET_MS);
      this.lagging = false;
    } else {
      this.target += elapsed * sim.settings.speed * this.multiplier;
      sim.advance(this.target, FRAME_BUDGET_MS);
      this.lagging = this.target - sim.time > sim.settings.timestep * 2;
      if (this.lagging) this.target = sim.time;
    }
    if (elapsed > 0) this.rate += ((sim.time - before) / elapsed - this.rate) * 0.1;
    this.invalidate();
    if (sim.failure || sim.finished) {
      this.running = false;
      this.emitState();
      return;
    }
    if (wasLagging !== this.lagging) this.emitState();
    this.schedule();
  };
}
