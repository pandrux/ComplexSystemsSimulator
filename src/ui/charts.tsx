// Live charts drawn on canvas. One time axis per chart, one value axis per
// chart: signals on very different scales belong in separate charts.

import { useEffect, useRef } from 'react';
import type { ResolvedChart, Simulation } from '../engine';
import { formatTick, formatValue, niceTicks } from './format';
import type { Runner } from './runner';
import { readChartColors, useThemeVersion, type ChartColors } from './theme';

interface ChartProps {
  runner: Runner;
  sim: Simulation;
  chart: ResolvedChart;
  onRemove?: (id: string) => void;
}

const FONT = '11px "IBM Plex Sans", system-ui, sans-serif';
const MARGIN = { left: 48, right: 14, top: 10, bottom: 22 };

function prepare(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; width: number; height: number } | undefined {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 40 || height < 40) return undefined;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

/** Pad a data range so lines do not touch the frame, and give flat lines some room. */
function paddedRange(lo: number, hi: number): [number, number] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  if (hi - lo < 1e-12 * Math.max(1, Math.abs(hi))) {
    const pad = Math.abs(hi) > 1e-9 ? Math.abs(hi) * 0.1 : 1;
    return [lo - pad, hi + pad];
  }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

function drawFrame(
  ctx: CanvasRenderingContext2D, colors: ChartColors, width: number, height: number,
  x: [number, number], y: [number, number],
): { px: (v: number) => number; py: (v: number) => number; plotW: number; plotH: number } {
  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const px = (v: number) => MARGIN.left + ((v - x[0]) / (x[1] - x[0])) * plotW;
  const py = (v: number) => MARGIN.top + plotH - ((v - y[0]) / (y[1] - y[0])) * plotH;

  ctx.font = FONT;
  ctx.lineWidth = 1;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  const yt = niceTicks(y[0], y[1], Math.max(2, Math.floor(plotH / 34)));
  for (const v of yt.ticks) {
    const yy = Math.round(py(v)) + 0.5;
    ctx.strokeStyle = colors.grid;
    ctx.beginPath();
    ctx.moveTo(MARGIN.left, yy);
    ctx.lineTo(width - MARGIN.right, yy);
    ctx.stroke();
    ctx.fillStyle = colors.muted;
    ctx.fillText(formatTick(v, yt.step), MARGIN.left - 6, yy);
  }
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  const xt = niceTicks(x[0], x[1], Math.max(2, Math.floor(plotW / 80)));
  for (const v of xt.ticks) {
    const xx = px(v);
    if (xx < MARGIN.left + 8 || xx > width - MARGIN.right - 8) continue;
    ctx.fillStyle = colors.muted;
    ctx.fillText(formatTick(v, xt.step), xx, height - MARGIN.bottom + 6);
  }
  ctx.strokeStyle = colors.axis;
  ctx.beginPath();
  ctx.moveTo(MARGIN.left, Math.round(MARGIN.top + plotH) + 0.5);
  ctx.lineTo(width - MARGIN.right, Math.round(MARGIN.top + plotH) + 0.5);
  ctx.stroke();
  return { px, py, plotW, plotH };
}

