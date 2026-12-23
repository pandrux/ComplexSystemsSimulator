// Live controls for params and unconnected inputs.

import { useState } from 'react';
import type { Simulation, Tunable } from '../engine';
import { formatInput, formatValue, parseInput } from './format';
import { useRunnerState } from './hooks';
import type { Runner } from './runner';

/** Slider range: the declared "from ... to ...", or a guess around the defined value. */
function rangeFor(t: Tunable): [number, number] | undefined {
  if (t.min !== undefined && t.max !== undefined) return [t.min, t.max];
  const base = t.compute();
  if (!Number.isFinite(base)) return undefined;
  if (base === 0) return [-1, 1];
  return base > 0 ? [0, base * 2] : [base * 2, 0];
}

interface RowProps {
  runner: Runner;
  sim: Simulation;
  tunable: Tunable;
  label?: string;
}

export function TunableRow({ runner, sim, tunable: t, label }: RowProps) {
  const value = sim.read(t.slot);
  const [draft, setDraft] = useState<string | null>(null);
  const range = rangeFor(t);
  const id = `ctl-${t.id.replace(/[^A-Za-z0-9_-]/g, '-')}`;
  const step = range ? niceStep(range[1] - range[0]) : undefined;

  const commit = (text: string) => {
    const parsed = parseInput(text);
    if (parsed !== undefined) runner.setTunable(t.id, parsed);
    setDraft(null);
  };

  return (
    <div className="control" title={t.doc}>
      <label htmlFor={id} className="control-label">
        <span className="control-name">{label ?? t.name}</span>
        {t.unit && <span className="unit">{t.unit}</span>}
        {t.kind === 'input' && <span className="tag">input</span>}
      </label>
      <div className="control-inputs">
        {range && Number.isFinite(value) && (
          <input
            type="range"
            id={`${id}-slider`}
            aria-label={`${label ?? t.name} slider`}
            min={Math.min(range[0], value)}
            max={Math.max(range[1], value)}
            step={step}
            value={value}
            onChange={(e) => runner.setTunable(t.id, Number(e.target.value))}
          />
        )}
        <input
          type="text"
          inputMode="decimal"
          id={id}
          className="number-field"
          value={draft ?? formatInput(value)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={(e) => draft !== null && commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(e.currentTarget.value);
            if (e.key === 'Escape') setDraft(null);
          }}
        />
        <button
          type="button"
          className="icon-button small"
          disabled={t.override === undefined}
          onClick={() => runner.setTunable(t.id, undefined)}
          title="Return to the value in the definition"
          aria-label={`Reset ${label ?? t.name}`}
        >
          ↺
        </button>
      </div>
      {t.doc && <p className="control-doc">{t.doc}</p>}
    </div>
  );
}

function niceStep(span: number): number {
  const raw = span / 200;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

interface ControlsProps {
  runner: Runner;
  sim: Simulation;
}

/** Controls of the system itself: its params and its unconnected inputs. */
export function SystemControls({ runner, sim }: ControlsProps) {
  useRunnerState(runner);
  const own = sim.tunables.filter((t) => t.owner === '' && !t.internal);
  if (own.length === 0) return null;
  return (
    <section className="controls-card" aria-label="System controls">
      <h3>Controls</h3>
      <div className="controls-grid">
        {own.map((t) => (
          <TunableRow key={t.id} runner={runner} sim={sim} tunable={t} />
        ))}
      </div>
    </section>
  );
}

/** Every adjustable value in the model, grouped by instance. */
export function AllControls({ runner, sim }: ControlsProps) {
  useRunnerState(runner);
  const groups = new Map<string, Tunable[]>();
  for (const t of sim.tunables) {
    if (t.internal) continue;
    const list = groups.get(t.owner) ?? [];
    list.push(t);
    groups.set(t.owner, list);
  }
  if (groups.size === 0) return <p className="empty">This system has no params or open inputs.</p>;
  return (
    <div className="all-controls">
      {[...groups].map(([owner, list]) => (
        <details key={owner} open={owner === '' || groups.size <= 4}>
          <summary>
            {owner === '' ? sim.systemName : owner}
            <span className="count">{list.length}</span>
          </summary>
          <div className="controls-grid">
            {list.map((t) => (
              <TunableRow key={t.id} runner={runner} sim={sim} tunable={t} />
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

export { formatValue };
