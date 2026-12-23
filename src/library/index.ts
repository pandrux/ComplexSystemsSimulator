import { BUILTIN_MODULES } from './modules';
import { EXAMPLE_SYSTEMS, EXAMPLE_TYPES } from './systems';

export { BUILTIN_MODULES, EXAMPLE_SYSTEMS, EXAMPLE_TYPES };

/** Starting text for a new custom module. */
export const NEW_MODULE_TEMPLATE = (name: string) => `module ${name}
  about "Describe what this module models."

  input in = 0
  param gain = 1 from 0 to 10
  state level = 0
  output out = level

  # "rate" says how fast a state changes per unit of time.
  rate level = gain * in - level
end
`;

/** Starting text for a new system. */
export const NEW_SYSTEM_TEMPLATE = (name: string) => `system ${name}
  about "Describe what this system shows."
  timestep 0.02
  method rk4

  use Step as source with startTime = 2
  use Lag as response with tau = 3

  connect source.out -> response.in

  chart "Response": source.out as "Input", response.out as "Output"
end
`;
