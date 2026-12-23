import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Runner } from './runner';

/** Re-render when the runner's state changes (play, pause, new model, a control moved). */
export function useRunnerState(runner: Runner): number {
  return useSyncExternalStore(runner.onState, runner.getVersion);
}

/** Re-render a few times a second while the simulation draws frames, for live readouts. */
export function useTick(runner: Runner, everyMs = 150): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let last = 0;
    return runner.onFrame(() => {
      const now = performance.now();
      if (now - last >= everyMs || !runner.running) {
        last = now;
        setTick((n) => (n + 1) % 1e9);
      }
    });
  }, [runner, everyMs]);
  return tick;
}
