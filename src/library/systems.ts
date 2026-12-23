// Example systems that ship with the app. Each pulls built-in modules into a
// system definition; they double as worked examples of the language.

export const EXAMPLE_SYSTEMS: string[] = [
  `system TankLevelControl
  about "A PID controller holds the level of the lower of two tanks by steering the pump, while the outlet valve opens and closes on its own schedule."
  category "Control"
  timestep 0.02
  method rk4
  speed 5

  param target = 2 from 0.5 to 4 [m] "wanted level in the lower tank"

  use PID as controller with kp = 1.5, ki = 0.25, kd = 1, low = 0, high = 3
  use Tank as upper with area = 0.6, outlet = 1
  use Tank as lower with area = 3
  use Pulse as outletValve with period = 80, duty = 0.5, low = 0.45, high = 1, startTime = 40

  connect target -> controller.setpoint
  connect lower.level -> controller.measured
  connect controller.out -> upper.inflow
  connect upper.outflow -> lower.inflow
  connect outletValve.out -> lower.valve

  chart "Levels": lower.level as "Lower tank", upper.level as "Upper tank", target as "Target"
  chart "Flows": controller.out as "Pump", upper.outflow as "Upper to lower", lower.outflow as "Out of lower"
end`,

  `system PredatorPrey
  about "Rabbits and foxes. Each population drives the other, so both rise and fall in cycles that never settle."
  category "Ecology"
  timestep 0.01
  method rk4
  speed 4

  use Prey as rabbits with initial = 6
  use Predator as foxes with initial = 2

  connect foxes.population -> rabbits.predators
  connect rabbits.population -> foxes.prey

  chart "Populations": rabbits.population as "Rabbits", foxes.population as "Foxes"
  phase "Foxes against rabbits": rabbits.population as "Rabbits" vs foxes.population as "Foxes"
end`,

  `system City
  about "One city in an epidemic. Restrictions switch on when too many people are infected at once, and off again when the wave has passed."
  category "Epidemics"
  param people = 100000
  param restrictionStrength = 0.6 from 0 to 1 "share of contacts removed while restrictions are on"
  param restrictAbove = 0.03 from 0 to 0.2 "restrictions start when this share is infected"
  input arriving = 0 "infectious travellers arriving per day"
  output infected = town.infected
  output prevalence = town.prevalence
  output restricted = policy.out

  use SIR as town with population = people, initialInfected = 0
  use Threshold as policy with level = restrictAbove * 0.6, hysteresis = restrictAbove * 0.8

  connect arriving -> town.imported
  connect town.prevalence -> policy.in
  connect 1 - restrictionStrength * policy.out -> town.contactScale
end`,

  `system RegionalEpidemic
  about "Three cities linked by travel. The outbreak starts in the harbour city and spreads along the travel routes; each city applies its own restrictions."
  category "Epidemics"
  timestep 0.05
  method rk4
  speed 12
  stop at 400

  param travel = 0.002 from 0 to 0.02 "share of infectious people who travel to a neighbouring city each day"

  use City as harbour with people = 400000
  use City as capital with people = 900000, restrictAbove = 0.02
  use City as hilltown with people = 60000, restrictionStrength = 0.2
  use Pulse as firstCases with period = 1000, duty = 0.01, high = 5

  connect firstCases.out + travel * capital.infected -> harbour.arriving
  connect travel * (harbour.infected + hilltown.infected) -> capital.arriving
  connect travel * capital.infected -> hilltown.arriving

  chart "Share of people infected": harbour.prevalence as "Harbour", capital.prevalence as "Capital", hilltown.prevalence as "Hill town"
  chart "Restrictions in force": harbour.restricted as "Harbour", capital.restricted as "Capital", hilltown.restricted as "Hill town"
end`,

  `system Thermostat
  about "A room heated by an on/off thermostat while the outside temperature swings between day and night."
  category "Control"
  timestep 5
  speed 1800

  param wanted = 20 from 14 to 26 [°C] "thermostat setting"
  param heaterPower = 3000 from 500 to 6000 [W]

  use Sine as outside with amplitude = 6, offset = 4, frequency = 1 / 86400
  use OnOff as thermostat with band = 1
  use ThermalMass as room with initial = 16

  connect wanted -> thermostat.setpoint
  connect room.temperature -> thermostat.measured
  connect heaterPower * thermostat.out -> room.power
  connect outside.out -> room.ambient

  chart "Temperature": room.temperature as "Room", outside.out as "Outside", wanted as "Setting"
  chart "Heater": thermostat.out as "On"
end`,

  `system SupplyChain
  about "A shop, a wholesaler and a factory. A small, one-off rise in customer demand makes orders swing harder at every stage upstream: the bullwhip effect."
  category "Operations"
  timestep 0.05
  method rk4
  speed 6

  param shippingDelay = 2 from 0.5 to 6 "weeks goods spend in transit between stages"
  param orderDelay = 1 from 0 to 4 "weeks an order takes to reach the next stage"
  param productionTime = 3 from 1 to 8 "weeks the factory needs to make an order"

  use Step as customers with startTime = 5, before = 4, after = 5
  use InventoryStage as shop
  use InventoryStage as wholesaler
  use InventoryStage as factory

  connect customers.out -> shop.demand
  connect delay(shop.orders, orderDelay, 4) -> wholesaler.demand
  connect delay(wholesaler.orders, orderDelay, 4) -> factory.demand
  connect delay(wholesaler.shipped, shippingDelay, 4) -> shop.deliveries
  connect delay(factory.shipped, shippingDelay, 4) -> wholesaler.deliveries
  connect delay(factory.orders, productionTime, 4) -> factory.deliveries

  chart "Orders placed per week": customers.out as "Customers", shop.orders as "Shop", wholesaler.orders as "Wholesaler", factory.orders as "Factory"
  chart "Stock": shop.stock as "Shop", wholesaler.stock as "Wholesaler", factory.stock as "Factory"
end`,

  `system FireflySync
  about "Five oscillators with different natural rhythms, each nudged by its two neighbours in a ring. Raise the coupling and they fall into step; lower it and they drift apart."
  category "Synchronisation"
  timestep 0.005
  method rk4
  speed 1

  param coupling = 1.5 from 0 to 6 "how strongly neighbours pull on each other"

  use Oscillator as a with frequency = 0.90, strength = coupling, initialAngle = 0.0
  use Oscillator as b with frequency = 1.00, strength = coupling, initialAngle = 2.1
  use Oscillator as c with frequency = 1.08, strength = coupling, initialAngle = 4.0
  use Oscillator as d with frequency = 0.95, strength = coupling, initialAngle = 1.2
  use Oscillator as e with frequency = 1.15, strength = coupling, initialAngle = 5.3

  connect sin(e.angle - a.angle) + sin(b.angle - a.angle) -> a.coupling
  connect sin(a.angle - b.angle) + sin(c.angle - b.angle) -> b.coupling
  connect sin(b.angle - c.angle) + sin(d.angle - c.angle) -> c.coupling
  connect sin(c.angle - d.angle) + sin(e.angle - d.angle) -> d.coupling
  connect sin(d.angle - e.angle) + sin(a.angle - e.angle) -> e.coupling

  output order = hypot(
    cos(a.angle) + cos(b.angle) + cos(c.angle) + cos(d.angle) + cos(e.angle),
    sin(a.angle) + sin(b.angle) + sin(c.angle) + sin(d.angle) + sin(e.angle)) / 5

  chart "Waves": a.wave as "A", b.wave as "B", c.wave as "C", d.wave as "D", e.wave as "E"
  chart "How in step they are (1 = perfectly)": order as "Order"
  chart "Speed of each oscillator": a.speed as "A", b.speed as "B", c.speed as "C", d.speed as "D", e.speed as "E"
end`,

  `system LorenzAttractor
  about "Two copies of the Lorenz system that start one part in a million apart. They track each other for a while, then go completely separate ways: sensitive dependence on initial conditions."
  category "Chaos"
  timestep 0.005
  method rk4
  speed 3
  window 45

  use Lorenz as first
  use Lorenz as second with startX = 1.000001

  chart "x of both copies": first.x as "First", second.x as "Second"
  chart "Gap between the copies": gap as "Distance"
  phase "Attractor (x against z)": first.x as "x" vs first.z as "z"
  output gap = hypot(first.x - second.x, first.y - second.y, first.z - second.z)
end`,

  `system TrainControlWalkthrough
  about "An illustrative train control exchange, not taken from any specification. A wayside unit broadcasts a signal's aspect, the onboard computer enforces it and reports its position to a back office, and timers catch messages that stop arriving. Raise the radio loss to watch the onboard fall back to Stop."
  category "Train control (example)"
  timestep 0.05
  speed 4
  window 120

  param radioLoss = 0.05 from 0 to 1 "share of wayside status messages lost on the radio"
  param radioDelay = 0.3 from 0 to 3 [s] "time a status message takes to reach the train"
  param officeDelay = 0.8 from 0 to 5 [s] "one-way delay between train and back office"
  param officeLoss = 0 from 0 to 1 "share of back office messages lost"

  use SignalControl as signal
  use WaysideUnit as wayside
  use OnboardComputer as onboard
  use Train as train
  use BackOffice as office

  connect train.position -> signal.trainPosition
  connect signal.aspect -> wayside.aspect
  connect wayside.radio -> onboard.wayside with delay = radioDelay, jitter = 0.2, loss = radioLoss
  connect onboard.reports -> office.reports with delay = officeDelay, loss = officeLoss
  connect office.replies -> onboard.office with delay = officeDelay, loss = officeLoss

  connect train.position -> onboard.position
  connect train.speed -> onboard.speed
  connect onboard.brake -> train.brake

  chart "Train speed": train.speed as "Speed"
  chart "Signal aspect (0 Stop, 2 Clear)": signal.aspect as "Shown by the signal", onboard.aspect as "Known on board"
  chart "Time left before status is treated as lost": onboard.statusLeft as "Status timer"
  chart "Distance to the signal": onboard.toSignal as "To signal"
end`,
];

/** Message and enum declarations used by the examples. One document, several definitions. */
export const EXAMPLE_TYPES: string[] = [
  `# Train control messages
# Illustrative only: names and fields are placeholders, not taken from any specification.

enum Aspect: Stop, Approach, Clear

message WaysideStatus(device, aspect: Aspect) "Aspect of the signal a wayside unit watches"
message PositionReport(train, position, speed) "Where a train is and how fast it is going"
message ReportAck(train) "Back office confirms it received a position report"`,
];
