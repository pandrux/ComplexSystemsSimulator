// Wiring diagram of the running system, with live values on every port.

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { GraphNode, ScopeGraph, Simulation } from '../engine';
import { TunableRow } from './Controls';
import { formatValue } from './format';
import { useRunnerState, useTick } from './hooks';
import { HEADER_H, PORT_H, inputAnchor, layoutGraph, outputAnchor, shorten, type Placed } from './layout';
import type { Runner } from './runner';

interface DiagramProps {
  runner: Runner;
  sim: Simulation;
  /** Open the definition of a module or system in the editor. */
  onOpenDefinition: (name: string) => void;
}

type Offsets = Map<string, { dx: number; dy: number }>;

export function Diagram({ runner, sim, onOpenDefinition }: DiagramProps) {
  const [scope, setScope] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  // Positions the user dragged nodes to, per system scope. Kept for the session.
  const moved = useRef(new Map<string, Offsets>());
  const [, redraw] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setRoom(el.clientWidth - 14));
    observer.observe(el);
    return () => observer.disconnect();
  });
  useRunnerState(runner);
  useTick(runner, 160);

  const graph: ScopeGraph | undefined = sim.graphs.get(scope) ?? sim.graphs.get('');
  const scopePath = graph?.path ?? '';
  useEffect(() => {
    if (!sim.graphs.has(scope)) setScope('');
  }, [sim, scope]);

  const layout = useMemo(() => (graph ? layoutGraph(graph) : undefined), [graph]);
  if (!graph || !layout) return <p className="empty">Nothing to draw yet.</p>;

  const key = `${sim.systemName}/${scopePath}`;
  const offsets: Offsets = moved.current.get(key) ?? new Map();
  const place = (id: string): Placed | undefined => {
    const p = layout.nodes.get(id);
    if (!p) return undefined;
    const o = offsets.get(id);
    return o ? { ...p, x: p.x + o.dx, y: p.y + o.dy } : p;
  };
  const placed = graph.nodes.map((n) => place(n.id)!).filter(Boolean);
  const minX = Math.min(0, ...placed.map((p) => p.x - 16));
  const minY = Math.min(0, ...placed.map((p) => p.y - 16));
  const maxX = Math.max(layout.width, ...placed.map((p) => p.x + p.w + 16));
  const hasFeedback = graph.edges.some((e) => layout.back.has(e));
  const maxY = Math.max(layout.height, ...placed.map((p) => p.y + p.h + 16)) + (hasFeedback ? 34 : 0);

  // Shrink a wide diagram to fit, but never so far that the labels become unreadable.
  const fit = room > 0 ? Math.min(1, Math.max(0.72, room / (maxX - minX))) : 1;

  const startDrag = (e: ReactPointerEvent<SVGGElement>, id: string) => {
    if (e.button !== 0) return;
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const scale = svg.viewBox.baseVal.width / svg.getBoundingClientRect().width || 1;
    const start = { x: e.clientX, y: e.clientY };
    const origin = offsets.get(id) ?? { dx: 0, dy: 0 };
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const next = new Map(moved.current.get(key) ?? []);
      next.set(id, { dx: origin.dx + (ev.clientX - start.x) * scale, dy: origin.dy + (ev.clientY - start.y) * scale });
      moved.current.set(key, next);
      redraw((n) => n + 1);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const crumbs = scopePath ? scopePath.split('.') : [];
  const selectedNode = graph.nodes.find((n) => n.id === selected);

  return (
    <div className="diagram">
      <div className="diagram-bar">
        <nav className="crumbs" aria-label="Diagram level">
          <button type="button" className="link" onClick={() => { setScope(''); setSelected(null); }} disabled={crumbs.length === 0}>
            {sim.systemName}
          </button>
          {crumbs.map((c, i) => (
            <span key={i}>
              <span className="crumb-sep" aria-hidden="true">›</span>
              <button type="button" className="link" disabled={i === crumbs.length - 1} onClick={() => { setScope(crumbs.slice(0, i + 1).join('.')); setSelected(null); }}>
                {c}
              </button>
            </span>
          ))}
        </nav>
        <span className="hint">Drag to rearrange. Select a block to see and change its values. Dotted lines carry messages.</span>
      </div>
      <div className="diagram-scroll" ref={scrollRef}>
        <svg
          className="diagram-svg"
          viewBox={`${minX} ${minY} ${maxX - minX} ${maxY - minY}`}
          style={{ width: (maxX - minX) * fit }}
          role="group"
          aria-label={`Wiring diagram of ${graph.system}`}
        >
          <defs>
            <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0.5 L7,4 L0,7.5 z" className="edge-arrow" />
            </marker>
          </defs>
          {graph.edges.map((e, i) => {
            const a = place(e.from.node);
            const b = place(e.to.node);
            if (!a || !b) return null;
            const p = outputAnchor(a, e.from.port);
            const q = inputAnchor(b, e.to.port);
            const active = selected !== null && (e.from.node === selected || e.to.node === selected);
            return <path key={i} d={edgePath(p, q, Math.max(a.y + a.h, b.y + b.h))} className={`edge${e.message ? ' message' : ''}${active ? ' active' : ''}`} markerEnd="url(#arrow)" />;
          })}
          {graph.nodes.map((n) => {
            const p = place(n.id);
            if (!p) return null;
            return (
              <g
                key={n.id}
                transform={`translate(${p.x},${p.y})`}
                className={`node node-${n.kind}${selected === n.id ? ' selected' : ''}`}
                onPointerDown={(e) => { setSelected(n.id); startDrag(e, n.id); }}
                onDoubleClick={() => n.kind === 'system' && (setScope(n.path), setSelected(null))}
                tabIndex={0}
                role="button"
                aria-label={n.kind === 'expr' ? `expression ${n.text ?? ''}` : `${n.id}, ${n.type}`}
                aria-pressed={selected === n.id}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelected(n.id);
                  }
                }}
              >
                {p.compact ? <CompactNode p={p} sim={sim} /> : <BlockNode p={p} sim={sim} />}
              </g>
            );
          })}
        </svg>
      </div>
      {selectedNode ? (
        <Inspector
          node={selectedNode}
          runner={runner}
          sim={sim}
          onOpenDefinition={onOpenDefinition}
          onLookInside={() => { setScope(selectedNode.path); setSelected(null); }}
        />
      ) : (
        <p className="empty">Select a block to inspect it.</p>
      )}
    </div>
  );
}

