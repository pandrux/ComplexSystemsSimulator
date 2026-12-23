// Everything about the running system: transport, charts, diagram, signals, events.

import { useMemo, useState } from 'react';
import type { Diagnostic, ResolvedChart, SignalRef, Simulation } from '../engine';
import { PhaseChart, TimeChart } from './charts';
import { AllControls, SystemControls } from './Controls';
import { Diagram } from './Diagram';
import { MessagesTab } from './Messages';
import { formatInput, formatValue } from './format';
import { useRunnerState, useTick } from './hooks';
import type { Runner } from './runner';

export interface BuildProblem {
  diagnostic: Diagnostic;
  /** Document the problem is in, when it can be located. */
  docId?: string;
}

interface SimPanelProps {
  runner: Runner;
  systemName: string;
  about?: string;
  problems: BuildProblem[];
  onJump: (problem: BuildProblem) => void;
  onOpenDefinition: (name: string) => void;
}

type Tab = 'charts' | 'messages' | 'diagram' | 'signals' | 'parameters' | 'events';
const TABS: { id: Tab; label: string }[] = [
  { id: 'charts', label: 'Charts' },
  { id: 'messages', label: 'Messages' },
  { id: 'diagram', label: 'Diagram' },
  { id: 'signals', label: 'Signals' },
  { id: 'parameters', label: 'Parameters' },
  { id: 'events', label: 'Events' },
];

const SPEEDS = [0.25, 0.5, 1, 2, 4, 16, Infinity];

export function SimPanel({ runner, systemName, about, problems, onJump, onOpenDefinition }: SimPanelProps) {
  useRunnerState(runner);
  const [tab, setTab] = useState<Tab>('charts');
  const sim = runner.sim;
  const errors = problems.filter((p) => p.diagnostic.severity === 'error');
  const stale = errors.length > 0 && sim !== undefined;

  return (
    <div className="sim-panel">
      <header className="sim-head">
        <div className="sim-title">
          <h2>{systemName}</h2>
          {about && <p>{about}</p>}
        </div>
        {sim && <Transport runner={runner} sim={sim} />}
      </header>

      {errors.length > 0 && (
        <div className="banner critical" role="status">
          <strong>
            <span className="status-mark critical" aria-hidden="true">✕</span>{' '}
            {sim ? 'These problems stop the latest changes from running. The last working version is still shown.' : 'This system cannot run until these problems are fixed.'}
          </strong>
          <ul>
            {errors.slice(0, 6).map((p, i) => (
              <li key={i}>
                <button type="button" className="link" onClick={() => onJump(p)}>
                  {p.diagnostic.def ?? 'Definition'}, line {p.diagnostic.span.line}
                </button>{' '}
                {p.diagnostic.message}
              </li>
            ))}
            {errors.length > 6 && <li>and {errors.length - 6} more.</li>}
          </ul>
        </div>
      )}
      {sim?.failure && (
        <div className="banner critical" role="alert">
          <span className="status-mark critical" aria-hidden="true">✕</span> Stopped: {sim.failure}
        </div>
      )}

      {sim ? (
        <>
          <div className="tabs" role="tablist" aria-label="Simulation views">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls="sim-tabpanel" className={tab === t.id ? 'tab active' : 'tab'} onClick={() => setTab(t.id)}>
                {t.label}
                {t.id === 'events' && <EventCount runner={runner} sim={sim} />}
              </button>
            ))}
          </div>
          <div className={stale ? 'tab-body stale' : 'tab-body'} role="tabpanel" id="sim-tabpanel" aria-labelledby={`tab-${tab}`}>
            {tab === 'charts' && <ChartsTab runner={runner} sim={sim} onShowSignals={() => setTab('signals')} />}
            {tab === 'messages' && <MessagesTab runner={runner} sim={sim} />}
            {tab === 'diagram' && <Diagram runner={runner} sim={sim} onOpenDefinition={onOpenDefinition} />}
            {tab === 'signals' && <SignalsTab runner={runner} sim={sim} />}
            {tab === 'parameters' && <AllControls runner={runner} sim={sim} />}
            {tab === 'events' && <EventsTab runner={runner} sim={sim} />}
          </div>
        </>
      ) : (
        errors.length === 0 && <p className="empty">Choose a system from the library to run it.</p>
      )}
    </div>
  );
}

