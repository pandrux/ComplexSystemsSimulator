# Complex Systems Simulator

A real-time simulator for complex systems that runs in the browser. You describe
a model in a small pseudo-language (SimLang), and the app runs it live with
charts, a wiring diagram, adjustable parameters and an event log.

There are two kinds of definition:

- A **module** models one function of a system: its inputs, parameters, state,
  outputs and behaviour. The app ships with 43 built-in modules (sources, math,
  dynamics, control, stocks and flows, logic, populations, physics), all written
  in SimLang, and you can write your own.
- A **system** pulls modules into one definition and wires them together. A
  system can declare its own inputs, outputs and params, so it can be used
  inside another system like a module.

Modules talk to each other in two ways. **Signals** are values that are always
there (a level, a speed). **Messages** happen at a moment: a device sends one,
it crosses a link with delay and loss, and another device handles it, with
**timers** for anything that must happen within a time. Both can be mixed in
one model.

```
module Tank
  input  inflow = 0 [m3/s]
  input  valve  = 1
  param  area   = 2 from 0.5 to 10 [m2]
  state  level  = 1 [m]
  output outflow = 0.5 * valve * sqrt(max(level, 0))
  rate level = (inflow - outflow) / area
end

system LevelControl
  timestep 0.02
  method rk4
  param target = 2 from 0 to 4

  use PID  as controller with kp = 2, ki = 0.5
  use Tank as tank       with area = 3

  connect target         -> controller.setpoint
  connect tank.level     -> controller.measured
  connect controller.out -> tank.inflow

  chart "Level": tank.level as "Level", target as "Target"
end
```

Messages and timers look like this:

```
enum Aspect: Stop, Approach, Clear
message WaysideStatus(device, aspect: Aspect)

module Onboard
  inbox radio
  timer watchdog
  state known = Aspect.Stop
  output aspect = known

  on WaysideStatus from radio as status then
    set known = status.aspect
    start watchdog for 12
  end

  on timer watchdog then
    set known = Aspect.Stop
    emit "no status in time"
  end
end
```

and are connected with `connect wayside.radio -> onboard.radio with delay = 0.3, loss = 0.05`.

The full language is described in [docs/LANGUAGE.md](docs/LANGUAGE.md) and in
the app under **Language guide**.

## Run it

```
npm install
npm run dev        # open the printed address
npm test           # engine, library and workspace tests
npm run build      # type-check and build a static site into dist/
```

Requires Node 20 or newer. The built site is static files only; there is no
server component.

## Using the app

- **Library** (left). Systems you can run and modules you can use. Selecting a
  system runs it. The **+** next to a module adds a `use` line for it to the
  running system. **New system** and **New module** start from a small template.
- **Definition** (middle). The text of the selected module or system. The model
  rebuilds as you type; a running system keeps its state and clock across
  edits. Problems are listed under the editor with line numbers. Built-in
  definitions can be edited and restored; everything you write or change is
  kept in the browser, and **Export or import** moves it between browsers.
- **Simulation** (right). Run, pause, step and reset; speed and chart time
  span. Tabs:
  - **Charts**: the charts the system declares, its top-level controls, and any
    signals you picked.
  - **Messages**: a live sequence chart of the messages between devices, with
    lost messages, timers running out and events marked, plus a message log.
    **Step to next message** walks through an exchange one message at a time.
  - **Diagram**: the wiring with live values. Select a block to change its
    params; double-click a subsystem to look inside.
  - **Signals**: every signal with its current value; tick one to plot it.
  - **Parameters**: every adjustable value in the model.
  - **Events**: what modules reported with `emit`.

## Example systems

| System | Shows |
| --- | --- |
| TankLevelControl | PID control of two cascaded tanks with a disturbance |
| PredatorPrey | Lotka-Volterra cycles, with a phase plot |
| RegionalEpidemic | Three `City` subsystems (SIR plus a restriction policy) coupled by travel |
| Thermostat | On/off control with a dead band, and events |
| SupplyChain | Delays and stock policies producing the bullwhip effect |
| FireflySync | Kuramoto oscillators falling into step as coupling rises |
| LorenzAttractor | Chaos: two copies that start a millionth apart |
| TrainControlWalkthrough | Messages and timers: a wayside unit, an onboard computer and a back office exchanging status, reports and acknowledgements over lossy links, driving a simulated train. Illustrative, not taken from any specification |

## How the engine works

`src/engine` has no UI dependencies and can be used on its own:

```ts
import { simulate } from './src/engine';

const { sim, diagnostics } = simulate(sourceText, 'LevelControl');
sim.run(1000);                       // 1000 timesteps
sim.value('tank.level');             // read a signal
sim.setTunable('target', 3);         // change a param while running
```

1. **Parse** (`lexer.ts`, `parser.ts`). Text to syntax tree, with error recovery
   so several problems are reported at once.
2. **Analyse** (`analyze.ts`). Checks names and usage, and works out which
   outputs react to which inputs within a step.
3. **Build** (`build.ts`). Flattens nested systems into module instances,
   resolves connections, compiles every instance to closures over one
   `Float64Array`, and orders the work.
4. **Run** (`simulation.ts`). Each step first delivers the messages and fires
   the timers that are due (kept in a queue ordered by exact time), then
   computes all outputs, then updates all states together, with Euler or
   fourth-order Runge-Kutta integration.

Scheduling is by output group rather than by module, so feedback through a
state (a tank level driving a controller that drives the same tank's valve)
needs no special handling and no artificial one-step delay. A ring of outputs
with no state in it cannot be ordered; the builder warns, names the ring, and
breaks it with a one-step-old value.

Runs are deterministic: random numbers come from a seeded generator and are
held constant within a step.

## Project layout

```
src/engine/    parser, analyser, builder and runtime (no UI dependencies)
src/library/   built-in modules and example systems, written in SimLang
src/ui/        React app: library, editor, charts, diagram, controls
tests/         engine, library and workspace tests
docs/          language reference
```

## Limits in this version

- All values are numbers, including message fields; there are no vectors or
  arrays of instances.
- Message timing is not yet checked against requirements: you can see when a
  timer runs out, but there is no pass/fail report such as "B within 5 of A".
- Fixed timestep; no adaptive step size or zero-crossing detection.
- The diagram is a view of the text. Wiring is edited in the definition, not by
  dragging.