function endDot(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, surface: string): void {
  ctx.beginPath();
  ctx.arc(x, y, 6, 0, Math.PI * 2);
  ctx.fillStyle = surface;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, 4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

// ------------------------------------------------------------------ time chart

export function TimeChart({ runner, sim, chart, onRemove }: ChartProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tipTimeRef = useRef<HTMLSpanElement>(null);
  const legendValues = useRef<(HTMLSpanElement | null)[]>([]);
  const tipValues = useRef<(HTMLSpanElement | null)[]>([]);
  const pointer = useRef<number | null>(null);
  const theme = useThemeVersion();
  const unit = sharedUnit(chart);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = readChartColors(canvas);
    let lastLegend = 0;

    const draw = () => {
      const prepared = prepare(canvas);
      if (!prepared) return;
      const { ctx, width, height } = prepared;
      const rec = sim.recorder;
      const window = runner.window;
      const xMin = Math.max(0, sim.time - window);
      const x: [number, number] = [xMin, xMin + window];
      const start = Math.max(0, rec.indexAtOrAfter(xMin) - 1);

      let lo = Infinity;
      let hi = -Infinity;
      for (const s of chart.series) {
        for (let i = start; i < rec.count; i++) {
          const v = rec.valueAt(s.slot, i);
          if (v === v && v !== Infinity && v !== -Infinity) {
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
      }
      const y = paddedRange(lo, hi);
      const { px, py, plotW, plotH } = drawFrame(ctx, colors, width, height, x, y);

      ctx.save();
      ctx.beginPath();
      ctx.rect(MARGIN.left, MARGIN.top - 6, plotW + 8, plotH + 12);
      ctx.clip();
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const ends: { x: number; y: number; color: string }[] = [];
      chart.series.forEach((s, k) => {
        const color = colors.series[k % colors.series.length];
        ctx.strokeStyle = color;
        ctx.beginPath();
        let pen = false;
        let ex = NaN;
        let ey = NaN;
        for (let i = start; i < rec.count; i++) {
          const v = rec.valueAt(s.slot, i);
          if (v !== v || v === Infinity || v === -Infinity) {
            pen = false;
            continue;
          }
          ex = px(rec.timeAt(i));
          ey = py(v);
          if (pen) ctx.lineTo(ex, ey);
          else ctx.moveTo(ex, ey);
          pen = true;
        }
        ctx.stroke();
        if (ex === ex) ends.push({ x: ex, y: ey, color });
      });
      for (const e of ends) endDot(ctx, e.x, e.y, e.color, colors.surface);
      ctx.restore();

      // Crosshair: snaps to the nearest recorded sample and reads out every series there.
      const tip = tipRef.current;
      let shown = false;
      if (pointer.current !== null && rec.count > 0 && tip) {
        const t = x[0] + ((pointer.current - MARGIN.left) / plotW) * (x[1] - x[0]);
        let i = Math.min(rec.count - 1, rec.indexAtOrAfter(t));
        if (i > 0 && Math.abs(rec.timeAt(i - 1) - t) < Math.abs(rec.timeAt(i) - t)) i--;
        const ti = rec.timeAt(i);
        if (ti >= x[0] && ti <= x[1]) {
          const cx = Math.round(px(ti)) + 0.5;
          ctx.strokeStyle = colors.axis;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cx, MARGIN.top);
          ctx.lineTo(cx, MARGIN.top + plotH);
          ctx.stroke();
          chart.series.forEach((s, k) => {
            const v = rec.valueAt(s.slot, i);
            if (v === v) endDot(ctx, cx, py(v), colors.series[k % colors.series.length], colors.surface);
            const el = tipValues.current[k];
            if (el) el.textContent = formatValue(v);
          });
          if (tipTimeRef.current) tipTimeRef.current.textContent = `t = ${formatValue(ti)}`;
          const flip = cx > width * 0.6;
          tip.style.left = flip ? '' : `${cx + 12}px`;
          tip.style.right = flip ? `${width - cx + 12}px` : '';
          shown = true;
        }
      }
      if (tip) tip.hidden = !shown;

      const now = performance.now();
      if (now - lastLegend > 120 || !runner.running) {
        lastLegend = now;
        chart.series.forEach((s, k) => {
          const el = legendValues.current[k];
          if (el) el.textContent = formatValue(sim.read(s.slot));
        });
      }
    };

    const off = runner.onFrame(draw);
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    const move = (e: PointerEvent) => {
      pointer.current = e.clientX - canvas.getBoundingClientRect().left;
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
  }, [runner, sim, chart, theme]);

  return (
    <section className="chart-card viz-root">
      <header className="chart-head">
        <h3>
          {chart.title}
          {unit && <span className="unit"> ({unit})</span>}
        </h3>
        <ul className="legend">
          {chart.series.map((s, k) => (
            <li key={s.id + k} title={s.id}>
              <span className="key" style={{ background: `var(--series-${(k % 8) + 1})` }} />
              <span className="legend-label">{s.label}</span>
              <span className="legend-value" ref={(el) => { legendValues.current[k] = el; }} />
              {!unit && s.unit && <span className="unit">{s.unit}</span>}
              {onRemove && (
                <button type="button" className="icon-button small" onClick={() => onRemove(s.id)} aria-label={`Stop plotting ${s.label}`} title="Stop plotting">
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>
      </header>
      <div className="chart-body">
        <canvas ref={canvasRef} className="chart-canvas" role="img" aria-label={`${chart.title}: ${chart.series.map((s) => s.label).join(', ')} over time`} />
        <div className="chart-tip" ref={tipRef} hidden>
          <span className="tip-time" ref={tipTimeRef} />
          {chart.series.map((s, k) => (
            <div className="tip-row" key={s.id + k}>
              <span className="key" style={{ background: `var(--series-${(k % 8) + 1})` }} />
              <strong ref={(el) => { tipValues.current[k] = el; }} />
              <span>{s.label}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function sharedUnit(chart: ResolvedChart): string | undefined {
  const first = chart.series[0]?.unit;
  return first && chart.series.every((s) => s.unit === first) ? first : undefined;
}

// ----------------------------------------------------------------- phase chart

/** One signal against another, tracing the path the system takes. */
export function PhaseChart({ runner, sim, chart }: ChartProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const theme = useThemeVersion();
  const [sx, sy] = chart.series;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const colors = readChartColors(canvas);

    const draw = () => {
      const prepared = prepare(canvas);
      if (!prepared) return;
      const { ctx, width, height } = prepared;
      const rec = sim.recorder;
      const start = Math.max(0, rec.indexAtOrAfter(Math.max(0, sim.time - runner.window)));
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = start; i < rec.count; i++) {
        const a = rec.valueAt(sx.slot, i);
        const b = rec.valueAt(sy.slot, i);
        if (a - a !== 0 || b - b !== 0) continue;
        if (a < x0) x0 = a;
        if (a > x1) x1 = a;
        if (b < y0) y0 = b;
        if (b > y1) y1 = b;
      }
      const { px, py, plotW, plotH } = drawFrame(ctx, colors, width, height, paddedRange(x0, x1), paddedRange(y0, y1));

      ctx.save();
      ctx.beginPath();
      ctx.rect(MARGIN.left, MARGIN.top - 6, plotW + 8, plotH + 12);
      ctx.clip();
      ctx.strokeStyle = colors.series[0];
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      let pen = false;
      let ex = NaN, ey = NaN;
      let near = -1;
      let nearDist = 24 * 24;
      for (let i = start; i < rec.count; i++) {
        const a = rec.valueAt(sx.slot, i);
        const b = rec.valueAt(sy.slot, i);
        if (a - a !== 0 || b - b !== 0) {
          pen = false;
          continue;
        }
        ex = px(a);
        ey = py(b);
        if (pen) ctx.lineTo(ex, ey);
        else ctx.moveTo(ex, ey);
        pen = true;
        if (pointer.current) {
          const d = (ex - pointer.current.x) ** 2 + (ey - pointer.current.y) ** 2;
          if (d < nearDist) {
            nearDist = d;
            near = i;
          }
        }
      }
      ctx.stroke();
      if (ex === ex) endDot(ctx, ex, ey, colors.series[0], colors.surface);
      const tip = tipRef.current;
      if (near >= 0 && tip) {
        const a = rec.valueAt(sx.slot, near);
        const b = rec.valueAt(sy.slot, near);
        endDot(ctx, px(a), py(b), colors.text, colors.surface);
        tip.textContent = `t = ${formatValue(rec.timeAt(near))} · ${sx.label} ${formatValue(a)} · ${sy.label} ${formatValue(b)}`;
      }
      ctx.restore();
      if (tip) tip.hidden = near < 0;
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
  }, [runner, sim, chart, sx, sy, theme]);

  return (
    <section className="chart-card viz-root phase">
      <header className="chart-head">
        <h3>{chart.title}</h3>
        <p className="axis-note">
          Across: {sx.label}
          {sx.unit ? ` (${sx.unit})` : ''} · Up: {sy.label}
          {sy.unit ? ` (${sy.unit})` : ''}
        </p>
      </header>
      <div className="chart-body">
        <canvas ref={canvasRef} className="chart-canvas tall" role="img" aria-label={`${chart.title}: ${sy.label} against ${sx.label}`} />
        <div className="chart-tip phase-tip" ref={tipRef} hidden />
      </div>
    </section>
  );
}
