import { describe, expect, it } from 'vitest';
import { loadProgram, simulate } from '../src/engine';

function build(src: string, system: string) {
  const result = simulate(src, system);
  const problems = result.diagnostics.map((d) => `${d.severity} line ${d.span.line}: ${d.message}`);
  if (!result.sim) throw new Error(`build failed:\n${problems.join('\n')}`);
  expect(problems).toEqual([]);
  return result.sim;
}
const messagesOf = (src: string, system: string) => simulate(src, system).diagnostics.map((d) => d.message);

const TYPES = `
enum Aspect: Stop, Approach, Clear
message Status(device, aspect: Aspect)
message Request(device)
message Ack
`;

const BEACON = `
module Beacon
  param id = 7
  param period = 4
  input aspect = Aspect.Clear
  outbox radio
  timer tick
  state sent = 0
  output count = sent
  on start then
    start tick every period
  end
  on timer tick then
    send Status(device = id, aspect = aspect) to radio
    set sent = sent + 1
  end
end`;

const LISTENER = `
module Listener
  param timeout = 10
  inbox radio
  timer watchdog
  state heard = 0
  state lastAspect = Aspect.Stop
  state stale = 0
  output count = heard
  output aspect = lastAspect
  output isStale = stale
  output left = remaining(watchdog)
  output armed = running(watchdog)
  on Status from radio as s then
    set heard = heard + 1
    set lastAspect = s.aspect
    set stale = 0
    start watchdog for timeout
  end
  on timer watchdog then
    set stale = 1
    emit "status timed out"
  end
end`;

