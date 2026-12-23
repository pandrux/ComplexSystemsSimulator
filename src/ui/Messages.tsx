// Messages between devices: a live sequence chart and a log.
//
// Time runs down the page. Each device that sends or receives messages gets a
// vertical line; each message is an arrow from where it was sent to where (and
// when) it arrived, so a slow link shows as a slanted arrow.

import { useEffect, useRef } from 'react';
import type { MessageRecord, Simulation } from '../engine';
import { formatInput, formatTick, formatValue, niceTicks } from './format';
import { useRunnerState, useTick } from './hooks';
import type { Runner } from './runner';
import { readChartColors, useThemeVersion, type ChartColors } from './theme';

interface Props {
  runner: Runner;
  sim: Simulation;
}

const FONT = '11px "IBM Plex Sans", system-ui, sans-serif';
const FONT_BOLD = '600 12px "IBM Plex Sans", system-ui, sans-serif';
const MARGIN = { left: 54, right: 16, top: 38, bottom: 12 };
const STATUS_LABEL: Record<MessageRecord['status'], string> = {
  'in flight': 'On its way',
  delivered: 'Delivered',
  lost: 'Lost',
  unhandled: 'Ignored: no handler',
  'no receiver': 'Not connected',
};

/** One field's value: the enum name where the field has one; whole numbers (ids, counts) without decimals. */
function fieldValue(record: MessageRecord, i: number): string {
  const value = record.values[i];
  const named = record.type.fields[i].members?.[value];
  if (named !== undefined) return named;
  return Number.isInteger(value) && Math.abs(value) < 1e9 ? String(value) : formatValue(value);
}

/** Field values as text, using enum names where the field has them. */
export function fieldText(record: MessageRecord): string {
  return record.type.fields.map((f, i) => `${f.name} = ${fieldValue(record, i)}`).join(', ');
}

/** Short label for an arrow: the message name plus any named (enum) values it carries. */
function arrowLabel(record: MessageRecord): string {
  const named = record.type.fields.map((f, i) => f.members?.[record.values[i]]).filter((x): x is string => x !== undefined);
  return named.length ? `${record.type.name} · ${named.join(', ')}` : record.type.name;
}

const colorOf = (record: MessageRecord, colors: ChartColors) => (record.type.id < 8 ? colors.series[record.type.id] : colors.muted);

function fit(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let cut = text.length;
  while (cut > 1 && ctx.measureText(`${text.slice(0, cut)}…`).width > width) cut--;
  return `${text.slice(0, cut)}…`;
}