function edgePath(p: { x: number; y: number }, q: { x: number; y: number }, below: number): string {
  if (q.x >= p.x + 24) {
    const c = Math.max(30, (q.x - p.x) / 2);
    return `M${p.x},${p.y} C${p.x + c},${p.y} ${q.x - c},${q.y} ${q.x - 2},${q.y}`;
  }
  // Feedback: loop underneath the blocks and come back in from the left.
  const yb = below + 22;
  return `M${p.x},${p.y} C${p.x + 46},${p.y} ${p.x + 46},${yb} ${p.x},${yb} L${q.x},${yb} C${q.x - 46},${yb} ${q.x - 46},${q.y} ${q.x - 2},${q.y}`;
}

function BlockNode({ p, sim }: { p: Placed; sim: Simulation }) {
  const n = p.node;
  return (
    <>
      <rect className="node-box" width={p.w} height={p.h} rx={6} />
      <text className="node-name" x={10} y={18}>{shorten(n.id, 22)}</text>
      <text className="node-type" x={10} y={33}>{shorten(n.type, 26)}{n.kind === 'system' ? ' (system)' : ''}</text>
      <line className="node-rule" x1={0} x2={p.w} y1={HEADER_H - 2} y2={HEADER_H - 2} />
      {n.inputs.map((port, k) => (
        <g key={`i${port.name}`} transform={`translate(0,${HEADER_H + k * PORT_H + PORT_H / 2})`}>
          {port.message ? <rect className="port message" x={-4} y={-4} width={8} height={8} /> : <circle className={port.connected ? 'port connected' : 'port'} r={3.5} />}
          <text className="port-name" x={9} y={4}>{shorten(port.name, port.message ? 16 : 12)}</text>
        </g>
      ))}
      {n.outputs.map((port, k) => (
        <g key={`o${port.name}`} transform={`translate(${p.w},${HEADER_H + k * PORT_H + PORT_H / 2})`}>
          {port.message ? <rect className="port message" x={-4} y={-4} width={8} height={8} /> : <circle className="port connected" r={3.5} />}
          <text className="port-name out" x={-9} y={4}>
            {shorten(port.name, port.message ? 16 : 10)}
            {!port.message && <tspan className="port-value"> {formatValue(sim.read(port.slot))}</tspan>}
          </text>
        </g>
      ))}
    </>
  );
}

