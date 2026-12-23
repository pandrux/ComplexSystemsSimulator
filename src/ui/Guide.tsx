// In-app reference for the language.

import { FUNCTION_REFERENCE } from '../engine';

const MODULE_EXAMPLE = `module Tank
  about "Open tank draining through a valve."

  input  inflow = 0 [m3/s]            # value used when nothing is connected
  input  valve  = 1
  param  area   = 2 from 0.5 to 10 [m2] "surface area"
  state  level  = 1 [m]               # remembered between steps
  output outflow = 0.5 * valve * sqrt(max(level, 0))

  rate level = (inflow - outflow) / area

  when level > 5 then
    emit "tank is overflowing", level
  end
end`;

const SYSTEM_EXAMPLE = `system LevelControl
  timestep 0.02        # simulated time per step
  method rk4           # or euler
  speed 5              # simulated time units per real second

  param target = 2 from 0 to 4

  use PID  as controller with kp = 2, ki = 0.5
  use Tank as tank       with area = 3

  connect target            -> controller.setpoint
  connect tank.level        -> controller.measured
  connect controller.out    -> tank.inflow

  chart "Level": tank.level as "Level", target as "Target"
end`;

const MESSAGE_EXAMPLE = `enum Aspect: Stop, Approach, Clear
message WaysideStatus(device, aspect: Aspect)

module WaysideUnit
  param interval = 5
  input aspect = Aspect.Stop
  outbox radio
  timer beacon

  on start then
    start beacon for interval
  end

  on timer beacon then
    send WaysideStatus(device = 1, aspect = aspect) to radio
    start beacon for interval
  end
end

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

system Link
  use WaysideUnit as wayside
  use Onboard as onboard
  connect wayside.radio -> onboard.radio with delay = 0.3, jitter = 0.2, loss = 0.05
end`;

