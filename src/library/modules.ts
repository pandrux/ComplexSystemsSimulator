// Built-in modules, written in SimLang itself. They are read-only in the app
// but can be opened, read and duplicated as a starting point for custom modules.

export const BUILTIN_MODULES: string[] = [
  // ------------------------------------------------------------------ Sources
  `module Constant
  about "A fixed value."
  category "Sources"
  param value = 1 from -10 to 10
  output out = value
end`,

  `module Step
  about "Jumps from one value to another at a set time."
  category "Sources"
  param startTime = 1 from 0 to 60
  param before = 0
  param after = 1
  output out = if time >= startTime then after else before
end`,

  `module Ramp
  about "Changes at a constant slope once the start time is reached."
  category "Sources"
  param startTime = 0
  param slope = 1
  param initial = 0
  output out = initial + slope * max(time - startTime, 0)
end`,

  `module Sine
  about "Sine wave."
  category "Sources"
  param amplitude = 1 from 0 to 10
  param frequency = 0.5 from 0 to 5 [Hz]
  param phase = 0 [rad]
  param offset = 0
  output out = offset + amplitude * sin(2 * pi * frequency * time + phase)
end`,

  `module Pulse
  about "Square wave that alternates between a low and a high value."
  category "Sources"
  param period = 2 from 0.1 to 20
  param duty = 0.5 from 0 to 1 "fraction of each period spent high"
  param low = 0
  param high = 1
  param startTime = 0
  output out = if time >= startTime and mod(time - startTime, period) < duty * period then high else low
end`,

  `module Noise
  about "A new normally distributed random value every step."
  category "Sources"
  param mean = 0
  param sd = 1 from 0 to 5 "standard deviation"
  output out = normal(mean, sd)
end`,

  `module RandomWalk
  about "A value that wanders randomly (Brownian motion with drift)."
  category "Sources"
  param drift = 0 "average change per time unit"
  param volatility = 1 from 0 to 5
  param start = 0
  state x = start
  output out = x
  next x = x + drift * dt + volatility * sqrt(dt) * normal()
end`,

  // --------------------------------------------------------------------- Math
  `module Gain
  about "Multiplies its input by a constant."
  category "Math"
  input in = 0
  param k = 1 from -10 to 10
  output out = k * in
end`,

  `module Sum
  about "Adds up to three inputs."
  category "Math"
  input a = 0
  input b = 0
  input c = 0
  output out = a + b + c
end`,

  `module Difference
  about "Subtracts b from a."
  category "Math"
  input a = 0
  input b = 0
  output out = a - b
end`,

  `module Product
  about "Multiplies two inputs."
  category "Math"
  input a = 1
  input b = 1
  output out = a * b
end`,

  `module Limiter
  about "Keeps a signal between a low and a high limit."
  category "Math"
  input in = 0
  param low = 0
  param high = 1
  output out = clamp(in, low, high)
  output limited = in < low or in > high
end`,

  // ----------------------------------------------------------------- Dynamics
  `module Integrator
  about "Accumulates its input over time."
  category "Dynamics"
  input in = 0
  param gain = 1
  param initial = 0
  state x = initial
  output out = x
  rate x = gain * in
end`,

  `module Lag
  about "First-order lag: the output drifts toward the input with time constant tau."
  category "Dynamics"
  input in = 0
  param tau = 1 from 0.05 to 20 "time constant"
  param gain = 1
  param initial = 0
  state y = initial
  output out = y
  rate y = (gain * in - y) / tau
end`,

  `module SecondOrder
  about "Second-order response with a natural frequency and damping ratio. Below 1, damping gives overshoot and ringing."
  category "Dynamics"
  input in = 0
  param frequency = 0.5 from 0.05 to 5 [Hz] "natural frequency"
  param damping = 0.3 from 0 to 2 "damping ratio"
  param gain = 1
  state y = 0
  state v = 0
  output out = y
  let w = 2 * pi * frequency
  rate y = v
  rate v = w * w * (gain * in - y) - 2 * damping * w * v
end`,

  `module Delay
  about "Transport delay: the output is what the input was a while ago, like goods on a conveyor."
  category "Dynamics"
  input in = 0
  param duration = 1 from 0 to 20
  param initial = 0 "output until the first input arrives"
  output out = delay(in, duration, initial)
end`,

  `module RateLimiter
  about "Follows the input, but no faster than a maximum rate of change."
  category "Dynamics"
  input in = 0
  param maxRate = 1 from 0 to 10 "largest change per time unit"
  param initial = 0
  state y = initial
  output out = y
  next y = y + clamp(in - y, -maxRate * dt, maxRate * dt)
end`,

  // ------------------------------------------------------------------ Control
  `module PID
  about "PID controller with output limits and anti-windup. The derivative acts on the measurement, filtered, so setpoint steps do not kick the output."
  category "Control"
  input setpoint = 0
  input measured = 0
  param kp = 1 from 0 to 20 "proportional gain"
  param ki = 0 from 0 to 10 "integral gain"
  param kd = 0 from 0 to 10 "derivative gain"
  param low = -inf "lowest output"
  param high = inf "highest output"
  param filter = 0.1 "derivative filter time constant"
  state accumulated = 0

  output error = setpoint - measured
  let slow = smooth(measured, filter)
  let raw = kp * error + ki * accumulated - kd * (measured - slow) / filter
  output out = clamp(raw, low, high)
  output saturated = raw != out

  # Anti-windup: only keep integrating when that would not push further into a limit.
  if not saturated or (raw > high and error < 0) or (raw < low and error > 0) then
    rate accumulated = error
  end
end`,

  `module OnOff
  about "On/off controller with a dead band, like a thermostat. Switches on below the band and off above it."
  category "Control"
  input setpoint = 20
  input measured = 0
  param band = 1 from 0 to 10 "width of the dead band around the setpoint"
  param cooling = 0 from 0 to 1 "1 to switch on when above the setpoint instead"
  state on = 0
  output out = on
  let gap = if cooling then measured - setpoint else setpoint - measured
  if gap > band / 2 and not on then
    next on = 1
    emit "switched on", measured
  else if gap < -band / 2 and on then
    next on = 0
    emit "switched off", measured
  end
end`,

  // ---------------------------------------------------------- Stocks and flows
  `module Stock
  about "Accumulates inflow minus outflow and never drops below zero."
  category "Stocks and flows"
  input inflow = 0
  input outflow = 0 "requested outflow"
  param initial = 0
  state level = initial
  output out = level
  # The stock cannot hand out more than it holds.
  output drained = min(outflow, inflow + max(level, 0) / dt)
  rate level = inflow - drained
end`,

  `module Tank
  about "Open tank that drains through a valve under gravity: outflow grows with the square root of the level."
  category "Stocks and flows"
  input inflow = 0 [m3/s]
  input valve = 1 "valve opening, 0 to 1"
  param area = 2 from 0.5 to 10 [m2] "surface area"
  param outlet = 0.5 from 0 to 2 "outflow at 1 m of level, valve fully open"
  param height = 5 from 1 to 20 [m] "overflow height"
  param initial = 1 [m]
  state level = initial [m]
  output outflow = outlet * clamp(valve, 0, 1) * sqrt(max(level, 0)) [m3/s]
  output spill = if level >= height then max(inflow - outflow, 0) else 0 [m3/s]
  rate level = (inflow - outflow - spill) / area
  when level >= height then
    emit "tank is overflowing", level
  end
end`,

  `module Queue
  about "Work waiting to be served: arrivals pile up and are worked off at a limited capacity."
  category "Stocks and flows"
  input arrivals = 0 "items arriving per time unit"
  input capacity = 1 "items that can be served per time unit"
  param initial = 0
  state backlog = initial
  output served = min(max(capacity, 0), arrivals + backlog / dt)
  output waiting = backlog
  output waitTime = backlog / max(capacity, 0.000001)
  rate backlog = arrivals - served
end`,

  `module InventoryStage
  about "One stage of a supply chain. Ships what it can from stock, and orders enough to cover forecast demand and close its stock gap."
  category "Stocks and flows"
  input demand = 4 "orders received per week"
  input deliveries = 4 "goods arriving per week"
  param target = 12 from 0 to 40 "desired stock"
  param adjustTime = 3 from 0.5 to 12 "weeks taken to correct a stock gap"
  param forecastTime = 2 from 0.5 to 12 "weeks of smoothing in the demand forecast"
  param shipTime = 1 "weeks to process an order"
  param initial = 12
  state stock = initial
  state backlog = 0
  let forecast = smooth(demand, forecastTime)
  output shipped = min(demand + backlog / shipTime, max(stock, 0) / shipTime)
  output orders = max(0, forecast + (target - stock + backlog) / adjustTime)
  rate stock = deliveries - shipped
  rate backlog = demand - shipped
end`,

  // --------------------------------------------------------- Logic and events
  `module Threshold
  about "1 while the input is above a level, otherwise 0. Hysteresis stops chatter near the level."
  category "Logic and events"
  input in = 0
  param level = 0.5
  param hysteresis = 0 from 0 to 5
  state high = 0
  output out = if high then in > level - hysteresis / 2 else in > level + hysteresis / 2
  next high = out
end`,

  `module Counter
  about "Counts how many times the input rises above a threshold."
  category "Logic and events"
  input in = 0
  input reset = 0 "set above 0.5 to clear the count"
  param threshold = 0.5
  state count = 0
  output out = count
  when in > threshold then
    next count = count + 1
  end
  if reset > 0.5 then
    next count = 0
  end
end`,

  `module SampleHold
  about "Takes a reading of the input at a fixed interval and holds it in between."
  category "Logic and events"
  input in = 0
  param period = 1 from 0.1 to 10
  state held = 0
  state due = 0
  output out = if time >= due then in else held
  if time >= due then
    next held = in
    next due = due + period
  end
end`,

  `module Alarm
  about "Raises an event when the input goes above a limit, and another when it comes back."
  category "Logic and events"
  input in = 0
  param limit = 1
  output active = in > limit
  let was = previous(active, 0)
  when active then
    emit "above limit", in
  end
  when was and not active then
    emit "back within limit", in
  end
end`,

  // -------------------------------------------------------------- Populations
  `module LogisticGrowth
  about "Population that grows quickly when small and levels off at its carrying capacity."
  category "Populations"
  input harvest = 0 "removed per time unit"
  param growthRate = 0.5 from 0 to 3
  param capacity = 100 from 10 to 500
  param initial = 5
  state population = initial
  output out = population
  rate population = growthRate * population * (1 - population / capacity) - harvest
end`,

  `module Prey
  about "Prey population: breeds on its own, and is eaten in proportion to its encounters with predators."
  category "Populations"
  input predators = 0
  param birthRate = 1.1 from 0 to 3
  param predationRate = 0.4 from 0 to 2 "share of encounters that end in a kill"
  param capacity = inf "carrying capacity without predators"
  param initial = 10
  state population = initial
  output out = population
  output eaten = predationRate * population * predators
  rate population = birthRate * population * (1 - population / capacity) - eaten
end`,

  `module Predator
  about "Predator population: grows by eating prey, and starves without it."
  category "Populations"
  input prey = 0
  param efficiency = 0.1 from 0 to 1 "predators born per encounter with prey"
  param deathRate = 0.4 from 0 to 2
  param initial = 10
  state population = initial
  output out = population
  rate population = efficiency * prey * population - deathRate * population
end`,

  `module SIR
  about "Epidemic in one population: susceptible people become infected, then recover and stay immune."
  category "Populations"
  input imported = 0 "infectious contacts arriving from outside per day"
  input contactScale = 1 "multiplier on contacts, for example 0.5 under restrictions"
  param population = 100000
  param contactRate = 0.35 from 0 to 1 [1/day] "infectious contacts per person per day"
  param recoveryRate = 0.1 from 0.02 to 0.5 [1/day] "1 / days infectious"
  param initialInfected = 10
  state S = population - initialInfected
  state I = initialInfected
  state R = 0
  let exposure = contactScale * contactRate * I + imported
  output incidence = exposure * S / population [people/day]
  output infected = I
  output prevalence = I / population
  rate S = -incidence
  rate I = incidence - recoveryRate * I
  rate R = recoveryRate * I
end`,

  // ------------------------------------------------------------------ Physics
  `module ThermalMass
  about "A body that stores heat: heating power warms it and it loses heat to its surroundings."
  category "Physics"
  input power = 0 [W]
  input ambient = 10 [°C]
  param capacity = 400000 [J/K] "heat needed to warm it by one degree"
  param loss = 120 from 10 to 500 [W/K] "heat lost per degree above ambient"
  param initial = 18 [°C]
  state temperature = initial [°C]
  output out = temperature [°C]
  rate temperature = (power - loss * (temperature - ambient)) / capacity
end`,

  `module SpringMass
  about "A mass on a spring with friction, pushed by an external force."
  category "Physics"
  input force = 0 [N]
  param mass = 1 from 0.1 to 10 [kg]
  param stiffness = 10 from 0 to 100 [N/m]
  param damping = 0.5 from 0 to 10 [N s/m]
  param initialPosition = 1 [m]
  state position = initialPosition [m]
  state velocity = 0 [m/s]
  output out = position [m]
  rate position = velocity
  rate velocity = (force - stiffness * position - damping * velocity) / mass
end`,

  `module Oscillator
  about "Phase oscillator that runs at its own frequency and is nudged by its neighbours (Kuramoto model)."
  category "Physics"
  input coupling = 0 "sum of sin(neighbour angle - own angle)"
  param frequency = 1 from 0 to 3 [Hz] "natural frequency"
  param strength = 1 from 0 to 5 "how strongly neighbours pull"
  param initialAngle = 0 [rad]
  state angle = initialAngle [rad]
  output wave = sin(angle)
  output speed = frequency + strength * coupling / (2 * pi) [Hz]
  rate angle = 2 * pi * frequency + strength * coupling
end`,

  `module Lorenz
  about "The Lorenz system: three coupled equations whose path never repeats. Tiny changes in the start lead to completely different paths."
  category "Physics"
  param sigma = 10 from 0 to 20
  param rho = 28 from 0 to 50
  param beta = 8 / 3
  param startX = 1
  state x = startX
  state y = 1
  state z = 1
  output out = x
  rate x = sigma * (y - x)
  rate y = x * (rho - z) - y
  rate z = x * y - beta * z
end`,

  // ---------------------------------------------------------------- Messaging
  `module MessageRelay
  about "Passes every message on after a processing delay, like a radio repeater or a gateway."
  category "Messaging"
  param hold = 0.1 from 0 to 5 "time each message spends here"
  inbox in
  outbox out
  state passed = 0
  output count = passed
  on any from in as m then
    send m to out after hold
    set passed = passed + 1
  end
end`,

  `module MessageWatchdog
  about "Expects a message at least every so often. Raises an event when they stop and another when they resume."
  category "Messaging"
  param timeout = 10 from 1 to 60 "longest gap allowed between messages"
  inbox in
  timer watch
  state late = 0
  output stale = late
  output left = remaining(watch)
  on start then
    start watch for timeout
  end
  on any from in then
    if late then
      emit "messages resumed"
    end
    set late = 0
    start watch for timeout
  end
  on timer watch then
    set late = 1
    emit "no message in time"
  end
end`,

  `module MessageCounter
  about "Counts the messages that arrive and how long ago the last one came."
  category "Messaging"
  inbox in
  state total = 0
  state lastAt = 0
  output count = total
  output sinceLast = if total > 0 then time - lastAt else 0
  on any from in then
    set total = total + 1
    set lastAt = time
  end
end`,

  // ------------------------------------------------- Train control (example)
  `module SignalControl
  about "Sets a signal to Stop when an approaching train is detected well before it, and clears it after a hold time, as if another train were leaving the block ahead."
  category "Train control (example)"
  input trainPosition = 0 [m]
  param detectAt = 400 [m] "where the approaching train is detected"
  param hold = 90 from 0 to 300 [s] "how long the signal stays at Stop"
  timer clearing
  state shown = Aspect.Clear
  output aspect = shown
  when trainPosition >= detectAt then
    next shown = Aspect.Stop
    start clearing for hold
  end
  on timer clearing then
    set shown = Aspect.Clear
  end
end`,

  `module WaysideUnit
  about "Reads a signal and broadcasts its aspect: at a regular interval, and at once when the aspect changes."
  category "Train control (example)"
  param id = 1
  param interval = 5 from 1 to 20 [s] "time between status broadcasts"
  input aspect = Aspect.Stop "aspect the signal is showing"
  outbox radio
  timer beacon

  on start then
    start beacon for interval
  end

  on timer beacon then
    send WaysideStatus(device = id, aspect = aspect) to radio
    start beacon for interval
  end

  # A change of aspect is announced without waiting for the next broadcast.
  when aspect != previous(aspect) then
    send WaysideStatus(device = id, aspect = aspect) to radio
    emit "signal aspect changed", aspect
  end
end`,

  `module OnboardComputer
  about "Keeps the latest signal status and brakes the train to stop short of a signal that is not clear. If status messages stop arriving in time, it assumes Stop. It also reports its position and expects each report to be acknowledged."
  category "Train control (example)"
  param train = 101
  param statusTimeout = 12 from 2 to 40 [s] "longest gap allowed between status messages"
  param reportInterval = 8 from 2 to 30 [s] "time between position reports"
  param ackTimeout = 3 from 0.5 to 10 [s] "time allowed for a report to be acknowledged"
  param signalAt = 1500 [m] "where the signal stands"
  param trackLength = 3000 [m]
  param braking = 0.7 [m/s2] "braking rate assumed when deciding where to brake"
  param margin = 60 [m] "distance to stop short of the signal"
  input position = 0 [m]
  input speed = 0 [m/s]
  inbox wayside
  inbox office
  outbox reports
  timer statusWatch
  timer reportTick
  timer ackWatch
  state knownAspect = Aspect.Stop
  state stale = 1
  state unacked = 0

  output aspect = knownAspect
  output statusStale = stale
  output statusLeft = remaining(statusWatch) [s]
  output missedAcks = unacked
  output toSignal = mod(signalAt - position, trackLength) [m]
  # Brake once the distance needed to stop reaches the signal.
  let stopping = speed * speed / (2 * braking) + margin
  output brake = knownAspect != Aspect.Clear and toSignal < stopping

  on start then
    start statusWatch for statusTimeout
    start reportTick for reportInterval
  end

  on WaysideStatus from wayside as status then
    if stale then
      emit "wayside status restored", status.aspect
    end
    set knownAspect = status.aspect
    set stale = 0
    start statusWatch for statusTimeout
  end

  on timer statusWatch then
    set knownAspect = Aspect.Stop
    set stale = 1
    emit "no wayside status in time: treating the signal as Stop"
  end

  on timer reportTick then
    send PositionReport(train = train, position = position, speed = speed) to reports
    start ackWatch for ackTimeout
    start reportTick for reportInterval
  end

  on ReportAck from office then
    cancel ackWatch
    set unacked = 0
  end

  on timer ackWatch then
    set unacked = unacked + 1
    emit "position report not acknowledged", unacked
  end
end`,

  `module BackOffice
  about "Follows trains from their position reports and acknowledges each one after a short processing time."
  category "Train control (example)"
  param processing = 0.4 from 0 to 5 [s] "time taken to handle a report"
  inbox reports
  outbox replies
  state lastPosition = 0 [m]
  state seen = 0
  output trainPosition = lastPosition [m]
  output reportCount = seen
  on PositionReport from reports as report then
    set lastPosition = report.position
    set seen = seen + 1
    send ReportAck(train = report.train) to replies after processing
  end
end`,

  `module Train
  about "A train on a loop of track. It accelerates to line speed and brakes when told to."
  category "Train control (example)"
  input brake = 0 "1 to brake"
  param lineSpeed = 20 from 5 to 40 [m/s]
  param acceleration = 0.4 [m/s2]
  param braking = 0.7 [m/s2]
  param trackLength = 3000 [m]
  state position = 0 [m]
  state speed = 0 [m/s]
  output moving = speed > 0.01
  if brake then
    rate speed = if speed > 0 then -braking else 0
  else
    rate speed = if speed < lineSpeed then acceleration else 0
  end
  rate position = speed
  if speed < 0 then
    next speed = 0
  end
  # Back to the start of the loop after a full lap.
  if position >= trackLength then
    next position = position + speed * dt - trackLength
  end
end`,
];