interface Box { x: number; y: number; w: number; h: number }
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function SequenceChart({ runner, sim }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const theme = useThemeVersion();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = readChartColors(canvas);
    const critical = getComputedStyle(canvas).getPropertyValue('--critical').trim();

    const draw = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width < 80 || height < 80) return;
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const lanes = sim.lifelines;
      const laneOf = new Map(lanes.map((path, i) => [path, i]));
      const plotW = width - MARGIN.left - MARGIN.right;
      const plotH = height - MARGIN.top - MARGIN.bottom;
      const laneW = plotW / Math.max(1, lanes.length);
      const xOf = (lane: number) => MARGIN.left + (lane + 0.5) * laneW;
      const span = runner.window * runner.sequenceZoom;
      const tMax = Math.max(sim.time, span);
      const tMin = tMax - span;
      const yOf = (t: number) => MARGIN.top + ((t - tMin) / span) * plotH;
      const now = sim.time;

      // Time grid and labels.
      ctx.font = FONT;
      ctx.lineWidth = 1;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      const ticks = niceTicks(tMin, tMax, Math.max(2, Math.floor(plotH / 44)));
      for (const t of ticks.ticks) {
        const y = Math.round(yOf(t)) + 0.5;
        if (y < MARGIN.top - 1 || y > height - MARGIN.bottom + 1) continue;
        ctx.strokeStyle = colors.grid;
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(width - MARGIN.right, y);
        ctx.stroke();
        ctx.fillStyle = colors.muted;
        ctx.fillText(formatTick(t, ticks.step), MARGIN.left - 8, y);
      }
      ctx.textAlign = 'left';
      ctx.fillText('time', 8, MARGIN.top - 14);

      // Lifelines and their headings.
      ctx.textAlign = 'center';
      lanes.forEach((path, i) => {
        const x = Math.round(xOf(i)) + 0.5;
        ctx.strokeStyle = colors.axis;
        ctx.beginPath();
        ctx.moveTo(x, MARGIN.top - 4);
        ctx.lineTo(x, height - MARGIN.bottom);
        ctx.stroke();
        ctx.font = FONT_BOLD;
        ctx.fillStyle = colors.text;
        ctx.fillText(fit(ctx, path, laneW - 10), x, 14);
      });
      ctx.font = FONT;

      // The present moment, while the chart is still filling up.
      if (now < tMax) {
        const y = Math.round(yOf(now)) + 0.5;
        ctx.strokeStyle = colors.axis;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(width - MARGIN.right, y);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, MARGIN.top - 6, width, plotH + 12);
      ctx.clip();

      const placed: Box[] = [];
      const place = (text: string, x: number, y: number, align: CanvasTextAlign, maxWidth: number, style: string, italic = false): boolean => {
        ctx.font = italic ? `italic ${FONT}` : FONT;
        const shown = fit(ctx, text, maxWidth);
        const w = ctx.measureText(shown).width;
        const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
        const box: Box = { x: left - 2, y: y - 7, w: w + 4, h: 14 };
        if (placed.some((p) => overlaps(p, box))) return false;
        placed.push(box);
        // A patch of surface behind the text keeps it readable where it crosses lines.
        ctx.fillStyle = colors.surface;
        ctx.fillRect(box.x, box.y, box.w, box.h);
        ctx.fillStyle = style;
        ctx.textAlign = align;
        ctx.textBaseline = 'middle';
        ctx.fillText(shown, x, y);
        return true;
      };

      // Messages.
      let hover: MessageRecord | undefined;
      let hoverDistance = 9;
      const geometry = (m: MessageRecord) => {
        const a = laneOf.get(m.from);
        if (a === undefined) return undefined;
        const b = m.to === undefined ? undefined : laneOf.get(m.to);
        const x1 = xOf(a);
        const y1 = yOf(m.sentAt);
        // A message with nowhere to go, or to itself, is drawn as a short stub.
        const stub = b === undefined || b === a;
        const x2 = stub ? x1 + Math.min(46, laneW * 0.4) : xOf(b);
        const y2 = yOf(m.arriveAt);
        return { x1, y1, x2, y2, stub };
      };
      const visible: { m: MessageRecord; g: NonNullable<ReturnType<typeof geometry>> }[] = [];
      for (let i = sim.messages.length - 1; i >= 0; i--) {
        const m = sim.messages[i];
        if (m.sentAt > tMax) continue;
        if (m.arriveAt < tMin && m.sentAt < tMin) {
          if (m.sentAt < tMin - span) break;
          continue;
        }
        const g = geometry(m);
        if (!g) continue;
        visible.push({ m, g });
        const p = pointer.current;
        if (p) {
          const dx = g.x2 - g.x1;
          const dy = g.y2 - g.y1;
          const k = Math.max(0, Math.min(1, ((p.x - g.x1) * dx + (p.y - g.y1) * dy) / (dx * dx + dy * dy || 1)));
          const d = Math.hypot(p.x - (g.x1 + k * dx), p.y - (g.y1 + k * dy));
          if (d < hoverDistance) {
            hoverDistance = d;
            hover = m;
          }
        }
      }

      for (const { m, g } of visible) {
        const color = colorOf(m, colors);
        const emphasised = m === hover;
        // How much of the arrow to draw: all of it once it has arrived, part of it on the way or when lost.
        let reach = 1;
        if (m.status === 'in flight') reach = m.arriveAt > m.sentAt ? Math.max(0, Math.min(1, (now - m.sentAt) / (m.arriveAt - m.sentAt))) : 1;
        else if (m.status === 'lost') reach = 0.6;
        const ex = g.x1 + (g.x2 - g.x1) * reach;
        const ey = g.y1 + (g.y2 - g.y1) * reach;
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = emphasised ? 3 : 2;
        ctx.lineCap = 'round';
        if (g.stub) ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(g.x1, g.y1);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.beginPath();
        ctx.arc(g.x1, g.y1, 2.5, 0, Math.PI * 2);
        ctx.fill();

        if (m.status === 'delivered') {
          const angle = Math.atan2(g.y2 - g.y1, g.x2 - g.x1);
          ctx.beginPath();
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - 9 * Math.cos(angle - 0.42), ey - 9 * Math.sin(angle - 0.42));
          ctx.lineTo(ex - 9 * Math.cos(angle + 0.42), ey - 9 * Math.sin(angle + 0.42));
          ctx.closePath();
          ctx.fill();
        } else if (m.status === 'in flight') {
          ctx.beginPath();
          ctx.arc(ex, ey, 4, 0, Math.PI * 2);
          ctx.fill();
        } else if (m.status === 'lost') {
          ctx.strokeStyle = critical;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(ex - 5, ey - 5);
          ctx.lineTo(ex + 5, ey + 5);
          ctx.moveTo(ex + 5, ey - 5);
          ctx.lineTo(ex - 5, ey + 5);
          ctx.stroke();
        } else {
          // Ignored or not connected: an open circle, nothing took it.
          ctx.fillStyle = colors.surface;
          ctx.beginPath();
          ctx.arc(ex, ey, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }

      // Labels go on after all the arrows so they sit on top of them.
      for (const { m, g } of visible) {
        const reach = m.status === 'lost' ? 0.6 : 1;
        const mx = g.x1 + (g.x2 - g.x1) * reach * 0.5;
        const my = g.y1 + (g.y2 - g.y1) * reach * 0.5 - 9;
        const note = m.status === 'lost' ? ' (lost)' : m.status === 'unhandled' ? ' (ignored)' : m.status === 'no receiver' ? ' (not connected)' : '';
        const room = g.stub ? laneW - 12 : Math.abs(g.x2 - g.x1) - 16;
        const text = arrowLabel(m) + note;
        if (g.stub) place(text, g.x2 + 8, g.y1 + (g.y2 - g.y1) * 0.5, 'left', Math.max(40, laneW * 0.55), colors.muted);
        else if (m.status === 'lost') {
          // Only part of the arrow is drawn, so start the label at the sender rather than centring it.
          const right = g.x2 > g.x1;
          place(text, g.x1 + (right ? 10 : -10), g.y1 - 10, right ? 'left' : 'right', Math.max(40, room), colors.muted);
        } else place(text, mx, my, 'center', Math.max(40, room), colors.muted);
      }

      // Timers running out: a small diamond on the lifeline, named on its left.
      for (let i = sim.timerLog.length - 1; i >= 0; i--) {
        const item = sim.timerLog[i];
        if (item.time < tMin) break;
        const lane = laneOf.get(item.source);
        if (lane === undefined || item.time > tMax) continue;
        const x = xOf(lane);
        const y = yOf(item.time);
        ctx.fillStyle = colors.surface;
        ctx.strokeStyle = colors.muted;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, y - 5);
        ctx.lineTo(x + 5, y);
        ctx.lineTo(x, y + 5);
        ctx.lineTo(x - 5, y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        place(`timer ${item.timer}`, x - 10, y + 10, 'right', laneW * 0.45, colors.muted);
      }

      // Events a device raised with emit: a note beside its lifeline.
      for (let i = sim.events.length - 1; i >= 0; i--) {
        const event = sim.events[i];
        if (event.time < tMin) break;
        const lane = laneOf.get(event.source);
        if (lane === undefined || event.time > tMax) continue;
        const x = xOf(lane);
        const y = yOf(event.time);
        ctx.fillStyle = colors.text;
        ctx.fillRect(x - 3, y - 3, 6, 6);
        place(event.message, x + 9, y + 10, 'left', lane === lanes.length - 1 ? width - x - 14 : laneW * 0.95, colors.text, true);
      }
      ctx.restore();

      // Details of the arrow under the pointer.
      const tip = tipRef.current;
      if (tip) {
        if (hover && pointer.current) {
          const m = hover;
          const lines = [
            `${m.type.name}: ${m.from} to ${m.to ?? 'nowhere'}`,
            `Sent at ${formatValue(m.sentAt)}`,
            m.status === 'lost' ? 'Lost on the way' : m.status === 'in flight' ? `Arrives at ${formatValue(m.arriveAt)}` : m.to === undefined ? STATUS_LABEL[m.status] : `Arrived at ${formatValue(m.arriveAt)} (took ${formatValue(m.arriveAt - m.sentAt)})`,
            ...(m.status === 'unhandled' ? [STATUS_LABEL.unhandled] : []),
            ...m.type.fields.map((f, i) => `${f.name} = ${fieldValue(m, i)}`),
          ];
          tip.replaceChildren(...lines.map((text, i) => {
            const row = document.createElement(i === 0 ? 'strong' : 'span');
            row.textContent = text;
            return row;
          }));
          const flip = pointer.current.x > width * 0.55;
          tip.style.left = flip ? '' : `${pointer.current.x + 14}px`;
          tip.style.right = flip ? `${width - pointer.current.x + 14}px` : '';
          tip.style.top = `${Math.min(pointer.current.y + 10, height - 30 - lines.length * 17)}px`;
          tip.hidden = false;
        } else {
          tip.hidden = true;
        }
      }
    };

    const off = runner.onFrame(draw);
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    const move = (e: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      pointer.current = { x: e.clientX - box.left, y: e.clientY - box.top };
      if (!runner.running) draw();
    };
    const leave = () => {
      pointer.current = null;
      if (!runner.running) draw();
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerleave', leave);
    draw();
    return () => {
      off();
      observer.disconnect();
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, [runner, sim, theme]);

  return (
    <div className="chart-body">
      <canvas
        ref={canvasRef}
        className="sequence-canvas"
        role="img"
        aria-label={`Sequence chart of messages between ${sim.lifelines.join(', ')}. The same messages are listed in the table below.`}
      />
      <div className="chart-tip sequence-tip" ref={tipRef} hidden />
    </div>
  );
}