function Transport({ runner, sim }: { runner: Runner; sim: Simulation }) {
  useTick(runner, 100);
  const base = sim.settings.window;
  const windows = [base / 4, base / 2, base, base * 2, base * 4];
  if (!windows.some((w) => Math.abs(w - runner.window) < 1e-9 * base)) windows.push(runner.window);
  let status: string;
  if (sim.failure) status = 'Stopped on an error';
  else if (sim.finished) status = `Finished at t = ${formatValue(sim.time)}`;
  else if (!runner.running) status = 'Paused';
  else if (runner.lagging) status = 'Running slower than asked: the model is heavy for this speed';
  else status = `Running at ${formatValue(runner.rate)} time units per second`;

  return (
    <div className="transport">
      <div className="transport-buttons">
        <button type="button" className="button primary" onClick={() => runner.toggle()} aria-pressed={runner.running}>
          <span aria-hidden="true">{runner.running ? '❚❚' : '▶'}</span> {runner.running ? 'Pause' : sim.finished || sim.failure ? 'Run again' : 'Run'}
        </button>
        <button type="button" className="button" onClick={() => runner.stepOnce()} disabled={!!sim.failure || sim.finished} title="Advance one timestep">
          Step
        </button>
        <button type="button" className="button" onClick={() => runner.reset()} title="Back to time 0 with the current control values">
          Reset
        </button>
      </div>
      <output className="clock" aria-label="Simulated time">
        <span className="clock-label">t</span> {sim.time.toFixed(sim.settings.timestep >= 1 ? 0 : sim.settings.timestep >= 0.1 ? 1 : 2)}
      </output>
      <label className="select-label">
        Speed
        <select id="speed-select" value={String(runner.multiplier)} onChange={(e) => runner.setMultiplier(Number(e.target.value))}>
          {SPEEDS.map((s) => (
            <option key={s} value={String(s)}>
              {s === Infinity ? 'Fastest' : `${s}×`}
            </option>
          ))}
        </select>
      </label>
      <label className="select-label">
        Charts show the last
        <select id="window-select" value={String(runner.window)} onChange={(e) => runner.setWindow(Number(e.target.value))}>
          {windows.sort((a, b) => a - b).map((w) => (
            <option key={w} value={String(w)}>
              {formatInput(+w.toPrecision(4))}
            </option>
          ))}
        </select>
      </label>
      <p className={runner.lagging || sim.failure ? 'transport-status warn' : 'transport-status'} role="status">
        {status} · timestep {formatInput(sim.settings.timestep)} · {sim.settings.method === 'rk4' ? 'RK4' : 'Euler'} method
      </p>
    </div>
  );
}

function ChartsTab({ runner, sim, onShowSignals }: { runner: Runner; sim: Simulation; onShowSignals: () => void }) {
  const probes = runner.probes.join('|');
  const probeChart = useMemo<ResolvedChart | undefined>(() => {
    const series = runner.probes.map((id) => sim.signal(id)).filter((s): s is SignalRef => s !== undefined);
    return series.length ? { kind: 'time', title: 'Signals you picked', series } : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sim, probes]);
  const empty = sim.charts.length === 0 && !probeChart;
  return (
    <div className="charts-tab">
      <SystemControls runner={runner} sim={sim} />
      {empty && (
        <div className="empty">
          <p>
            This system has no charts yet. Add a line such as <code>chart "Levels": tank.level, pump.out</code> to its definition, or{' '}
            <button type="button" className="link" onClick={onShowSignals}>pick signals to plot</button>.
          </p>
        </div>
      )}
      <div className="charts-grid">
        {sim.charts.map((chart, i) =>
          chart.kind === 'phase' ? (
            <PhaseChart key={`${chart.title}${i}`} runner={runner} sim={sim} chart={chart} />
          ) : (
            <TimeChart key={`${chart.title}${i}`} runner={runner} sim={sim} chart={chart} />
          ),
        )}
        {probeChart && <TimeChart runner={runner} sim={sim} chart={probeChart} onRemove={(id) => runner.toggleProbe(id)} />}
      </div>
    </div>
  );
}

function SignalsTab({ runner, sim }: { runner: Runner; sim: Simulation }) {
  useTick(runner, 200);
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const shown = sim.signals.filter((s) => !needle || s.id.toLowerCase().includes(needle));
  return (
    <div className="signals-tab">
      <div className="table-tools">
        <label className="search">
          <span className="visually-hidden">Filter signals</span>
          <input id="signal-filter" type="search" placeholder="Filter signals" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <span className="hint">Tick a signal to plot it on the Charts tab (up to 8).</span>
      </div>
      <div className="table-scroll">
        <table className="values wide">
          <thead>
            <tr>
              <th scope="col">Plot</th>
              <th scope="col">Signal</th>
              <th scope="col">Kind</th>
              <th scope="col" className="num">Value now</th>
              <th scope="col">Unit</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.id}>
                <td>
                  <input type="checkbox" id={`plot-${s.id}`} checked={runner.probes.includes(s.id)} onChange={() => runner.toggleProbe(s.id)} aria-label={`Plot ${s.id}`} />
                </td>
                <th scope="row"><label htmlFor={`plot-${s.id}`}>{s.id}</label></th>
                <td>{s.kind}</td>
                <td className="num">{formatValue(sim.read(s.slot))}</td>
                <td className="unit">{s.unit}</td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">No signal matches “{filter}”.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function EventCount({ runner, sim }: { runner: Runner; sim: Simulation }) {
  useTick(runner, 300);
  return sim.eventCount > 0 ? <span className="count">{sim.eventCount > 999 ? '999+' : sim.eventCount}</span> : null;
}

function EventsTab({ runner, sim }: { runner: Runner; sim: Simulation }) {
  useTick(runner, 250);
  const events = sim.events.slice(-200).reverse();
  if (events.length === 0) {
    return (
      <p className="empty">
        No events so far. A module raises one with <code>emit "message"</code>, usually inside a <code>when</code> block.
      </p>
    );
  }
  return (
    <div className="table-scroll">
      <table className="values wide">
        <thead>
          <tr>
            <th scope="col" className="num">Time</th>
            <th scope="col">From</th>
            <th scope="col">Event</th>
            <th scope="col" className="num">Value</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e, i) => (
            <tr key={`${e.time}-${i}`} className={e.kind === 'error' ? 'row-critical' : undefined}>
              <td className="num">{formatValue(e.time)}</td>
              <td>{e.source}</td>
              <td>
                {e.kind === 'error' && <span className="status-mark critical" aria-hidden="true">✕ </span>}
                {e.message}
              </td>
              <td className="num">{e.value === undefined ? '' : formatValue(e.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {sim.eventCount > events.length && <p className="hint">Showing the latest {events.length} of {sim.eventCount} events.</p>}
    </div>
  );
}
