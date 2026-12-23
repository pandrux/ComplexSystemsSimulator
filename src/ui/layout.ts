// Left-to-right layered layout for a system's wiring diagram.

import type { GraphEdge, GraphNode, ScopeGraph } from '../engine';

export interface Placed {
  node: GraphNode;
  x: number;
  y: number;
  w: number;
  h: number;
  compact: boolean;
}

export const NODE_W = 172;
export const HEADER_H = 42;
export const PORT_H = 20;
export const PILL_H = 30;
const COLUMN_GAP = 76;
const ROW_GAP = 26;

export function nodeSize(node: GraphNode): { w: number; h: number; compact: boolean } {
  if (node.kind === 'in' || node.kind === 'out' || node.kind === 'expr') {
    const text = node.kind === 'expr' ? shorten(node.text ?? '', 22) : node.id;
    return { w: Math.max(74, Math.min(190, 30 + text.length * 7)), h: PILL_H, compact: true };
  }
  const rows = Math.max(node.inputs.length, node.outputs.length, 1);
  return { w: NODE_W, h: HEADER_H + rows * PORT_H + 8, compact: false };
}

export function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface Layout {
  nodes: Map<string, Placed>;
  width: number;
  height: number;
  /** Edges that run against the left-to-right flow (feedback). */
  back: Set<GraphEdge>;
}

export function layoutGraph(graph: ScopeGraph): Layout {
  const ids = graph.nodes.map((n) => n.id);
  const index = new Map(ids.map((id, i) => [id, i]));
  const out: GraphEdge[][] = ids.map(() => []);
  for (const e of graph.edges) {
    const from = index.get(e.from.node);
    if (from !== undefined && index.has(e.to.node)) out[from].push(e);
  }

  // Feedback edges are drawn against the flow and ignored for ranking. Whenever a
  // loop is found, the edge chosen is one that passes through a state (a
  // "delayed" edge) if the loop has one, since that is where the loop really closes.
  const back = new Set<GraphEdge>();
  const hasIncoming = new Set(graph.edges.map((e) => e.to.node));
  const roots = [...ids.keys()].filter((i) => !hasIncoming.has(ids[i]));
  const findLoop = (): GraphEdge[] | undefined => {
    const state = new Uint8Array(ids.length);
    const path: GraphEdge[] = [];
    const visit = (i: number): GraphEdge[] | undefined => {
      state[i] = 1;
      for (const e of out[i]) {
        if (back.has(e)) continue;
        const j = index.get(e.to.node)!;
        if (state[j] === 1) {
          const from = path.findIndex((p) => p.from.node === ids[j]);
          return [...(from >= 0 ? path.slice(from) : []), e];
        }
        if (state[j] === 0) {
          path.push(e);
          const found = visit(j);
          if (found) return found;
          path.pop();
        }
      }
      state[i] = 2;
      return undefined;
    };
    for (const i of [...roots, ...ids.keys()]) {
      if (state[i] !== 0) continue;
      const found = visit(i);
      if (found) return found;
    }
    return undefined;
  };
  for (let guard = 0; guard <= graph.edges.length; guard++) {
    const loop = findLoop();
    if (!loop) break;
    const delayed = loop.filter((e) => e.delayed);
    back.add(delayed.length ? delayed[delayed.length - 1] : loop[loop.length - 1]);
  }

  const rank = new Array<number>(ids.length).fill(0);
  for (let pass = 0; pass < ids.length; pass++) {
    let changed = false;
    for (const e of graph.edges) {
      if (back.has(e)) continue;
      const a = index.get(e.from.node);
      const b = index.get(e.to.node);
      if (a === undefined || b === undefined) continue;
      if (rank[b] < rank[a] + 1) {
        rank[b] = rank[a] + 1;
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Pull each block as close to what it feeds as the wiring allows, so a source
  // used late in the chain sits next to its consumer instead of far to the left.
  const byRankDesc = [...ids.keys()].sort((a, b) => rank[b] - rank[a]);
  for (const i of byRankDesc) {
    const next = out[i].filter((e) => !back.has(e)).map((e) => rank[index.get(e.to.node)!]);
    if (next.length) rank[i] = Math.max(rank[i], Math.min(...next) - 1);
  }
  const maxRank = Math.max(0, ...rank);
  graph.nodes.forEach((n, i) => {
    if (n.kind === 'out') rank[i] = Math.max(rank[i], maxRank);
  });

  const columns: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  ids.forEach((_, i) => columns[rank[i]].push(i));

  // Order each column by the average position of what feeds it, to cut crossings.
  const position = new Array<number>(ids.length).fill(0);
  columns.forEach((col) => col.forEach((i, k) => { position[i] = k; }));
  for (let sweep = 0; sweep < 3; sweep++) {
    for (const col of columns) {
      const score = new Map<number, number>();
      for (const i of col) {
        const feeders = graph.edges
          .filter((e) => !back.has(e) && e.to.node === ids[i])
          .map((e) => position[index.get(e.from.node)!]);
        score.set(i, feeders.length ? feeders.reduce((a, b) => a + b, 0) / feeders.length : position[i]);
      }
      col.sort((a, b) => score.get(a)! - score.get(b)! || a - b);
      col.forEach((i, k) => { position[i] = k; });
    }
  }

  const sizes = graph.nodes.map(nodeSize);
  const colWidth = columns.map((col) => Math.max(0, ...col.map((i) => sizes[i].w)));
  const colHeight = columns.map((col) => col.reduce((sum, i) => sum + sizes[i].h, 0) + ROW_GAP * Math.max(0, col.length - 1));
  const tallest = Math.max(0, ...colHeight);

  const nodes = new Map<string, Placed>();
  let x = 16;
  columns.forEach((col, c) => {
    let y = 16 + (tallest - colHeight[c]) / 2;
    for (const i of col) {
      const size = sizes[i];
      nodes.set(ids[i], { node: graph.nodes[i], x: x + (colWidth[c] - size.w) / 2, y, ...size });
      y += size.h + ROW_GAP;
    }
    x += colWidth[c] + COLUMN_GAP;
  });
  return { nodes, width: x - COLUMN_GAP + 16, height: tallest + 32, back };
}

export function inputAnchor(p: Placed, port: string): { x: number; y: number } {
  if (p.compact) return { x: p.x, y: p.y + p.h / 2 };
  const k = Math.max(0, p.node.inputs.findIndex((i) => i.name === port));
  return { x: p.x, y: p.y + HEADER_H + k * PORT_H + PORT_H / 2 };
}

export function outputAnchor(p: Placed, port: string): { x: number; y: number } {
  if (p.compact) return { x: p.x + p.w, y: p.y + p.h / 2 };
  const k = Math.max(0, p.node.outputs.findIndex((o) => o.name === port));
  return { x: p.x + p.w, y: p.y + HEADER_H + k * PORT_H + PORT_H / 2 };
}