export function MessagesTab({ runner, sim }: Props) {
  useRunnerState(runner);
  useTick(runner, 200);

  if (sim.lifelines.length === 0) {
    return (
      <div className="empty">
        <p>
          Nothing in this system sends or receives messages. Give a module an <code>outbox</code> and an <code>inbox</code>, send with{' '}
          <code>send Name(field = value) to port</code>, receive with <code>on Name from port then … end</code>, and connect the two ports in the
          system. The TrainControlWalkthrough example shows the pattern.
        </p>
      </div>
    );
  }

  const seen = new Map<number, MessageRecord['type']>();
  for (const m of sim.messages) if (!seen.has(m.type.id)) seen.set(m.type.id, m.type);
  const types = [...seen.values()].sort((a, b) => a.id - b.id);
  const recent = sim.messages.slice(-80).reverse();

  return (
    <div className="messages-tab">
      <section className="chart-card viz-root">
        <header className="chart-head sequence-head">
          <div>
            <h3>Messages between devices</h3>
            <p className="axis-note">Time runs downward. A slanted arrow is a message that took time to arrive.</p>
          </div>
          <div className="sequence-tools">
            <label className="select-label">
              Show the last
              <select id="sequence-span" value={String(runner.sequenceZoom)} onChange={(e) => runner.setSequenceZoom(Number(e.target.value))}>
                {[0.0625, 0.125, 0.25, 0.5, 1].map((zoom) => (
                  <option key={zoom} value={String(zoom)}>
                    {formatInput(+(runner.window * zoom).toPrecision(3))}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="button" onClick={() => runner.nextMessage()} disabled={!!sim.failure || sim.finished} title="Pause, then advance until the next message is sent or arrives">
              Step to next message
            </button>
          </div>
        </header>
        <ul className="legend">
          {types.map((type) => (
            <li key={type.id}>
              <span className="key" style={{ background: type.id < 8 ? `var(--series-${type.id + 1})` : 'var(--text-muted)' }} />
              <span className="legend-label">{type.name}</span>
            </li>
          ))}
          <li><span className="mark-arrow" aria-hidden="true">▶</span><span className="legend-label">delivered</span></li>
          <li><span className="status-mark critical" aria-hidden="true">✕</span><span className="legend-label">lost</span></li>
          <li><span className="mark-open" aria-hidden="true" /><span className="legend-label">ignored or not connected</span></li>
          <li><span className="mark-diamond" aria-hidden="true" /><span className="legend-label">timer ran out</span></li>
          <li><span className="mark-square" aria-hidden="true" /><span className="legend-label">event</span></li>
        </ul>
        <SequenceChart runner={runner} sim={sim} />
      </section>

      <section aria-label="Message log">
        <div className="table-tools">
          <h3 className="section-title">Message log</h3>
          <span className="hint">
            {sim.messageCount === 0 ? 'No messages yet.' : `Latest ${recent.length} of ${sim.messageCount} messages, newest first.`}
          </span>
        </div>
        <div className="table-scroll">
          <table className="values wide">
            <thead>
              <tr>
                <th scope="col" className="num">Sent</th>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">Message</th>
                <th scope="col">Fields</th>
                <th scope="col" className="num">Took</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((m) => (
                <tr key={m.id} className={m.status === 'lost' ? 'row-critical' : undefined}>
                  <td className="num">{formatValue(m.sentAt)}</td>
                  <td>{m.from}</td>
                  <td>{m.to ?? '—'}</td>
                  <td>
                    <span className="key" style={{ background: m.type.id < 8 ? `var(--series-${m.type.id + 1})` : 'var(--text-muted)' }} /> {m.type.name}
                  </td>
                  <td>{fieldText(m)}</td>
                  <td className="num">{m.status === 'delivered' || m.status === 'unhandled' ? formatValue(m.arriveAt - m.sentAt) : ''}</td>
                  <td>
                    {m.status === 'lost' && <span className="status-mark critical" aria-hidden="true">✕ </span>}
                    {STATUS_LABEL[m.status]}
                  </td>
                </tr>
              ))}
              {recent.length === 0 && (
                <tr>
                  <td colSpan={7} className="empty">Messages appear here as they are sent.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
