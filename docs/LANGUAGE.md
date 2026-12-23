# SimLang reference

SimLang is the pseudo-language used to describe modules and systems. A source
text holds any number of definitions. Statements end at the end of the line; a
line that ends in an operator, a comma, or inside parentheses continues on the
next one. Comments start with `#` or `//`.

## Modules

A module models one function of a system.

```
module Tank
  about "Open tank draining through a valve."
  category "Stocks and flows"

  input  inflow = 0 [m3/s] "water coming in"
  input  valve  = 1
  param  area   = 2 from 0.5 to 10 [m2] "surface area"
  state  level  = 1 [m]
  output outflow = 0.5 * valve * sqrt(max(level, 0))

  rate level = (inflow - outflow) / area

  when level > 5 then
    emit "tank is overflowing", level
  end
end
```

### Declarations

| Form | Meaning |
| --- | --- |
| `input name = default` | A signal coming in. The default applies while nothing is connected. |
| `param name = value` | A setting. Each instance can override it, and it can be changed while running. |
| `state name = initial` | A value remembered between steps. Only `rate` and `next` change it. |
| `output name` | A signal going out. Assign it in the behaviour. |
| `output name = expression` | Declares and defines an output in one line. |

Any declaration can end with a range `from low to high` (sets the slider for
params and inputs), a unit in square brackets, and a description in quotes, in
that order. Units and descriptions are labels; they are not checked.

Defaults and initial values may use numbers, functions without memory, and
params declared above them: `state level = initialLevel`.

### Behaviour

| Statement | Meaning |
| --- | --- |
| `name = expression` | Sets an output or a `let` value for this step. |
| `let name = expression` | A temporary value for this step. |
| `rate x = expression` | State `x` changes continuously at this rate per unit of time. `x' = expression` is the same. |
| `next x = expression` | State `x` takes this value at the next step. Wins over `rate` in the same step. |
| `if c then ... else if c then ... else ... end` | Runs one branch each step. |
| `when c then ... end` | Runs once at the moment `c` becomes true. |
| `emit "message"` or `emit "message", value` | Adds a line to the event log. |

Rules that keep models well defined:

- Outputs and `let` values are recomputed every step and do not remember
  anything; reading one before it is assigned in the step is an error. Use a
  state for memory.
- States are read as they were at the start of the step. All states change
  together at the end of the step.
- An output that is only assigned in some branches keeps its last value in the
  others.

### Expressions

- Arithmetic: `+ - * / % ^` (`%` is the remainder, always non-negative for a
  positive divisor).
- Comparison: `< <= > >= == !=`, giving 1 for true and 0 for false.
- Logic: `and`, `or`, `not`. Any non-zero number counts as true.
- Inline choice: `if a > b then a else b`. Put it in parentheses inside a
  larger expression.
- Values: `time` (or `t`), `dt` (the timestep), `pi`, `inf`, `true`, `false`.

### Functions with memory

Each place one of these is written keeps its own private memory.

| Function | Result |
| --- | --- |
| `integral(x, initial = 0)` | Running integral of `x` over time. |
| `smooth(x, tau, initial = x)` | First-order lag of `x` with time constant `tau`. |
| `previous(x, initial = x)` | Value of `x` one step ago. Breaks instant feedback loops. |
| `derivative(x)` | Rate of change of `x`. |
| `delay(x, duration, initial = x)` | Value `x` had `duration` time units ago. |
| `random()`, `random(low, high)` | Uniform random number, drawn once per step. |
| `normal()`, `normal(mean, sd)` | Normally distributed random number, drawn once per step. |

`integral` and `smooth` are integrated with the system's chosen method, like
`rate`.

### Other functions

`sin cos tan asin acos atan atan2 sinh cosh tanh exp ln log log10 log2 sqrt abs
sign floor ceil round pow hypot min max clamp(x, low, high) mod(a, b)
lerp(a, b, k) between(x, low, high) deadband(x, width) smoothstep(low, high, x)
lookup(x, x0, y0, x1, y1, ...)`

`lookup` is a piecewise-linear table through the given points; it holds the end
values outside the table.

## Systems

A system pulls modules together and wires them.

```
system LevelControl
  about "PID level control of one tank."
  timestep 0.02
  method rk4
  speed 5
  seed 7
  window 120
  stop at 600

  param target = 2 from 0 to 4 [m]

  use PID  as controller with kp = 2, ki = 0.5
  use Tank as tank       with area = 3, level = 0.5

  connect target         -> controller.setpoint
  connect tank.level     -> controller.measured
  connect controller.out -> tank.inflow

  chart "Level": tank.level as "Level", target as "Target"
  phase "Level against inflow": tank.inflow vs tank.level
end
```

### Settings

| Setting | Meaning | Default |
| --- | --- | --- |
| `timestep 0.02` | Simulated time per step. | 0.01 |
| `method euler` or `method rk4` | Integration method for `rate`, `integral` and `smooth`. | euler |
| `speed 5` | Simulated time units per real second. | 1 |
| `seed 7` | Seed for `random` and `normal`. The same seed gives the same run. | 1 |
| `window 120` | Span of simulated time the charts show. | the stop time if set, else 30 x speed |
| `stop at 600` | Simulated time at which the run ends. | never |

Settings apply to the system being run; those of a system used inside another
are ignored.

### Instances

`use Module as name with a = 1, b = 2`

`with` sets params, the defaults of inputs, or the initial values of states of
that instance. The values may use numbers and the system's own params. Leaving
out `as name` names the instance after the module (`use Tank` gives `tank`).

### Connections

`connect source -> instance.input`

The source is an output or state of an instance (`tank.level`), an input of the
system itself, or any expression over those and the system's params:

```
connect 0.5 * (a.out + b.out)          -> mixer.in
connect delay(shop.orders, leadTime)   -> factory.demand
connect controller.out                 -> pump.speed, logger.in
```

Each input takes one source. Several targets after the arrow fan the same
signal out.

### Charts

| Form | Meaning |
| --- | --- |
| `chart "Title": a.x as "Label", b.y` | Signals over time, up to 8 per chart. |
| `watch a.x, b.y` | Adds signals to a chart titled "Watch". |
| `phase "Title": a.x vs a.y` | One signal against another. |

A chart has one value axis, so put signals of very different size in separate
charts. Charts can reach inside subsystems: `chart "Inside": plant.upper.level`.

### Systems inside systems

Give a system `param`, `input` and `output` declarations and it can be used
like a module:

```
system City
  param people = 100000
  input arriving = 0
  output infected = town.infected

  use SIR as town with population = people
  connect arriving -> town.imported
end

system Region
  use City as north with people = 400000
  use City as south
  connect 0.001 * south.infected -> north.arriving
  connect 0.001 * north.infected -> south.arriving
end
```

Connections only reach a subsystem through its declared inputs and outputs.

## How a step runs

1. Every output is computed from the current states and inputs. The simulator
   orders this so each signal is up to date before anything uses it.
2. Rates, `next` values, `when` triggers and events are collected with all
   signals final.
3. All states change together, and time moves on by one timestep.

Feedback through a state needs nothing special. If outputs depend on each
other in a ring with no state in between, there is no valid order: the
simulator warns, names the ring, and breaks it at one point with a
one-step-old value. To choose the break yourself, wrap one signal in
`previous(...)` or `smooth(...)`.

With `method rk4`, the model is evaluated four times per step. Events, `next`
and random draws happen once, at the start of the step.