describe('messages', () => {
  it('delivers at exact times whatever the timestep', () => {
    for (const dt of [0.05, 0.3]) {
      const sim = build(`${TYPES}${BEACON}${LISTENER}
system S
  timestep ${dt}
  use Beacon as wayside
  use Listener as onboard
  connect wayside.radio -> onboard.radio with delay = 0.37
end`, 'S');
      sim.advance(13);
      const log = sim.messages;
      expect(log.map((m) => m.sentAt)).toEqual([4, 8, 12]);
      expect(log.map((m) => +m.arriveAt.toFixed(9))).toEqual([4.37, 8.37, 12.37]);
      expect(log.every((m) => m.status === 'delivered' && m.from === 'wayside' && m.to === 'onboard')).toBe(true);
      expect(log[0].type.name).toBe('Status');
      expect(log[0].values).toEqual([7, 2]);
      expect(log[0].type.fields[1].members?.[log[0].values[1]]).toBe('Clear');
      expect(sim.value('onboard.count')).toBe(3);
      expect(sim.value('onboard.aspect')).toBe(2);
      expect(sim.lifelines).toEqual(['wayside', 'onboard']);
    }
  });

  it('restarts a watchdog on every message and fires it when they stop', () => {
    const sim = build(`${TYPES}${BEACON}${LISTENER}
system S
  timestep 0.1
  param lossy = 0
  use Beacon as wayside
  use Listener as onboard
  connect wayside.radio -> onboard.radio with delay = 0.5, loss = lossy
end`, 'S');
    sim.advance(30);
    sim.refresh();
    expect(sim.value('onboard.isStale')).toBe(0);
    expect(sim.value('onboard.armed')).toBe(1);
    // Last message arrived at 28.5, so 10 - (30 - 28.5) remains.
    expect(sim.value('onboard.left')).toBeCloseTo(8.5, 6);
    expect(sim.events).toEqual([]);

    sim.setTunable('lossy', 1);
    sim.advance(45);
    sim.refresh();
    expect(sim.value('onboard.isStale')).toBe(1);
    expect(sim.value('onboard.armed')).toBe(0);
    expect(sim.events.map((e) => [e.message, +e.time.toFixed(6), e.source])).toEqual([['status timed out', 38.5, 'onboard']]);
    // Sent at 32, 36, 40 and 44 while the link was down.
    expect(sim.messages.filter((m) => m.status === 'lost').length).toBe(4);
    expect(sim.timerLog.filter((t) => t.source === 'onboard').length).toBe(1);

    sim.setTunable('lossy', 0);
    sim.advance(50);
    sim.refresh();
    expect(sim.value('onboard.isStale')).toBe(0);
  });

  it('chains request and reply with exact timing', () => {
    const sim = build(`${TYPES}
module Client
  outbox link
  inbox replies
  timer ask
  state rtt = 0
  state asked = 0
  output roundTrip = rtt
  on start then
    start ask for 1
  end
  on timer ask then
    set asked = time
    send Request(device = 3) to link
  end
  on Ack from replies then
    set rtt = time - asked
  end
end
module Server
  inbox requests
  outbox replies
  on Request from requests as r then
    if r.device == 3 then
      send Ack to replies after 0.25
    end
  end
end
system S
  timestep 0.5
  use Client as client
  use Server as server
  connect client.link -> server.requests with delay = 0.1
  connect server.replies -> client.replies with delay = 0.1
end`, 'S');
    sim.advance(3);
    expect(sim.value('client.roundTrip')).toBeCloseTo(0.45, 9);
    expect(sim.messages.map((m) => `${m.type.name} ${m.sentAt.toFixed(2)}->${m.arriveAt.toFixed(2)}`)).toEqual(['Request 1.00->1.10', 'Ack 1.10->1.45']);
  });

  it('applies handlers one after another, so simultaneous messages all count', () => {
    const sim = build(`${TYPES}
module Burst
  outbox out
  on start then
    send Ack to out
    send Ack to out
    send Ack to out after 0
  end
end
module Tally
  inbox in
  state n = 0
  output count = n
  on Ack then
    set n = n + 1
  end
end
system S
  use Burst as burst
  use Tally as a
  use Tally as b
  connect burst.out -> a.in, b.in
end`, 'S');
    sim.run(2);
    expect(sim.value('a.count')).toBe(3);
    expect(sim.value('b.count')).toBe(3);
    expect(sim.messages.length).toBe(6);
  });

  it('routes through the ports of nested systems and adds up the links', () => {
    const sim = build(`${TYPES}${BEACON}${LISTENER}
system Site
  outbox uplink
  use Beacon as unit
  connect unit.radio -> uplink with delay = 0.2
end
system Train
  inbox antenna
  output heard = computer.count
  use Listener as computer
  connect antenna -> computer.radio with delay = 0.05
end
system S
  timestep 0.1
  use Site as site
  use Train as train
  connect site.uplink -> train.antenna with delay = 1
end`, 'S');
    sim.advance(6);
    expect(sim.messages.map((m) => [m.from, m.to, +m.arriveAt.toFixed(6)])).toEqual([['site.unit', 'train.computer', 5.25]]);
    expect(sim.value('train.heard')).toBe(1);
    expect(sim.graphs.get('')!.edges[0]).toMatchObject({ message: true, from: { node: 'site', port: 'uplink' }, to: { node: 'train', port: 'antenna' } });
    expect(sim.graphs.get('site')!.nodes.map((n) => `${n.kind} ${n.id}`)).toEqual(['module unit', 'out uplink']);
  });

  it('passes messages on with "on any" and reports ones nobody handles', () => {
    const sim = build(`${TYPES}${BEACON}
module Repeater
  param hold = 0.3
  inbox in
  outbox out
  on any from in as m then
    send m to out after hold
  end
end
module Deaf
  inbox in
  on Request then
    emit "request"
  end
end
system S
  use Beacon as wayside
  use Repeater as tower
  use Deaf as sink
  use Beacon as lonely
  connect wayside.radio -> tower.in
  connect tower.out -> sink.in
end`, 'S');
    sim.advance(5);
    const byRoute = (from: string) => sim.messages.filter((m) => m.from === from);
    expect(byRoute('wayside')[0]).toMatchObject({ to: 'tower', status: 'delivered', arriveAt: 4 });
    expect(byRoute('tower')[0]).toMatchObject({ to: 'sink', status: 'unhandled', values: [7, 2] });
    expect(byRoute('tower')[0].arriveAt).toBeCloseTo(4.3, 9);
    expect(byRoute('lonely')[0]).toMatchObject({ to: undefined, status: 'no receiver' });
    expect(sim.events.map((e) => e.message)).toEqual(['received Status at "in" but has no handler for it, so it was ignored']);
  });

  it('sends from the main behaviour too, once per trigger', () => {
    const sim = build(`${TYPES}
module Sensor
  outbox alarm
  output level = time
  when level > 1 then
    send Request(device = level * 10) to alarm
  end
end
module Sink
  inbox in
  state got = 0
  output value = got
  on Request as r then
    set got = r.device
  end
end
system S
  timestep 0.25
  use Sensor as sensor
  use Sink as sink
  connect sensor.alarm -> sink.in
end`, 'S');
    sim.advance(3);
    expect(sim.messages.length).toBe(1);
    expect(sim.messages[0].sentAt).toBe(1.25);
    expect(sim.value('sink.value')).toBe(12.5);
  });

  it('is repeatable for a seed, including loss and jitter', () => {
    const run = (seed: number) => {
      const sim = build(`${TYPES}${BEACON}${LISTENER}
system S
  seed ${seed}
  timestep 0.1
  use Beacon as wayside with period = 1
  use Listener as onboard
  connect wayside.radio -> onboard.radio with delay = 0.2, jitter = 0.5, loss = 0.3
end`, 'S');
      sim.advance(200);
      return sim.messages.map((m) => `${m.status}@${m.arriveAt.toFixed(4)}`).join(',');
    };
    const a = run(4);
    expect(a).toBe(run(4));
    expect(a).not.toBe(run(5));
    const lost = a.split(',').filter((x) => x.startsWith('lost')).length;
    expect(lost).toBeGreaterThan(35);
    expect(lost).toBeLessThan(85);
  });

  it('stops with an explanation when modules answer each other with no delay', () => {
    const sim = build(`${TYPES}
module Echo
  inbox in
  outbox out
  on start then
    send Ack to out
  end
  on Ack then
    send Ack to out
  end
end
system S
  use Echo as a
  use Echo as b
  connect a.out -> b.in
  connect b.out -> a.in
end`, 'S');
    sim.run(3);
    expect(sim.failure).toContain('answer each other with no delay');
  });

  it('keeps timers and messages in flight across a rebuild', () => {
    const src = (timeout: number, extra = '') => `${TYPES}${BEACON}${LISTENER}
system S
  timestep 0.1
  use Beacon as wayside
  use Listener as onboard with timeout = ${timeout}
  ${extra}
  connect wayside.radio -> onboard.radio with delay = 3
end`;
    const first = build(src(10), 'S');
    first.advance(9);
    // One message delivered at 7; the one sent at 8 is still on its way.
    expect(first.messages.map((m) => m.status)).toEqual(['delivered', 'in flight']);
    const second = build(src(10, 'use Beacon as extra with period = 5'), 'S');
    second.restore(first.capture());
    expect(second.time).toBeCloseTo(9, 9);
    expect(second.messages.length).toBe(2);
    expect(second.eventCount).toBe(first.eventCount);
    second.advance(12.05);
    expect(second.messages.slice(0, 2).map((m) => m.status)).toEqual(['delivered', 'delivered']);
    expect(second.value('onboard.count')).toBe(2);
    // The existing beacon kept its rhythm (sent again at 12); the new one started when it was added (9 + 5 = 14).
    expect(second.messages.filter((m) => m.from === 'wayside').map((m) => m.sentAt)).toEqual([4, 8, 12]);
    second.advance(14.05);
    expect(second.messages.filter((m) => m.from === 'extra').map((m) => +m.sentAt.toFixed(6))).toEqual([14]);
    expect(second.value('wayside.count')).toBe(3);
  });

  it('explains mistakes', () => {
    const check = (body: string, system = '') => messagesOf(`${TYPES}
module M
  inbox in
  outbox out
  timer tick
  state x = 0
  output y = x
${body}
end
system S
  use M as m
  ${system}
end`, 'S').join('\n');
    expect(check('on Statu from in then\n set x = 1\nend')).toContain('Did you mean "Status"');
    expect(check('on Status from in as s then\n set x = s.aspekt\nend')).toContain('Did you mean "aspect"');
    expect(check('on Status then\n next x = 1\nend')).toContain('Use "set x = ..."');
    expect(check('on Status then\n y = 1\nend')).toContain('cannot be assigned in an "on" handler');
    expect(check('on Status then\n set x = 1\nend\nset x = 2')).toContain('belongs inside an "on" handler');
    expect(check('on Status then\n send Status(device = 1, colour = 2) to out\nend')).toContain('no field named "colour"');
    expect(check('on Status then\n send Status(device = 1) to in\nend')).toContain('"in" is not an outbox');
    expect(check('on Status then\n start tik for 3\nend')).toContain('Did you mean "tick"');
    expect(check('on Status then\n set x = Aspect.Green\nend')).toContain('no value named "Green"');
    expect(check('on Status then\n set x = smooth(x, 2)\nend')).toContain('cannot be used inside an "on" handler');
    expect(check('on Status then\n set x = 1\nend\nlet z = tick + 1')).toContain('"tick" is a timer, not a value');
    expect(check('on Status then\n set x = 1\nend', 'connect m.in -> m.out')).toContain('runs backwards');
    expect(check('on Status then\n set x = 1\nend', 'connect m.y -> m.in')).toContain('receives messages');
    expect(check('on Status then\n set x = 1\nend', 'connect m.out -> m.in with speed = 3')).toContain('no setting named "speed"');
    const unhandled = loadProgram([{ id: 'a', text: 'module Quiet\n  inbox in\nend' }]).diagnostics.get('a')!;
    expect(unhandled.map((d) => `${d.severity}: ${d.message}`).join('\n')).toContain('warning: Nothing handles messages arriving at inbox "in"');
    expect(messagesOf('message Bad(a: Colour)\nsystem S\nend', 'S').join('\n')).toContain('no enum named "Colour"');
  });
});
