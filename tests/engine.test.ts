import { describe, expect, it } from 'vitest';
import { parse, simulate } from '../src/engine';

const errorsOf = (src: string) => parse(src).diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);

function build(src: string, system: string) {
  const result = simulate(src, system);
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  if (!result.sim) throw new Error(`build failed: ${errors.map((d) => `${d.span.line}: ${d.message}`).join('\n')}`);
  return result.sim;
}

describe('parser', () => {
  it('parses a module with declarations and behaviour', () => {
    const { definitions, diagnostics } = parse(`
module Tank
  about "A leaky tank"
  input inflow = 0 [m3/s] "water coming in"
  param area = 2 from 0.5 to 10 [m2]
  state level = 1
  output outflow = 0.5 * sqrt(max(level, 0))
  rate level = (inflow - outflow) / area
end`);
    expect(diagnostics).toEqual([]);
    const def = definitions[0];
    expect(def.type).toBe('module');
    if (def.type !== 'module') return;
    expect(def.about).toBe('A leaky tank');
    expect(def.decls.map((d) => `${d.kind} ${d.name}`)).toEqual(['input inflow', 'param area', 'state level', 'output outflow']);
    expect(def.decls[0].unit).toBe('m3/s');
    expect(def.decls[0].doc).toBe('water coming in');
    expect(def.body.map((s) => s.type)).toEqual(['assign', 'rate']);
  });

  it('reports several problems with line numbers and keeps going', () => {
    const { diagnostics } = parse(`
module Broken
  input = 3
  output y
  y = 2 +* 3
  y = (1 + 2
end`);
    expect(diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(diagnostics[0].span.line).toBe(3);
  });

  it('explains = versus ==', () => {
    expect(errorsOf('module M\n output y\n if 1 = 1 then\n y = 1\n end\nend')[0]).toContain('==');
  });

  it('notices a missing end', () => {
    expect(errorsOf('module M\n output y\n y = 1\n')[0]).toContain('missing its closing "end"');
  });
});

describe('module checks', () => {
  const check = (body: string) => simulate(`module M\n${body}\nend\nsystem S\n use M as m\nend`, 'S').diagnostics.map((d) => d.message);

  it('rejects assigning a state directly', () => {
    expect(check('state x = 0\nx = 1')[0]).toContain('"x" is a state');
  });
  it('rejects reading an output before it has a value', () => {
    expect(check('output n\nn = n + 1')[0]).toContain('read before it is given a value');
  });
  it('suggests close names', () => {
    expect(check('input level = 0\noutput y\ny = levle * 2')[0]).toContain('Did you mean "level"');
  });
  it('checks argument counts', () => {
    expect(check('output y\ny = clamp(1)')[0]).toContain('clamp() takes 3 arguments');
  });
});

describe('simulation', () => {
  it('integrates exponential decay accurately with rk4', () => {
    const sim = build(`
module Decay
  param k = 1
  state x = 1
  output y = x
  rate x = -k * x
end
system S
  timestep 0.01
  method rk4
  use Decay as d
end`, 'S');
    sim.run(100);
    expect(sim.time).toBeCloseTo(1, 9);
    sim.refresh();
    expect(sim.value('d.x')).toBeCloseTo(Math.exp(-1), 8);
  });

  it('euler matches the textbook recurrence', () => {
    const sim = build(`
module Decay
  state x = 1
  rate x = -x
end
system S
  timestep 0.1
  use Decay as d
end`, 'S');
    sim.run(10);
    expect(sim.value('d.x')).toBeCloseTo(Math.pow(0.9, 10), 12);
  });

  it('wires modules, and evaluation order does not depend on declaration order', () => {
    const src = (order: string[]) => `
module Const
  param value = 3
  output out = value
end
module Gain
  input in = 0
  param k = 2
  output out = k * in
end
system S
  ${order.join('\n  ')}
  connect c.out -> a.in
  connect a.out -> b.in
end`;
    for (const order of [
      ['use Const as c', 'use Gain as a', 'use Gain as b with k = 10'],
      ['use Gain as b with k = 10', 'use Gain as a', 'use Const as c'],
    ]) {
      const sim = build(src(order), 'S');
      sim.step();
      expect(sim.value('b.out')).toBe(60);
    }
  });

  it('keeps a feedback loop through state exact (no stale inputs)', () => {
    // Two integrators in a ring form a harmonic oscillator: x'' = -x.
    const sim = build(`
module Integrator
  input in = 0
  state x = 0
  output out = x
  rate x = in
end
system Ring
  timestep 0.001
  method rk4
  use Integrator as a with x = 1
  use Integrator as b
  connect a.out -> b.in
  connect -b.out -> a.in
end`, 'Ring');
    sim.run(Math.round(Math.PI / 0.001));
    expect(sim.time).toBeCloseTo(3.142, 3);
    expect(sim.value('a.x')).toBeCloseTo(Math.cos(sim.time), 6);
    expect(sim.value('b.x')).toBeCloseTo(Math.sin(sim.time), 6);
  });

  it('supports expressions on connections, using system params', () => {
    const sim = build(`
module Const
  param value = 3
  output out = value
end
module Probe
  input in = 0
  output out = in
end
system S
  param scale = 4
  use Const as a
  use Const as b with value = scale + 1
  use Probe as p
  connect (a.out + b.out) * scale -> p.in
end`, 'S');
    sim.step();
    expect(sim.value('p.out')).toBe(32);
    sim.setTunable('scale', 1);
    sim.step();
    expect(sim.value('p.out')).toBe(5);
  });

  it('runs "when" once per rising edge and applies "next"', () => {
    const sim = build(`
module Counter
  input in = 0
  state count = 0
  output out = count
  when in > 0.5 then
    next count = count + 1
    emit "tick", count + 1
  end
end
module Square
  param period = 1
  output out = if mod(time, period) < period / 2 then 1 else 0
end
system S
  timestep 0.01
  use Square as sq
  use Counter as c
  connect sq.out -> c.in
end`, 'S');
    sim.run(350);
    expect(sim.value('c.count')).toBe(4);
    expect(sim.events.map((e) => e.message)).toEqual(['tick', 'tick', 'tick', 'tick']);
    expect(sim.events[3].value).toBe(4);
    expect(sim.events[1].time).toBeCloseTo(1, 6);
  });

  it('nests systems and exposes their inputs and outputs', () => {
    const sim = build(`
module Integrator
  input in = 0
  state x = 0
  output out = x
  rate x = in
end
system Doubler
  param gain = 2
  input u = 1
  output y = acc.out * gain
  use Integrator as acc
  connect u -> acc.in
end
system Top
  timestep 0.1
  use Doubler as first
  use Doubler as second with gain = 10
  connect first.y -> second.u
  chart "Out": second.y, first.acc.x
end`, 'Top');
    sim.run(10);
    sim.refresh();
    // first.acc integrates 1 -> t; first.y = 2t; second.acc integrates 2t.
    expect(sim.value('first.acc.x')).toBeCloseTo(1, 9);
    expect(sim.value('first.y')).toBeCloseTo(2, 9);
    expect(sim.value('second.y')).toBeCloseTo(9, 9); // Euler sum of 2 * 0.1 * k * 0.1, k = 0..9, times 10
    expect(sim.charts[0].series.map((s) => s.label)).toEqual(['second.y', 'first.acc.x']);
    expect(sim.graphs.get('')!.nodes.map((n) => n.kind)).toEqual(['system', 'system']);
  });

  it('delay() returns the signal from the past', () => {
    const sim = build(`
module Pipe
  param transit = 1
  output out = delay(time, transit, -1)
end
system S
  timestep 0.01
  use Pipe as p
end`, 'S');
    sim.run(50);
    sim.refresh();
    expect(sim.value('p.out')).toBe(-1);
    sim.run(250);
    sim.refresh();
    expect(sim.value('p.out')).toBeCloseTo(2, 6);
  });

  it('smooth() and integral() follow the chosen integration method', () => {
    const sim = build(`
module M
  output lag = smooth(1, 2, 0)
  output area = integral(time)
end
system S
  timestep 0.01
  method rk4
  use M as m
end`, 'S');
    sim.run(200);
    sim.refresh();
    expect(sim.value('m.lag')).toBeCloseTo(1 - Math.exp(-1), 7);
    expect(sim.value('m.area')).toBeCloseTo(2, 7);
  });

  it('is reproducible for a given seed and differs across seeds', () => {
    const src = (seed: number) => `
module Walk
  state x = 0
  output out = x
  next x = x + normal(0, 1)
end
system S
  seed ${seed}
  use Walk as w
end`;
    const run = (seed: number) => {
      const sim = build(src(seed), 'S');
      sim.run(100);
      return sim.value('w.x');
    };
    expect(run(5)).toBe(run(5));
    expect(run(5)).not.toBe(run(6));
  });

  it('breaks instant feedback loops with a warning instead of failing', () => {
    const result = simulate(`
module Gain
  input in = 0
  param k = 0.5
  output out = k * in + 1
end
system Loop
  use Gain as a
  use Gain as b
  connect a.out -> b.in
  connect b.out -> a.in
end`, 'Loop');
    expect(result.sim).toBeDefined();
    const warning = result.diagnostics.find((d) => d.severity === 'warning');
    expect(warning?.message).toContain('Instant feedback loop');
    result.sim!.run(60);
    // Converges to the fixed point of x = 0.5 * (0.5 * x + 1) + 1 = 2.
    expect(result.sim!.value('a.out')).toBeCloseTo(2, 6);
  });

  it('previous() makes a loop well defined', () => {
    const result = simulate(`
module Gain
  input in = 0
  output out = 0.5 * previous(in, 0) + 1
end
system Loop
  use Gain as a
  use Gain as b
  connect a.out -> b.in
  connect b.out -> a.in
end`, 'Loop');
    expect(result.diagnostics).toEqual([]);
  });

  it('stops with a clear message when a state blows up', () => {
    const sim = build(`
module Boom
  state x = 1
  rate x = x * x * 1e6
end
system S
  timestep 1
  use Boom as b
end`, 'S');
    sim.run(50);
    expect(sim.failure).toContain('b.x stopped being a finite number');
  });

  it('reports wiring mistakes helpfully', () => {
    const messages = simulate(`
module Gain
  input in = 0
  param k = 1
  output out = k * in
end
system S
  use Gain as a
  use Gain as b
  use Gian as c
  connect a.out -> b.in
  connect a.out -> b.in
  connect a.output -> b.in
  connect a.out -> b.k
  use Gain as d with gain = 2
end`, 'S').diagnostics.map((d) => d.message);
    expect(messages.some((m) => m.includes('Did you mean "Gain"'))).toBe(true);
    expect(messages.some((m) => m.includes('already connected'))).toBe(true);
    expect(messages.some((m) => m.includes('"k" is a param'))).toBe(true);
    expect(messages.some((m) => m.includes('no param, input or state named "gain"'))).toBe(true);
  });

  it('carries state across a rebuild (hot reload)', () => {
    const src = (k: number) => `
module Grow
  param k = ${k}
  state x = 1
  output out = x + integral(1)
  rate x = k
end
system S
  timestep 0.1
  use Grow as g
end`;
    const first = build(src(1), 'S');
    first.run(10);
    const second = build(src(5), 'S');
    second.restore(first.capture());
    expect(second.time).toBeCloseTo(1, 9);
    expect(second.value('g.x')).toBeCloseTo(2, 9);
    second.run(10);
    expect(second.value('g.x')).toBeCloseTo(7, 9);
  });
});

describe('scheduling', () => {
  const tank = `
module Tank
  input inflow = 0
  input valve = 1
  state level = 1
  output outflow = valve * level
  output spill = if level > 5 then inflow else 0
  rate level = inflow - outflow - spill
end
module Gain
  input in = 0
  param k = 1
  output out = k * in
end`;

  it('does not mistake control through a state for an instant loop', () => {
    const result = simulate(`${tank}
system S
  use Tank as tank
  use Gain as controller with k = 0.5
  connect tank.level -> controller.in
  connect controller.out -> tank.valve
end`, 'S');
    expect(result.diagnostics).toEqual([]);
  });

  it('orders by output, so recirculating an outflow into the same tank is not a loop', () => {
    const result = simulate(`${tank}
system S
  timestep 0.1
  use Tank as tank
  connect 0.5 * tank.outflow -> tank.inflow
end`, 'S');
    expect(result.diagnostics).toEqual([]);
    const sim = result.sim!;
    sim.step();
    // level' = 0.5 * level - level = -0.5 * level, with the inflow seen in the same step.
    expect(sim.value('tank.level')).toBeCloseTo(0.95, 12);
  });
});

describe('half-typed definitions', () => {
  it('does not run a module whose text has syntax errors', async () => {
    const { loadProgram, buildSimulation } = await import('../src/engine');
    const program = loadProgram([
      { id: 'm', text: 'module Leak\n  state x = 1\n  output out = x\n  rate x = -x *\nend' },
      { id: 's', text: 'system S\n  use Leak as leak\nend' },
    ]);
    expect(program.broken.has('Leak')).toBe(true);
    const result = buildSimulation(program.defs, 'S', program.broken);
    expect(result.sim).toBeUndefined();
    expect(result.diagnostics[0].message).toContain('"Leak" has syntax errors');
  });
});