export function Guide() {
  return (
    <div className="guide">
      <p>
        You describe a model in two kinds of definition. A <strong>module</strong> models one function of a system: what comes in, what it
        remembers, and what it puts out. A <strong>system</strong> pulls modules together and wires their outputs to inputs. Built-in and
        custom modules work the same way, and a system can be used inside another system.
      </p>

      <h3>Modules</h3>
      <pre>{MODULE_EXAMPLE}</pre>
      <dl>
        <dt><code>input name = default</code></dt>
        <dd>A signal coming in. The default applies while nothing is connected.</dd>
        <dt><code>param name = value from low to high</code></dt>
        <dd>A setting. Each use of the module can give it a different value, and you can change it while the system runs. The range sets the slider.</dd>
        <dt><code>state name = initial</code></dt>
        <dd>A value the module remembers. Only <code>rate</code> and <code>next</code> change it.</dd>
        <dt><code>output name = expression</code></dt>
        <dd>A signal going out, recomputed every step. You can also declare <code>output name</code> and assign it later.</dd>
        <dt><code>rate x = expression</code></dt>
        <dd>How fast state <code>x</code> changes per unit of time. <code>x' = expression</code> means the same.</dd>
        <dt><code>next x = expression</code></dt>
        <dd>The value state <code>x</code> takes at the next step: for counters, switches and anything that jumps.</dd>
        <dt><code>let name = expression</code></dt>
        <dd>A temporary value for the current step.</dd>
        <dt><code>if … then … else if … then … else … end</code></dt>
        <dd>Runs one branch every step. Inline form: <code>y = if a &gt; b then a else b</code>.</dd>
        <dt><code>when condition then … end</code></dt>
        <dd>Runs once at the moment the condition becomes true.</dd>
        <dt><code>emit "message", value</code></dt>
        <dd>Adds a line to the event log. The value is optional.</dd>
      </dl>
      <p>
        Expressions use <code>+ - * / % ^</code>, comparisons <code>&lt; &lt;= &gt; &gt;= == !=</code>, and <code>and</code>, <code>or</code>, <code>not</code>.
        True is 1 and false is 0. <code>time</code> is the simulated time, <code>dt</code> the timestep, and <code>pi</code> and <code>inf</code> are constants.
        Comments start with <code>#</code>. Units in square brackets and descriptions in quotes are labels only.
      </p>

      <h3>Systems</h3>
      <pre>{SYSTEM_EXAMPLE}</pre>
      <dl>
        <dt><code>use Module as name with a = 1, b = 2</code></dt>
        <dd>Adds an instance. <code>with</code> sets its params, the defaults of its inputs, or the starting values of its states.</dd>
        <dt><code>connect source -&gt; instance.input</code></dt>
        <dd>
          Feeds an input. The source is an output or state such as <code>tank.level</code>, or any expression: <code>connect 0.5 * (a.out + b.out) -&gt; c.in</code>.
          Each input takes one source; list several targets after the arrow to fan out.
        </dd>
        <dt><code>chart "Title": a.x as "Label", b.y</code></dt>
        <dd>Plots signals over time. Use one chart per scale. <code>watch a.x, b.y</code> is a quick form without a title.</dd>
        <dt><code>phase "Title": a.x vs a.y</code></dt>
        <dd>Plots one signal against another.</dd>
        <dt><code>param</code>, <code>input</code>, <code>output name = expression</code></dt>
        <dd>Give the system its own settings and ports, so it can be used inside another system like a module.</dd>
        <dt>Settings</dt>
        <dd>
          <code>timestep 0.01</code>, <code>method euler</code> or <code>rk4</code>, <code>speed 2</code>, <code>seed 42</code> for repeatable randomness,
          <code>window 60</code> for the time span the charts show, <code>stop at 100</code>.
        </dd>
      </dl>

      <h3>Messages and timers</h3>
      <p>
        Signals are values that are always there. A message is something that happens at a moment: one device sends it, and another receives
        it some time later, or never. Use messages for exchanges between devices, and timers for what must happen within a time.
      </p>
      <pre>{MESSAGE_EXAMPLE}</pre>
      <dl>
        <dt><code>message Name(field, field: Enum)</code></dt>
        <dd>Declares a kind of message. Fields are numbers; naming an enum makes the chart and log show its value names.</dd>
        <dt><code>enum Name: First, Second, Third</code></dt>
        <dd>Named values, counted from 0. Use them anywhere as <code>Name.First</code>.</dd>
        <dt><code>inbox name</code>, <code>outbox name</code></dt>
        <dd>Ports that messages arrive at and leave from. A system can have them too, to pass messages in and out.</dd>
        <dt><code>send Name(field = value) to outbox after 0.5</code></dt>
        <dd>Sends a message. <code>after</code> is optional. Fields you leave out are 0. Works in handlers and in the main behaviour.</dd>
        <dt><code>on Name from inbox as m then … end</code></dt>
        <dd>
          Runs when that message arrives; read its fields as <code>m.field</code>. Leave out <code>from</code> when the module has one inbox, and{' '}
          <code>as</code> to use the name <code>msg</code>. <code>on any from inbox as m</code> handles every message, and <code>send m to outbox</code> passes it on.
        </dd>
        <dt><code>timer name</code>, <code>start name for 10</code>, <code>start name every 10</code>, <code>cancel name</code></dt>
        <dd>
          A timer runs once (<code>for</code>) or repeats (<code>every</code>). Starting a running timer restarts it. <code>remaining(name)</code> and{' '}
          <code>running(name)</code> read it as a signal.
        </dd>
        <dt><code>on timer name then … end</code>, <code>on start then … end</code></dt>
        <dd>Run when the timer runs out, and once when the run begins.</dd>
        <dt><code>set state = expression</code></dt>
        <dd>Changes a state at once, inside an <code>on</code> handler. Handlers run one after another, so each sees what the previous one set.</dd>
        <dt><code>connect a.outbox -&gt; b.inbox with delay = 0.3, jitter = 0.2, loss = 0.05</code></dt>
        <dd>
          Connects message ports. <code>delay</code> is the time in transit, <code>jitter</code> adds up to that much extra at random, and{' '}
          <code>loss</code> is the share of messages lost. An outbox may feed several inboxes, and an inbox may have several sources.
        </dd>
      </dl>
      <p>
        Messages and timers happen at their exact times, whatever the timestep. The Messages tab draws them as a sequence chart, and
        <strong> Step to next message</strong> walks through an exchange one message at a time.
      </p>

      <h3>How a step runs</h3>
      <p>
        Every step, each output is computed from the current states and inputs, in an order that makes every signal up to date before it is used.
        Then all states change together. Feedback through a state needs nothing special. If outputs feed each other in a ring with no state in
        between, the simulator warns you and breaks the ring with a one-step-old value; put <code>previous(...)</code> on a signal to choose where.
      </p>

      <h3>Functions with memory</h3>
      <FunctionTable memory />
      <h3>Other functions</h3>
      <FunctionTable memory={false} />
    </div>
  );
}

function FunctionTable({ memory }: { memory: boolean }) {
  return (
    <table className="values wide">
      <tbody>
        {FUNCTION_REFERENCE.filter((f) => f.memory === memory).map((f) => (
          <tr key={f.name}>
            <th scope="row"><code>{f.signature}</code></th>
            <td>{f.doc}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