function CompactNode({ p, sim }: { p: Placed; sim: Simulation }) {
  const n = p.node;
  const label = n.kind === 'expr' ? shorten(n.text ?? 'ƒ', 22) : n.id;
  const value = n.outputs[0] && !n.outputs[0].message ? formatValue(sim.read(n.outputs[0].slot)) : '';
  return (
    <>
      <rect className="node-box" width={p.w} height={p.h} rx={p.h / 2} />
      <text className={n.kind === 'expr' ? 'node-expr' : 'node-name'} x={p.w / 2} y={p.h / 2 + 4} textAnchor="middle">{label}</text>
      <text className="port-value below" x={p.w / 2} y={p.h + 13} textAnchor="middle">{value}</text>
      <title>{n.type === 'inbox' || n.type === 'outbox' ? `System ${n.type} ${n.id}` : n.kind === 'in' ? `System input ${n.id}` : n.kind === 'out' ? `System output ${n.id} = ${n.text ?? ''}` : n.text}</title>
    </>
  );
}

interface InspectorProps {
  node: GraphNode;
  runner: Runner;
  sim: Simulation;
  onOpenDefinition: (name: string) => void;
  onLookInside: () => void;
}

function Inspector({ node, runner, sim, onOpenDefinition, onLookInside }: InspectorProps) {
  const tunables = sim.tunables.filter((t) => t.owner === node.path && !t.internal);
  const kindLabel = node.type === 'inbox' ? 'System inbox' : node.type === 'outbox' ? 'System outbox'
    : { module: 'Module', system: 'System', in: 'System input', out: 'System output', expr: 'Expression' }[node.kind];
  const inboxes = node.inputs.filter((p) => p.message);
  const outboxes = node.outputs.filter((p) => p.message);
  const signalId = (port: string) => (node.kind === 'module' || node.kind === 'system' ? `${node.path}.${port}` : node.path);
  return (
    <section className="inspector" aria-label={`Details of ${node.id}`}>
      <header>
        <div>
          <h3>{node.kind === 'expr' ? 'Expression' : node.id}</h3>
          <p className="inspector-type">
            {kindLabel}
            {node.kind === 'module' || node.kind === 'system' ? ` ${node.type}` : ''}
          </p>
        </div>
        <div className="inspector-actions">
          {node.kind === 'system' && <button type="button" className="button" onClick={onLookInside}>Look inside</button>}
          {(node.kind === 'module' || node.kind === 'system') && (
            <button type="button" className="button" onClick={() => onOpenDefinition(node.type)}>Open definition</button>
          )}
        </div>
      </header>
      {node.about && <p className="inspector-about">{node.about}</p>}
      {node.text && node.kind !== 'in' && <pre className="inspector-code">{node.text}</pre>}
      <div className="inspector-columns">
        {tunables.length > 0 && (
          <div>
            <h4>Adjustable</h4>
            <div className="controls-grid single">
              {tunables.map((t) => (
                <TunableRow key={t.id} runner={runner} sim={sim} tunable={t} />
              ))}
            </div>
          </div>
        )}
        <div>
          <h4>Signals</h4>
          <table className="values">
            <tbody>
              {node.inputs.filter((p) => !p.message && (p.connected || node.kind === 'out' || node.kind === 'expr')).map((p) => (
                <tr key={`i${p.name}`}>
                  <th scope="row"><span className="tag">in</span> {p.name}</th>
                  <td className="num">{formatValue(sim.read(p.slot))}</td>
                  <td className="unit">{p.unit}</td>
                  <td />
                </tr>
              ))}
              {node.outputs.filter((p) => !p.message).map((p) => {
                const id = signalId(p.name);
                const known = sim.signal(id) !== undefined;
                const on = runner.probes.includes(id);
                return (
                  <tr key={`o${p.name}`}>
                    <th scope="row"><span className="tag">out</span> {node.kind === 'module' || node.kind === 'system' ? p.name : 'value'}</th>
                    <td className="num">{formatValue(sim.read(p.slot))}</td>
                    <td className="unit">{p.unit}</td>
                    <td>
                      {known && (
                        <button type="button" className="link" aria-pressed={on} onClick={() => runner.toggleProbe(id)}>
                          {on ? 'Stop plotting' : 'Plot'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {(inboxes.length > 0 || outboxes.length > 0) && (node.kind === 'module' || node.kind === 'system') && (
            <p className="inspector-ports">
              {inboxes.length > 0 && <>Receives messages at {inboxes.map((p) => p.name).join(', ')}. </>}
              {outboxes.length > 0 && <>Sends messages from {outboxes.map((p) => p.name).join(', ')}. </>}
              See the Messages tab for what is exchanged.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
