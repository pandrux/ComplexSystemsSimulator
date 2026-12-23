import { describe, expect, it } from 'vitest';
import { buildSimulation, loadProgram } from '../src/engine';
import { BUILTIN_MODULES, EXAMPLE_SYSTEMS, EXAMPLE_TYPES, NEW_MODULE_TEMPLATE, NEW_SYSTEM_TEMPLATE } from '../src/library';

const sources = [...BUILTIN_MODULES, ...EXAMPLE_SYSTEMS, ...EXAMPLE_TYPES, NEW_MODULE_TEMPLATE('Custom'), NEW_SYSTEM_TEMPLATE('Fresh')];
const program = loadProgram(sources.map((text, i) => ({ id: String(i), text })));

function build(name: string) {
  const result = buildSimulation(program.defs, name, program.broken);
  expect(result.diagnostics.map((d) => `${d.def} ${d.span.line}: ${d.message}`)).toEqual([]);
  return result.sim!;
}

describe('built-in library', () => {
  it('parses and checks without any problems', () => {
    const problems = [...program.diagnostics.values()].flat().map((d) => `${d.def} line ${d.span.line}: ${d.message}`);
    expect(problems).toEqual([]);
  });

  it('gives every module a description and a category', () => {
    for (const def of program.defs.values()) {
      if (def.name === 'Custom' || def.name === 'Fresh') continue;
      if (def.type !== 'module' && def.type !== 'system') continue;
      expect(def.about, def.name).toBeTruthy();
      expect(def.category, def.name).toBeTruthy();
    }
  });

  const systems = [...program.defs.values()].filter((d) => d.type === 'system').map((d) => d.name);
  it.each(systems)('%s builds cleanly and runs without blowing up', (name) => {
    const sim = build(name);
    sim.run(4000);
    expect(sim.failure).toBeUndefined();
    for (const chart of sim.charts) {
      for (const s of chart.series) expect(Number.isFinite(sim.read(s.slot)), `${name}: ${s.label}`).toBe(true);
    }
  });
});

describe('example behaviour', () => {
  it('TankLevelControl settles on the target and recovers from the disturbance', () => {
    const sim = build('TankLevelControl');
    sim.advance(38);
    expect(sim.value('lower.level')).toBeCloseTo(2, 1);
    sim.setTunable('target', 3);
    sim.advance(78);
    expect(sim.value('lower.level')).toBeCloseTo(3, 1);
  });

  it('PredatorPrey conserves the Lotka-Volterra invariant', () => {
    const sim = build('PredatorPrey');
    const invariant = () => {
      const x = sim.value('rabbits.population');
      const y = sim.value('foxes.population');
      return 0.1 * x - 0.4 * Math.log(x) + 0.4 * y - 1.1 * Math.log(y);
    };
    const start = invariant();
    sim.advance(50);
    expect(invariant()).toBeCloseTo(start, 5);
  });

  it('RegionalEpidemic spreads from the harbour to the other cities and then stops', () => {
    const sim = build('RegionalEpidemic');
    let peakCapital = 0;
    let peakHill = 0;
    let restricted = false;
    while (!sim.finished) {
      sim.step();
      peakCapital = Math.max(peakCapital, sim.value('capital.prevalence'));
      peakHill = Math.max(peakHill, sim.value('hilltown.prevalence'));
      restricted ||= sim.value('capital.restricted') === 1;
    }
    expect(sim.time).toBeCloseTo(400, 6);
    expect(peakCapital).toBeGreaterThan(0.01);
    expect(peakHill).toBeGreaterThan(0.01);
    expect(restricted).toBe(true);
    const total = sim.value('capital.town.S') + sim.value('capital.town.I') + sim.value('capital.town.R');
    expect(total).toBeCloseTo(900000, 0);
  });

  it('Thermostat keeps the room near the setting and logs its switching', () => {
    const sim = build('Thermostat');
    sim.advance(86400);
    expect(Math.abs(sim.value('room.temperature') - 20)).toBeLessThan(1.5);
    expect(sim.eventCount).toBeGreaterThan(10);
    expect(sim.events.some((e) => e.message === 'switched on' && e.source === 'thermostat')).toBe(true);
  });

  it('SupplyChain amplifies a demand step upstream (bullwhip)', () => {
    const sim = build('SupplyChain');
    const peak = { shop: 0, wholesaler: 0, factory: 0 };
    while (sim.time < 60) {
      sim.step();
      for (const k of Object.keys(peak) as (keyof typeof peak)[]) peak[k] = Math.max(peak[k], sim.value(`${k}.orders`));
    }
    expect(peak.shop).toBeGreaterThan(5);
    expect(peak.wholesaler).toBeGreaterThan(peak.shop);
    expect(peak.factory).toBeGreaterThan(peak.wholesaler);
  });

  it('FireflySync locks in step with strong coupling and not without it', () => {
    const sim = build('FireflySync');
    sim.setTunable('coupling', 5);
    sim.advance(30);
    expect(sim.value('order')).toBeGreaterThan(0.9);
    sim.reset();
    sim.setTunable('coupling', 0);
    let lowest = 1;
    while (sim.time < 30) {
      sim.step();
      lowest = Math.min(lowest, sim.value('order'));
    }
    expect(lowest).toBeLessThan(0.3);
  });

  it('LorenzAttractor copies diverge', () => {
    const sim = build('LorenzAttractor');
    sim.advance(5);
    expect(sim.value('gap')).toBeLessThan(0.01);
    sim.advance(40);
    expect(sim.value('gap')).toBeGreaterThan(1);
  });
});

describe('train control walkthrough', () => {
  const run = (loss: number, until: number) => {
    const sim = build('TrainControlWalkthrough');
    sim.setTunable('radioLoss', loss);
    let overran = false;
    let stopped = false;
    while (sim.time < until) {
      sim.step();
      const toSignal = sim.value('onboard.toSignal');
      const speed = sim.value('train.speed');
      // Passing the signal (distance wraps to a full lap) while it is known to be at Stop.
      if (toSignal > 2990 && speed > 0.5 && sim.value('onboard.aspect') === 0) overran = true;
      if (speed === 0 && sim.time > 60 && toSignal < 200) stopped = true;
    }
    return { sim, overran, stopped };
  };

  it('stops short of the signal at Stop and moves off when it clears', () => {
    const { sim, overran, stopped } = run(0, 400);
    expect(overran).toBe(false);
    expect(stopped).toBe(true);
    expect(sim.messages.every((m) => m.status === 'delivered' || m.status === 'in flight')).toBe(true);
    expect(sim.events.some((e) => e.message.startsWith('no wayside status'))).toBe(false);
    expect(sim.value('office.reportCount')).toBeGreaterThan(40);
    expect(sim.value('onboard.missedAcks')).toBe(0);
    expect(sim.lifelines).toEqual(['wayside', 'onboard', 'office']);
  });

  it('falls back to Stop when status messages stop arriving', () => {
    const { sim } = run(1, 60);
    expect(sim.value('onboard.aspect')).toBe(0);
    expect(sim.value('onboard.statusStale')).toBe(1);
    expect(sim.events.filter((e) => e.message.startsWith('no wayside status')).length).toBe(1);
    expect(sim.events[0].time).toBeCloseTo(12, 6);
  });

  it('notices unacknowledged position reports', () => {
    const sim = build('TrainControlWalkthrough');
    sim.setTunable('officeLoss', 1);
    sim.advance(40);
    expect(sim.value('onboard.missedAcks')).toBeGreaterThanOrEqual(4);
    expect(sim.events.some((e) => e.message === 'position report not acknowledged')).toBe(true);
  });
});
