// Flattens a system definition into module instances ("leaves"), wires their
// ports, compiles each instance to closures and works out the evaluation order.

import type { ConnectStmt, Decl, Definition, Diagnostic, Expr, ModuleDef, Span, SystemDef, UseStmt } from './ast';
import { analyzeModule, suggest, type ModuleInfo, type Types } from './analyze';
import { compileBlock, compileExpr, compileStatements, sequence, type CompileEnv, type Num, type StatementEnv } from './compile';
import { DelayLine, type MsgType } from './memory';
import {
  Simulation, type GraphEdge, type GraphNode, type GraphPort, type Leaf, type LeafKind,
  type Link, type ResolvedChart, type Route, type ScopeGraph, type SignalRef, type SimSettings, type Tunable,
} from './simulation';

export interface BuildResult {
  sim?: Simulation;
  diagnostics: Diagnostic[];
}

/** A "with name = expr" setting, evaluated in the system where it was written. */
interface Bound {
  expr: Expr;
  scope: SysScope;
  span: Span;
}

interface SysScope {
  def: SystemDef;
  path: string;
  params: Map<string, number>;
  paramDecls: Map<string, Decl>;
  children: Map<string, Leaf | SysScope>;
  inputs: Map<string, Leaf>;
  outputs: Map<string, Leaf>;
  exprs: Leaf[];
  edges: ScopeEdge[];
}

/** A diagram edge plus the signal it carries, so its timing can be worked out once wiring is complete. */
interface ScopeEdge extends GraphEdge {
  srcLeaf?: Leaf;
  srcSlot?: number;
}

/** One end of a message connection: a port of an instance, or a pass-through port of a system. */
interface MessageEnd {
  key: string;
  node: string;
  port: string;
}

interface Endpoint {
  leaf: Leaf;
  slot: number;
  node: string;
  port: string;
}

const withArticle = (kind: string) => (/^[aeiou]/.test(kind) ? `an ${kind}` : `a ${kind}`);
const isScope = (x: Leaf | SysScope): x is SysScope => (x as SysScope).children !== undefined;
const join = (path: string, name: string) => (path ? `${path}.${name}` : name);
const SYNTH_OUTPUT = '=';
const MAX_CHART_SERIES = 8;
const MAX_INSTANCES = 5000;

const infoCache = new WeakMap<ModuleDef, ModuleInfo>();
function moduleInfo(def: ModuleDef, types: Types): ModuleInfo {
  let info = infoCache.get(def);
  if (!info || info.types !== types) {
    info = analyzeModule(def, types);
    infoCache.set(def, info);
  }
  return info;
}

/** Pass-through used for a system's own inputs. */
function portModule(name: string, decl: Decl): ModuleDef {
  const span = decl.span;
  return {
    type: 'module', name, span, nameSpan: span, text: `input ${name}`, ports: [], timers: [], handlers: [],
    decls: [
      { kind: 'input', name: 'in', span, unit: decl.unit, doc: decl.doc, min: decl.min, max: decl.max },
      { kind: 'output', name: 'out', span, unit: decl.unit, doc: decl.doc },
    ],
    body: [{ type: 'assign', target: 'out', value: { type: 'ref', path: ['in'], span }, span }],
  };
}

/**
 * Build a runnable simulation of one system. `broken` names definitions whose
 * text has syntax errors; using one of them is reported instead of running a
 * half-understood model.
 */
export function buildSimulation(defs: Map<string, Definition>, systemName: string, broken: ReadonlySet<string> = new Set()): BuildResult {
  const builder = new Builder(defs, broken);
  const sim = builder.build(systemName);
  return { sim, diagnostics: builder.diagnostics };
}

class Builder {
  diagnostics: Diagnostic[] = [];
  private nextSlot = 0;
  private leaves: Leaf[] = [];
  /** Work that needs the simulation's memory, run in creation order once it exists. */
  private tasks: ((sim: Simulation) => void)[] = [];
  private exprCount = 0;
  private tooBig = false;
  private types: Types;
  private msgTypes = new Map<string, MsgType>();
  /** Message connections: from one end to the ends it feeds. */
  private msgEdges = new Map<string, { to: string; link?: Link }[]>();
  private msgInboxes = new Map<string, { leaf: Leaf; inbox: number }>();

  constructor(private defs: Map<string, Definition>, private broken: ReadonlySet<string>) {
    const messages = new Map();
    const enums = new Map();
    for (const def of defs.values()) {
      if (def.type === 'message') messages.set(def.name, def);
      else if (def.type === 'enum') enums.set(def.name, def);
    }
    this.types = { messages, enums };
    for (const def of messages.values()) {
      this.msgTypes.set(def.name, {
        id: this.msgTypes.size,
        name: def.name,
        fields: def.fields.map((f: { name: string; enumName?: string }) => ({ name: f.name, members: f.enumName ? enums.get(f.enumName)?.members : undefined })),
      });
    }
  }

  /** Value of an enum constant such as Aspect.Stop. */
  private constOf = (path: string[]): number | undefined => {
    if (path.length !== 2) return undefined;
    const index = this.types.enums.get(path[0])?.members.indexOf(path[1]) ?? -1;
    return index >= 0 ? index : undefined;
  };

  private error(message: string, span: Span, def: string): void {
    this.diagnostics.push({ severity: 'error', message, span, def });
  }
  private warn(message: string, span: Span, def: string): void {
    this.diagnostics.push({ severity: 'warning', message, span, def });
  }
  private get failed(): boolean {
    return this.diagnostics.some((d) => d.severity === 'error');
  }

  build(systemName: string): Simulation | undefined {
    const def = this.defs.get(systemName);
    if (!def || def.type !== 'system') {
      this.diagnostics.push({
        severity: 'error', message: `There is no system named "${systemName}".`,
        span: { line: 1, col: 1, offset: 0, length: 1 }, def: systemName,
      });
      return undefined;
    }
    if (this.broken.has(def.name)) {
      this.error(`System "${def.name}" has syntax errors. Fix them to run it.`, def.nameSpan, def.name);
      return undefined;
    }
    const root = this.instantiateSystem(def, '', new Map(), [def.name]);
    if (this.failed) return undefined;
    for (const leaf of this.leaves) {
      leaf.routes = leaf.info.outboxes.map((_, k) => {
        const routes: Route[] = [];
        this.routesFrom(`o:${leaf.index}:${k}`, [], new Set(), routes);
        return routes;
      });
    }

    const settings: SimSettings = {
      timestep: def.settings.timestep ?? 0.01,
      method: def.settings.method ?? 'euler',
      speed: def.settings.speed ?? 1,
      seed: def.settings.seed ?? 1,
      stopAt: def.settings.stopAt,
      window: def.settings.window ?? (def.settings.stopAt ?? 30 * (def.settings.speed ?? 1)),
    };
    const sim = new Simulation(def.name, settings, this.nextSlot);
    sim.leaves = this.leaves;
    sim.msgTypes = this.msgTypes;
    sim.lifelines = this.leaves.filter((l) => l.kind === 'module' && (l.info.inboxes.length > 0 || l.info.outboxes.length > 0)).map((l) => l.path);
    for (const task of this.tasks) task(sim);
    if (this.failed) return undefined;

    this.order(sim, def);
    this.collectGraphs(sim, root);
    this.collectSignals(sim, root);
    this.resolveCharts(sim, root);
    if (this.failed) return undefined;
    sim.finalize();
    for (const t of sim.tunables) this.resolveRange(t);
    return sim;
  }

  // ---------------------------------------------------------------- instances

  private makeLeaf(info: ModuleInfo, path: string, name: string, kind: LeafKind, typeName: string): Leaf {
    const leaf: Leaf = {
      path, name, kind, typeName, info, base: this.nextSlot,
      sources: new Array(info.inputs.length).fill(undefined),
      sourceSlots: new Array(info.inputs.length).fill(undefined),
      delays: Array.from({ length: info.delayCount }, () => new DelayLine()),
      run: () => {}, stageRuns: [],
      index: this.leaves.length,
      routes: info.outboxes.map(() => []),
      onMessage: info.inboxes.map(() => new Map()),
      onAny: info.inboxes.map(() => undefined),
      onTimer: info.timers.map(() => undefined),
      onStart: undefined,
    };
    info.inboxes.forEach((_, k) => this.msgInboxes.set(`i:${leaf.index}:${k}`, { leaf, inbox: k }));
    this.nextSlot += info.size;
    this.leaves.push(leaf);
    if (this.leaves.length > MAX_INSTANCES && !this.tooBig) {
      this.tooBig = true;
      this.error(`This system expands to more than ${MAX_INSTANCES} module instances.`, info.def.span, typeName);
    }
    return leaf;
  }

  /** Environment for defaults and "with" settings: numbers and the params visible there. */
  private constEnv(sim: Simulation, slots: ReadonlyMap<string, number>, defName: string, what: string): CompileEnv {
    return {
      mem: sim.mem,
      slotOf: (name) => slots.get(name),
      constOf: this.constOf,
      error: (message, span) => {
        const hint = message.startsWith('Unknown name') ? ` ${what} can only use numbers and params.` : '';
        this.error(message + hint, span, defName);
      },
    };
  }

  private boundValue(sim: Simulation, bound: Bound): Num {
    return compileExpr(bound.expr, this.constEnv(sim, bound.scope.params, bound.scope.def.name, 'A "with" setting'));
  }

  private instantiateSystem(def: SystemDef, path: string, bindings: Map<string, Bound>, stack: string[]): SysScope {
    const scope: SysScope = {
      def, path, params: new Map(), paramDecls: new Map(), children: new Map(),
      inputs: new Map(), outputs: new Map(), exprs: [], edges: [],
    };
    const taken = new Map<string, string>();
    const claim = (name: string, what: string, span: Span): boolean => {
      const existing = taken.get(name);
      if (existing) {
        this.error(`"${name}" is already used for ${existing} in system "${def.name}". Names must be unique inside a system.`, span, def.name);
        return false;
      }
      taken.set(name, what);
      return true;
    };

    // Params and inputs of the system itself.
    for (const decl of def.decls) {
      if (decl.kind === 'param') {
        if (!claim(decl.name, 'a param', decl.span)) continue;
        const slot = this.nextSlot++;
        const visible = new Map(scope.params);
        scope.params.set(decl.name, slot);
        scope.paramDecls.set(decl.name, decl);
        const bound = bindings.get(decl.name);
        this.tasks.push((sim) => {
          const env = this.constEnv(sim, visible, def.name, `The default of "${decl.name}"`);
          sim.tunables.push({
            id: join(path, decl.name), owner: path, name: decl.name, kind: 'param', slot,
            compute: bound ? this.boundValue(sim, bound) : decl.init ? compileExpr(decl.init, env) : () => 0,
            unit: decl.unit, doc: decl.doc,
            ...this.rangeOf(decl, env),
          });
        });
      } else if (decl.kind === 'input') {
        if (!claim(decl.name, 'an input', decl.span)) continue;
        const info = moduleInfo(portModule(decl.name, decl), this.types);
        const leaf = this.makeLeaf(info, join(path, decl.name), decl.name, 'in', 'input');
        scope.inputs.set(decl.name, leaf);
        const bound = bindings.get(decl.name);
        this.tasks.push((sim) => {
          const env = this.constEnv(sim, scope.params, def.name, `The default of "${decl.name}"`);
          const slot = leaf.base + info.inputs[0].offset;
          if (leaf.sources[0] === undefined) {
            sim.tunables.push({
              id: join(path, decl.name), owner: path, name: decl.name, kind: 'input', slot,
              compute: bound ? this.boundValue(sim, bound) : decl.init ? compileExpr(decl.init, env) : () => 0,
              unit: decl.unit, doc: decl.doc,
              ...this.rangeOf(decl, env),
            });
          }
          this.compileLeaf(sim, leaf);
        });
      }
    }
    for (const port of def.ports) claim(port.name, port.kind === 'inbox' ? 'an inbox' : 'an outbox', port.span);
    for (const [name, bound] of bindings) {
      if (!scope.params.has(name) && !scope.inputs.has(name)) {
        const names = [...scope.params.keys(), ...scope.inputs.keys()];
        this.error(
          `System "${def.name}" has no param or input named "${name}".${suggest(name, names)}${names.length ? ` It has: ${names.join(', ')}.` : ''}`,
          bound.span, bound.scope.def.name,
        );
      }
    }

    // Instances.
    for (const use of def.uses) {
      if (!claim(use.instName, 'an instance', use.span)) continue;
      const target = this.defs.get(use.defName);
      if (!target) {
        this.error(`There is no module or system named "${use.defName}".${suggest(use.defName, this.defs.keys())}`, use.defSpan, def.name);
        continue;
      }
      if (target.type === 'message' || target.type === 'enum') {
        this.error(`"${target.name}" is ${target.type === 'message' ? 'a message' : 'an enum'}, not a module or system, so it cannot be used as an instance.`, use.defSpan, def.name);
        continue;
      }
      if (this.broken.has(target.name)) {
        this.error(`"${target.name}" has syntax errors; fix them to use it here.`, use.defSpan, def.name);
        continue;
      }
      const args = new Map<string, Bound>();
      for (const arg of use.args) {
        if (args.has(arg.name)) this.error(`"${arg.name}" is set twice.`, arg.span, def.name);
        args.set(arg.name, { expr: arg.value, scope, span: arg.span });
      }
      if (target.type === 'system') {
        if (stack.includes(target.name)) {
          this.error(`System "${target.name}" would contain itself (${[...stack, target.name].join(' -> ')}).`, use.defSpan, def.name);
          continue;
        }
        if (this.tooBig) continue;
        const before = this.diagnostics.length;
        const child = this.instantiateSystem(target, join(path, use.instName), args, [...stack, target.name]);
        scope.children.set(use.instName, child);
        this.noteInnerErrors(before, target.name, use, def.name);
      } else {
        const child = this.instantiateModule(target, use, args, scope);
        if (child) scope.children.set(use.instName, child);
      }
    }

    // Outputs of the system itself.
    for (const decl of def.decls) {
      if (decl.kind !== 'output' || !decl.init) continue;
      if (!claim(decl.name, 'an output', decl.span)) continue;
      const leaf = this.makeExprLeaf(scope, decl.init, decl.name, 'out', decl);
      if (leaf) scope.outputs.set(decl.name, leaf);
    }

    // Connections.
    const driven = new Set<string>();
    for (const conn of def.connects) {
      if (this.connectMessages(scope, conn)) continue;
      if (conn.props.length > 0) {
        this.error('"with" settings (delay, jitter, loss) describe a message link and only apply when an outbox is connected to an inbox.', conn.props[0].span, def.name);
      }
      const target = this.resolveTarget(scope, conn.to.path, conn.to.span);
      if (!target) continue;
      const key = `${target.leaf.path}#${target.index}`;
      if (driven.has(key)) {
        this.error(`"${conn.to.path.join('.')}" is already connected. An input can only have one source; combine signals with an expression such as "connect a.out + b.out -> ${conn.to.path.join('.')}".`, conn.to.span, def.name);
        continue;
      }
      let source = conn.from.type === 'ref' ? this.resolveSource(scope, conn.from.path, conn.from.span, false) : undefined;
      if (!source) {
        const leaf = this.makeExprLeaf(scope, conn.from, `~${++this.exprCount}`, 'expr');
        if (!leaf) continue;
        scope.exprs.push(leaf);
        source = { leaf, slot: leaf.base + leaf.info.outputs[0].offset, node: leaf.name, port: SYNTH_OUTPUT };
      }
      driven.add(key);
      target.leaf.sources[target.index] = source.leaf;
      target.leaf.sourceSlots[target.index] = source.slot;
      scope.edges.push({ from: { node: source.node, port: source.port }, to: { node: target.node, port: target.port }, delayed: false, srcLeaf: source.leaf, srcSlot: source.slot });
    }
    return scope;
  }

  /**
   * True when the signal in `slot` of `leaf` cannot change within a step in
   * response to anything else: it is a state, or is computed from states alone.
   * Pass-through plumbing (system ports, expressions) is looked through.
   */
  private isDelayed(leaf: Leaf, slot: number, seen = new Set<Leaf>()): boolean {
    const out = leaf.info.outputs.find((o) => leaf.base + o.offset === slot);
    if (!out) return true;
    const stage = leaf.info.outputStage.get(out.name);
    if (stage === undefined) return true;
    const inputs = leaf.info.stages[stage].inputs;
    if (inputs.length === 0) return true;
    if (leaf.kind === 'module' || seen.has(leaf)) return false;
    seen.add(leaf);
    return inputs.every((name) => {
      const k = leaf.info.inputs.findIndex((i) => i.name === name);
      const src = leaf.sources[k];
      return src === undefined || this.isDelayed(src, leaf.sourceSlots[k]!, seen);
    });
  }

  // ------------------------------------------------------ message connections

  private messageSource(scope: SysScope, path: string[]): MessageEnd | undefined {
    if (path.length === 1) {
      return scope.def.ports.some((p) => p.kind === 'inbox' && p.name === path[0])
        ? { key: `s:${scope.path}:${path[0]}`, node: path[0], port: 'out' }
        : undefined;
    }
    if (path.length !== 2) return undefined;
    const child = scope.children.get(path[0]);
    if (!child) return undefined;
    if (isScope(child)) {
      return child.def.ports.some((p) => p.kind === 'outbox' && p.name === path[1])
        ? { key: `s:${child.path}:${path[1]}`, node: path[0], port: path[1] }
        : undefined;
    }
    const k = child.info.outboxes.findIndex((o) => o.name === path[1]);
    return k >= 0 ? { key: `o:${child.index}:${k}`, node: path[0], port: path[1] } : undefined;
  }

  private messageTarget(scope: SysScope, path: string[]): MessageEnd | undefined {
    if (path.length === 1) {
      return scope.def.ports.some((p) => p.kind === 'outbox' && p.name === path[0])
        ? { key: `s:${scope.path}:${path[0]}`, node: path[0], port: 'in' }
        : undefined;
    }
    if (path.length !== 2) return undefined;
    const child = scope.children.get(path[0]);
    if (!child) return undefined;
    if (isScope(child)) {
      return child.def.ports.some((p) => p.kind === 'inbox' && p.name === path[1])
        ? { key: `s:${child.path}:${path[1]}`, node: path[0], port: path[1] }
        : undefined;
    }
    const k = child.info.inboxes.findIndex((o) => o.name === path[1]);
    return k >= 0 ? { key: `i:${child.index}:${k}`, node: path[0], port: path[1] } : undefined;
  }

  /** Handles a connection between message ports. Returns false when the connection is about signals. */
  private connectMessages(scope: SysScope, conn: ConnectStmt): boolean {
    const def = scope.def;
    const from = conn.from.type === 'ref' ? this.messageSource(scope, conn.from.path) : undefined;
    const to = this.messageTarget(scope, conn.to.path);
    if (!from && !to) {
      // Catch the common slip of wiring message ports the wrong way round.
      const backwards = conn.from.type === 'ref' && this.messageTarget(scope, conn.from.path) && this.messageSource(scope, conn.to.path);
      if (!backwards) return false;
      this.error(`This connection runs backwards: messages leave an outbox and arrive at an inbox. Write "connect ${conn.to.path.join('.')} -> ${(conn.from as { path: string[] }).path.join('.')}".`, conn.span, def.name);
      return true;
    }
    const toText = conn.to.path.join('.');
    if (!from) {
      this.error(`"${toText}" receives messages, so it must be fed from an outbox (for example "connect sender.outbox -> ${toText}"), not from a signal.`, conn.from.span, def.name);
      return true;
    }
    if (!to) {
      this.error(`"${(conn.from as { path: string[] }).path.join('.')}" sends messages, so it must be connected to an inbox, not to "${toText}".`, conn.to.span, def.name);
      return true;
    }
    let link: Link | undefined;
    if (conn.props.length > 0) {
      link = {};
      const made = link;
      const seen = new Set<string>();
      for (const prop of conn.props) {
        if (prop.name !== 'delay' && prop.name !== 'jitter' && prop.name !== 'loss') {
          this.error(`A message link has no setting named "${prop.name}". It can have delay (time in transit), jitter (extra random delay, up to this much) and loss (share of messages lost, 0 to 1).`, prop.span, def.name);
          continue;
        }
        if (seen.has(prop.name)) this.error(`"${prop.name}" is set twice.`, prop.span, def.name);
        seen.add(prop.name);
        const name = prop.name;
        this.tasks.push((sim) => {
          made[name] = compileExpr(prop.value, this.constEnv(sim, scope.params, def.name, 'A link setting'));
        });
      }
    }
    const list = this.msgEdges.get(from.key) ?? [];
    list.push({ to: to.key, link });
    this.msgEdges.set(from.key, list);
    scope.edges.push({ from: { node: from.node, port: from.port }, to: { node: to.node, port: to.port }, delayed: true, message: true });
    return true;
  }

  /** Follows message connections from one end, through any system ports, to the inboxes they reach. */
  private routesFrom(key: string, hops: Link[], seen: Set<string>, out: Route[]): void {
    for (const edge of this.msgEdges.get(key) ?? []) {
      const next = edge.link ? [...hops, edge.link] : hops;
      const end = this.msgInboxes.get(edge.to);
      if (end) out.push({ leaf: end.leaf, inbox: end.inbox, hops: next });
      else if (!seen.has(edge.to)) {
        seen.add(edge.to);
        this.routesFrom(edge.to, next, seen, out);
        seen.delete(edge.to);
      }
    }
  }

  private noteInnerErrors(before: number, inner: string, use: UseStmt, outer: string): void {
    const hasInner = this.diagnostics.slice(before).some((d) => d.severity === 'error' && d.def !== outer);
    if (hasInner) this.error(`"${inner}" has errors; fix them to use it here.`, use.defSpan, outer);
  }

  private instantiateModule(def: ModuleDef, use: UseStmt, args: Map<string, Bound>, scope: SysScope): Leaf | undefined {
    const info = moduleInfo(def, this.types);
    if (!info.ok) {
      const first = info.diagnostics.find((d) => d.severity === 'error');
      this.error(`Module "${def.name}" has errors; fix them to use it here.${first ? ` First problem (line ${first.span.line}): ${first.message}` : ''}`, use.defSpan, scope.def.name);
      for (const d of info.diagnostics) if (!this.diagnostics.includes(d)) this.diagnostics.push(d);
      return undefined;
    }
    for (const [name, bound] of args) {
      const sym = info.symbols.get(name);
      if (!sym || sym.kind === 'output' || sym.kind === 'local') {
        const names = [...info.params, ...info.inputs, ...info.states].map((s) => s.name);
        this.error(
          `Module "${def.name}" has no param, input or state named "${name}".${suggest(name, names)}${names.length ? ` It has: ${names.join(', ')}.` : ''}`,
          bound.span, scope.def.name,
        );
      }
    }
    const leaf = this.makeLeaf(info, join(scope.path, use.instName), use.instName, 'module', def.name);
    this.tasks.push((sim) => this.setUpModuleLeaf(sim, leaf, args));
    return leaf;
  }

  /** Slots of an instance's own params, for evaluating its defaults. */
  private paramSlots(leaf: Leaf): Map<string, number> {
    return new Map(leaf.info.params.map((p) => [p.name, leaf.base + p.offset]));
  }

  private rangeOf(decl: Decl | undefined, env: CompileEnv): { minExpr?: Num; maxExpr?: Num } {
    if (!decl || !decl.min || !decl.max) return {};
    return { minExpr: compileExpr(decl.min, env), maxExpr: compileExpr(decl.max, env) };
  }

  private resolveRange(t: Tunable): void {
    if (t.minExpr && t.maxExpr) {
      const lo = t.minExpr();
      const hi = t.maxExpr();
      if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
        t.min = lo;
        t.max = hi;
      }
    }
  }

  private setUpModuleLeaf(sim: Simulation, leaf: Leaf, args: Map<string, Bound>): void {
    const info = leaf.info;
    const own = this.paramSlots(leaf);
    const defName = info.def.name;
    const env = this.constEnv(sim, own, defName, 'A default or initial value');
    const hidden = leaf.kind !== 'module';

    for (const p of info.params) {
      const bound = args.get(p.name);
      sim.tunables.push({
        id: join(leaf.path, p.name), owner: leaf.path, name: p.name, kind: 'param', slot: leaf.base + p.offset,
        compute: bound ? this.boundValue(sim, bound) : p.decl?.init ? compileExpr(p.decl.init, env) : () => 0,
        unit: p.decl?.unit, doc: p.decl?.doc, internal: hidden,
        ...this.rangeOf(p.decl, env),
      });
    }
    info.inputs.forEach((input, i) => {
      if (leaf.sources[i] !== undefined || hidden) return;
      const bound = args.get(input.name);
      sim.tunables.push({
        id: join(leaf.path, input.name), owner: leaf.path, name: input.name, kind: 'input', slot: leaf.base + input.offset,
        compute: bound ? this.boundValue(sim, bound) : input.decl?.init ? compileExpr(input.decl.init, env) : () => 0,
        unit: input.decl?.unit, doc: input.decl?.doc,
        ...this.rangeOf(input.decl, env),
      });
    });
    for (const s of info.states) {
      const bound = args.get(s.name);
      const init = bound ? this.boundValue(sim, bound) : s.decl?.init ? compileExpr(s.decl.init, env) : () => 0;
      const slot = leaf.base + s.offset;
      sim.contSlots.push(slot);
      sim.resetters.push(() => { sim.mem.V[slot] = init(); });
    }
    this.compileLeaf(sim, leaf);
  }

  private compileLeaf(sim: Simulation, leaf: Leaf): void {
    const info = leaf.info;
    const V = sim.mem.V;
    const inputIndex = new Map(info.inputs.map((s, i) => [s.name, i]));
    leaf.delays.forEach((d) => sim.mem.delays.push(d));
    const env: StatementEnv = {
      mem: sim.mem,
      slotOf: (name) => {
        const sym = info.symbols.get(name);
        if (!sym || sym.kind === 'inbox' || sym.kind === 'outbox' || sym.kind === 'timer') return undefined;
        if (sym.kind === 'input') return leaf.sourceSlots[inputIndex.get(name)!] ?? leaf.base + sym.offset;
        return leaf.base + sym.offset;
      },
      constOf: this.constOf,
      targetSlot: (name) => leaf.base + (info.symbols.get(name)?.offset ?? 0),
      instance: {
        path: leaf.path,
        index: leaf.index,
        hiddenSlot: (node) => leaf.base + (info.hidden.get(node) ?? 0),
        delayLine: (node) => leaf.delays[info.delays.get(node) ?? 0],
        addContinuous: (slot) => sim.contSlots.push(slot),
        onReset: (action) => sim.resetters.push(action),
        timer: (name) => {
          const index = info.timers.findIndex((t) => t.name === name);
          return index < 0 ? undefined : { slot: leaf.base + info.timers[index].offset, index };
        },
        outbox: (name) => Math.max(0, info.outboxes.findIndex((o) => o.name === name)),
        messageType: (name) => this.msgTypes.get(name),
      },
      error: (message, span) => this.error(message, span, info.def.name),
    };
    const actions = compileStatements(info.def.body, env);
    leaf.run = sequence(actions);
    leaf.stageRuns = info.stages.map((stage) => (stage.full ? leaf.run : sequence(stage.statements.map((i) => actions[i]))));

    // A timer that is not running has an expiry of infinity.
    for (const timer of info.timers) {
      const slot = leaf.base + timer.offset;
      sim.resetters.push(() => {
        V[slot] = Infinity;
        V[slot + 1] = 0;
        V[slot + 2] = 0;
      });
    }

    for (const handler of info.def.handlers) {
      const message = handler.kind === 'message' && handler.message !== 'any' ? this.types.messages.get(handler.message ?? '') : undefined;
      const fieldBase = message ? leaf.base + (info.hidden.get(handler) ?? 0) : -1;
      const prefix = `${handler.binding}.`;
      const run = compileBlock(handler.body, {
        ...env,
        inHandler: true,
        // Inside the handler, <binding>.<field> reads the copy of the message's fields.
        slotOf: (name) => {
          if (message && name.startsWith(prefix)) {
            const k = message.fields.findIndex((f) => f.name === name.slice(prefix.length));
            if (k >= 0) return fieldBase + k;
          }
          return env.slotOf(name);
        },
      });
      if (handler.kind === 'start') leaf.onStart = run;
      else if (handler.kind === 'timer') {
        const index = info.timers.findIndex((t) => t.name === handler.timer);
        if (index >= 0) leaf.onTimer[index] = run;
      } else {
        const port = info.handlerPort.get(handler);
        if (port === undefined) continue;
        const type = message ? this.msgTypes.get(message.name) : undefined;
        if (type) leaf.onMessage[port].set(type.id, { run, slot: fieldBase });
        else if (handler.message === 'any') leaf.onAny[port] = { run, slot: -1 };
      }
    }
  }

  // ------------------------------------------------- system-level expressions

  /**
   * Compiles an expression written in a system ("connect a.x + b.y -> c.u" or
   * "output total = a.x + b.y") as a small synthetic module instance.
   */
  private makeExprLeaf(scope: SysScope, expr: Expr, name: string, kind: 'expr' | 'out', decl?: Decl): Leaf | undefined {
    const sysName = scope.def.name;
    const signals = new Map<string, Endpoint>();
    const params = new Map<string, number>();
    let ok = true;

    const rewrite = (e: Expr): Expr => {
      switch (e.type) {
        case 'num':
          return e;
        case 'ref': {
          const key = e.path.join('.');
          if (this.constOf(e.path) !== undefined) return e;
          if (e.path.length === 1) {
            if (['time', 't', 'dt', 'pi', 'inf'].includes(key)) return e;
            const slot = scope.params.get(key);
            if (slot !== undefined) {
              params.set(key, slot);
              return e;
            }
          }
          if (!signals.has(key)) {
            const src = this.resolveSource(scope, e.path, e.span, true);
            if (!src) {
              ok = false;
              return e;
            }
            signals.set(key, src);
          }
          return { type: 'ref', path: [key], span: e.span };
        }
        case 'unary':
          return { ...e, arg: rewrite(e.arg) };
        case 'binary':
          return { ...e, left: rewrite(e.left), right: rewrite(e.right) };
        case 'cond':
          return { ...e, test: rewrite(e.test), then: rewrite(e.then), otherwise: rewrite(e.otherwise) };
        case 'call':
          return { ...e, args: e.args.map(rewrite) };
      }
    };
    const body = rewrite(expr);
    if (!ok) return undefined;

    const span = expr.span;
    const text = scope.def.text.slice(span.offset - scope.def.span.offset, span.offset - scope.def.span.offset + span.length);
    const synthetic: ModuleDef = {
      type: 'module', name: sysName, span, nameSpan: span, text, ports: [], timers: [], handlers: [],
      decls: [
        ...[...signals.keys()].map((key): Decl => ({ kind: 'input', name: key, span })),
        ...[...params.keys()].map((key): Decl => ({ kind: 'param', name: key, span })),
        { kind: 'output', name: SYNTH_OUTPUT, span: decl?.span ?? span, unit: decl?.unit, doc: decl?.doc },
      ],
      body: [{ type: 'assign', target: SYNTH_OUTPUT, value: body, span }],
    };
    const info = analyzeModule(synthetic, this.types);
    if (!info.ok) {
      for (const d of info.diagnostics) if (d.severity === 'error') this.diagnostics.push({ ...d, def: sysName });
      return undefined;
    }
    const leaf = this.makeLeaf(info, join(scope.path, name), name, kind, kind === 'out' ? 'output' : 'expression');
    info.inputs.forEach((input, i) => {
      const src = signals.get(input.name)!;
      leaf.sources[i] = src.leaf;
      leaf.sourceSlots[i] = src.slot;
      scope.edges.push({ from: { node: src.node, port: src.port }, to: { node: name, port: input.name }, delayed: false, srcLeaf: src.leaf, srcSlot: src.slot });
    });
    this.tasks.push((sim) => {
      // Params of the synthetic module mirror the enclosing system's params.
      for (const p of info.params) {
        const from = params.get(p.name)!;
        sim.tunables.push({
          id: join(leaf.path, p.name), owner: leaf.path, name: p.name, kind: 'param', slot: leaf.base + p.offset,
          compute: () => sim.mem.V[from], internal: true,
        });
      }
      this.compileLeaf(sim, leaf);
    });
    return leaf;
  }

  // ----------------------------------------------------------------- endpoints

  private resolveSource(scope: SysScope, path: string[], span: Span, report: boolean): Endpoint | undefined {
    const sysName = scope.def.name;
    const fail = (message: string): undefined => {
      if (report) this.error(message, span, sysName);
      return undefined;
    };
    if (path.length === 1) {
      const input = scope.inputs.get(path[0]);
      if (input) return { leaf: input, slot: input.base + input.info.outputs[0].offset, node: path[0], port: 'out' };
      const child = scope.children.get(path[0]);
      if (child) {
        const outs = isScope(child) ? [...child.outputs.keys()] : child.info.outputs.map((o) => o.name);
        return fail(`"${path[0]}" is an instance; say which output to use, for example "${path[0]}.${outs[0] ?? 'out'}".`);
      }
      if (scope.outputs.has(path[0])) return fail(`"${path[0]}" is an output of this system and cannot be read inside it. Use the signal it is defined from instead.`);
      return fail(`Unknown name "${path[0]}" in system "${sysName}".${suggest(path[0], [...scope.inputs.keys(), ...scope.params.keys(), ...scope.children.keys()])}`);
    }
    if (path.length > 2) {
      return fail(`"${path.join('.')}" reaches inside a subsystem. Connect to the subsystem's own outputs ("${path[0]}.<output>") instead.`);
    }
    const [instName, portName] = path;
    const child = scope.children.get(instName);
    if (!child) {
      return fail(`There is no instance named "${instName}" in system "${sysName}".${suggest(instName, scope.children.keys())}`);
    }
    if (isScope(child)) {
      const out = child.outputs.get(portName);
      if (!out) {
        const names = [...child.outputs.keys()];
        return fail(`System "${child.def.name}" has no output named "${portName}".${suggest(portName, names)}${names.length ? ` Its outputs: ${names.join(', ')}.` : ' It declares no outputs.'}`);
      }
      return { leaf: out, slot: out.base + out.info.outputs[0].offset, node: instName, port: portName };
    }
    const sym = child.info.symbols.get(portName);
    // A state can be read directly, as if it were an output.
    if (!sym || (sym.kind !== 'output' && sym.kind !== 'state')) {
      const names = [...child.info.outputs, ...child.info.states].map((o) => o.name);
      const why = sym ? `"${portName}" is ${withArticle(sym.kind)} of "${child.typeName}", not an output or state.` : `Module "${child.typeName}" has no output or state named "${portName}".${suggest(portName, names)}`;
      return fail(`${why}${names.length ? ` It offers: ${names.join(', ')}.` : ''}`);
    }
    return { leaf: child, slot: child.base + sym.offset, node: instName, port: portName };
  }

  private resolveTarget(scope: SysScope, path: string[], span: Span): (Endpoint & { index: number }) | undefined {
    const sysName = scope.def.name;
    const fail = (message: string): undefined => {
      this.error(message, span, sysName);
      return undefined;
    };
    if (path.length === 1) {
      if (scope.outputs.has(path[0]) || scope.def.decls.some((d) => d.kind === 'output' && d.name === path[0])) {
        return fail(`"${path[0]}" is an output of this system. Define it where it is declared: output ${path[0]} = <signal>.`);
      }
      return fail(`"${path[0]}" is not an input that can be connected. A connection ends at "<instance>.<input>".`);
    }
    if (path.length > 2) {
      return fail(`"${path.join('.')}" reaches inside a subsystem. Connect to the subsystem's own inputs ("${path[0]}.<input>") instead.`);
    }
    const [instName, portName] = path;
    const child = scope.children.get(instName);
    if (!child) {
      return fail(`There is no instance named "${instName}" in system "${sysName}".${suggest(instName, scope.children.keys())}`);
    }
    if (isScope(child)) {
      const input = child.inputs.get(portName);
      if (!input) {
        const names = [...child.inputs.keys()];
        return fail(`System "${child.def.name}" has no input named "${portName}".${suggest(portName, names)}${names.length ? ` Its inputs: ${names.join(', ')}.` : ' It declares no inputs.'}`);
      }
      return { leaf: input, slot: input.base + input.info.inputs[0].offset, node: instName, port: portName, index: 0 };
    }
    const index = child.info.inputs.findIndex((i) => i.name === portName);
    if (index < 0) {
      const names = child.info.inputs.map((i) => i.name);
      const sym = child.info.symbols.get(portName);
      const why = sym ? `"${portName}" is ${withArticle(sym.kind)} of "${child.typeName}", not an input.${sym.kind === 'param' ? ` Set params with "use ${child.typeName} as ${instName} with ${portName} = ...".` : ''}` : `Module "${child.typeName}" has no input named "${portName}".${suggest(portName, names)}`;
      return fail(`${why}${names.length ? ` Its inputs: ${names.join(', ')}.` : ''}`);
    }
    return { leaf: child, slot: child.base + child.info.inputs[index].offset, node: instName, port: portName, index };
  }

  // ------------------------------------------------------------------ ordering

  /**
   * Works out the evaluation order. The unit is a stage: a group of outputs of
   * one instance that react to the same inputs within a step. A stage must run
   * after the stages that produce the signals it reacts to. Feedback through
   * state needs no ordering. A loop with no state in it (an "algebraic loop")
   * cannot be ordered; it is broken at one stage, which then sees a
   * one-step-old value.
   */
  private order(sim: Simulation, def: SystemDef): void {
    const leaves = this.leaves;
    interface Node { leaf: Leaf; stage: number; preds: number[]; succs: number[]; position: number }
    const nodes: Node[] = [];
    const firstNode = new Map<Leaf, number>();
    for (const leaf of leaves) {
      firstNode.set(leaf, nodes.length);
      leaf.info.stages.forEach((_, stage) => nodes.push({ leaf, stage, preds: [], succs: [], position: -1 }));
    }
    /** Node that produces the signal feeding input k of a leaf; undefined for states and constants. */
    const producer = (leaf: Leaf, k: number): number | undefined => {
      const src = leaf.sources[k];
      if (!src) return undefined;
      const slot = leaf.sourceSlots[k];
      const out = src.info.outputs.find((o) => src.base + o.offset === slot);
      const stage = out ? src.info.outputStage.get(out.name) : undefined;
      return stage === undefined ? undefined : firstNode.get(src)! + stage;
    };
    nodes.forEach((node, id) => {
      const info = node.leaf.info;
      for (const name of info.stages[node.stage].inputs) {
        const from = producer(node.leaf, info.inputs.findIndex((i) => i.name === name));
        if (from !== undefined) {
          node.preds.push(from);
          nodes[from].succs.push(id);
        }
      }
    });

    const waiting = nodes.map((n) => n.preds.length);
    const ready: number[] = [];
    waiting.forEach((count, id) => { if (count === 0) ready.push(id); });
    const sequenceOfNodes: number[] = [];
    const emit = (id: number) => {
      nodes[id].position = sequenceOfNodes.length;
      sequenceOfNodes.push(id);
      for (const next of nodes[id].succs) if (nodes[next].position < 0 && --waiting[next] === 0) ready.push(next);
    };
    let head = 0;
    let scan = 0;
    const reported = new Set<string>();
    while (sequenceOfNodes.length < nodes.length) {
      if (head < ready.length) {
        const id = ready[head++];
        if (nodes[id].position < 0) emit(id);
        continue;
      }
      // Stalled: every remaining stage waits on another one, so there is a loop.
      while (nodes[scan].position >= 0) scan++;
      let at = scan;
      const seen = new Map<number, number>();
      const trail: number[] = [];
      while (!seen.has(at)) {
        seen.set(at, trail.length);
        trail.push(at);
        at = nodes[at].preds.find((p) => nodes[p].position < 0)!;
      }
      const cycle = trail.slice(seen.get(at)!);
      const breakAt = Math.min(...cycle);
      const names = cycle.map((id) => nodes[id].leaf.path).reverse().filter((name, i, all) => name !== all[i - 1]);
      const key = [...new Set(names)].sort().join(',');
      if (!reported.has(key)) {
        reported.add(key);
        this.warn(
          `Instant feedback loop: ${[...names, names[0]].join(' -> ')}. Each of these reacts to the next within the same step, so there is no starting point. The loop is broken at "${nodes[breakAt].leaf.path}", which sees a one-step-old value. To choose the break yourself, put previous(...) or smooth(...) on one signal, or route it through a state.`,
          def.nameSpan, def.name,
        );
      }
      emit(breakAt);
    }

    // An instance with state can do its updates during its (single, complete) output
    // run when everything it reads is already final by then. Otherwise it gets a
    // second run after all outputs are known.
    const inPlace = new Set<Leaf>();
    for (const leaf of leaves) {
      const info = leaf.info;
      if (!info.hasUpdates || info.stages.length !== 1 || !info.stages[0].full) continue;
      const own = nodes[firstNode.get(leaf)!].position;
      const settled = info.inputs.every((_, k) => {
        const from = producer(leaf, k);
        return from === undefined || nodes[from].position < own;
      });
      if (settled) inPlace.add(leaf);
    }
    sim.schedule = sequenceOfNodes.map((id) => {
      const { leaf, stage } = nodes[id];
      return { leaf, run: leaf.stageRuns[stage], record: inPlace.has(leaf) || !leaf.info.hasUpdates };
    });
    sim.second = leaves.filter((leaf) => leaf.info.hasUpdates && !inPlace.has(leaf));
  }

  // ------------------------------------------------------- graphs and signals

  private collectGraphs(sim: Simulation, scope: SysScope): void {
    const nodes: GraphNode[] = [];
    const leafPorts = (leaf: Leaf): { inputs: GraphPort[]; outputs: GraphPort[] } => ({
      inputs: leaf.info.inputs.map((p, i) => ({
        name: p.name, slot: leaf.sourceSlots[i] ?? leaf.base + p.offset, unit: p.decl?.unit, doc: p.decl?.doc,
        connected: leaf.sources[i] !== undefined,
      })),
      outputs: leaf.info.outputs.map((p) => ({ name: p.name, slot: leaf.base + p.offset, unit: p.decl?.unit, doc: p.decl?.doc })),
    });
    const messagePort = (name: string): GraphPort => ({ name, slot: -1, message: true, connected: true });
    for (const port of scope.def.ports) {
      if (port.kind === 'inbox') nodes.push({ id: port.name, kind: 'in', type: 'inbox', path: join(scope.path, port.name), inputs: [], outputs: [messagePort('out')] });
    }
    for (const [name, leaf] of scope.inputs) {
      nodes.push({ id: name, kind: 'in', type: 'input', path: leaf.path, ...leafPorts(leaf) });
    }
    for (const [name, child] of scope.children) {
      if (isScope(child)) {
        nodes.push({
          id: name, kind: 'system', type: child.def.name, path: child.path, about: child.def.about,
          inputs: [
            ...[...child.inputs].map(([n, l]) => ({ ...leafPorts(l).inputs[0], name: n })),
            ...child.def.ports.filter((p) => p.kind === 'inbox').map((p) => messagePort(p.name)),
          ],
          outputs: [
            ...[...child.outputs].map(([n, l]) => ({ ...leafPorts(l).outputs[0], name: n })),
            ...child.def.ports.filter((p) => p.kind === 'outbox').map((p) => messagePort(p.name)),
          ],
        });
        this.collectGraphs(sim, child);
      } else {
        const ports = leafPorts(child);
        // States that are wired up directly appear as extra output ports.
        for (const s of child.info.states) {
          if (scope.edges.some((e) => e.from.node === name && e.from.port === s.name)) {
            ports.outputs.push({ name: s.name, slot: child.base + s.offset, unit: s.decl?.unit, doc: s.decl?.doc });
          }
        }
        for (const p of child.info.inboxes) ports.inputs.push(messagePort(p.name));
        for (const p of child.info.outboxes) ports.outputs.push(messagePort(p.name));
        nodes.push({ id: name, kind: 'module', type: child.typeName, path: child.path, about: child.info.def.about, ...ports });
      }
    }
    for (const leaf of scope.exprs) {
      nodes.push({ id: leaf.name, kind: 'expr', type: 'expression', path: leaf.path, text: leaf.info.def.text, ...leafPorts(leaf) });
    }
    for (const [name, leaf] of scope.outputs) {
      nodes.push({ id: name, kind: 'out', type: 'output', path: leaf.path, text: leaf.info.def.text, ...leafPorts(leaf) });
    }
    for (const port of scope.def.ports) {
      if (port.kind === 'outbox') nodes.push({ id: port.name, kind: 'out', type: 'outbox', path: join(scope.path, port.name), inputs: [messagePort('in')], outputs: [] });
    }
    const edges: GraphEdge[] = scope.edges.map((e) => ({
      from: e.from, to: e.to, message: e.message,
      delayed: e.srcLeaf === undefined || e.srcSlot === undefined ? true : this.isDelayed(e.srcLeaf, e.srcSlot),
    }));
    const graph: ScopeGraph = { path: scope.path, system: scope.def.name, nodes, edges };
    sim.graphs.set(scope.path, graph);
  }

  private collectSignals(sim: Simulation, scope: SysScope): void {
    for (const [name, leaf] of scope.inputs) {
      const p = leaf.info.outputs[0];
      sim.addSignal({ id: join(scope.path, name), label: join(scope.path, name), slot: leaf.base + p.offset, unit: p.decl?.unit, kind: 'input' });
    }
    for (const [, child] of scope.children) {
      if (isScope(child)) {
        this.collectSignals(sim, child);
        continue;
      }
      for (const p of child.info.outputs) {
        sim.addSignal({ id: join(child.path, p.name), label: join(child.path, p.name), slot: child.base + p.offset, unit: p.decl?.unit, kind: 'output' });
      }
      for (const p of child.info.states) {
        sim.addSignal({ id: join(child.path, p.name), label: join(child.path, p.name), slot: child.base + p.offset, unit: p.decl?.unit, kind: 'state' });
      }
    }
    for (const [name, leaf] of scope.outputs) {
      const p = leaf.info.outputs[0];
      sim.addSignal({ id: join(scope.path, name), label: join(scope.path, name), slot: leaf.base + p.offset, unit: p.decl?.unit, kind: 'output' });
    }
  }

  /** Finds any named value in the instance tree: outputs, states, inputs and params. */
  private resolveSignal(root: SysScope, path: string[]): SignalRef | string {
    const id = path.join('.');
    let scope = root;
    for (let i = 0; i < path.length; i++) {
      const name = path[i];
      const last = i === path.length - 1;
      if (last) {
        const input = scope.inputs.get(name);
        if (input) return { id, label: id, slot: input.base + input.info.outputs[0].offset, unit: input.info.outputs[0].decl?.unit, kind: 'input' };
        const output = scope.outputs.get(name);
        if (output) return { id, label: id, slot: output.base + output.info.outputs[0].offset, unit: output.info.outputs[0].decl?.unit, kind: 'output' };
        const param = scope.params.get(name);
        if (param !== undefined) return { id, label: id, slot: param, unit: scope.paramDecls.get(name)?.unit, kind: 'param' };
        const child = scope.children.get(name);
        if (child) {
          const names = isScope(child) ? [...child.outputs.keys()] : [...child.info.outputs, ...child.info.states].map((s) => s.name);
          return `"${id}" is an instance; say which signal to show, for example "${id}.${names[0] ?? 'out'}".`;
        }
        return `Nothing named "${name}" in system "${scope.def.name}".${suggest(name, [...scope.children.keys(), ...scope.inputs.keys(), ...scope.outputs.keys()])}`;
      }
      const child = scope.children.get(name);
      if (!child) return `There is no instance named "${name}" in system "${scope.def.name}".${suggest(name, scope.children.keys())}`;
      if (isScope(child)) {
        scope = child;
        continue;
      }
      if (i !== path.length - 2) return `"${path.slice(0, i + 2).join('.')}" is a single value and has nothing inside it.`;
      const portName = path[i + 1];
      const sym = child.info.symbols.get(portName);
      if (!sym || sym.kind === 'local') {
        const names = [...child.info.outputs, ...child.info.states, ...child.info.inputs].map((s) => s.name);
        return `Module "${child.typeName}" has no signal named "${portName}".${suggest(portName, names)}${names.length ? ` It has: ${names.join(', ')}.` : ''}`;
      }
      let slot = child.base + sym.offset;
      if (sym.kind === 'input') {
        const k = child.info.inputs.indexOf(sym);
        slot = child.sourceSlots[k] ?? slot;
      }
      return { id, label: id, slot, unit: sym.decl?.unit, kind: sym.kind as SignalRef['kind'] };
    }
    return `"${id}" is not a signal.`;
  }

  private resolveCharts(sim: Simulation, root: SysScope): void {
    const def = root.def;
    const byTitle = new Map<string, ResolvedChart>();
    for (const chart of def.charts) {
      const series: SignalRef[] = [];
      for (const item of chart.series) {
        const found = this.resolveSignal(root, item.path);
        if (typeof found === 'string') {
          this.warn(`${found} This signal is left out of the chart.`, item.span, def.name);
          continue;
        }
        series.push({ ...found, label: item.label ?? found.label });
      }
      if (chart.kind === 'phase') {
        if (series.length === 2) sim.charts.push({ kind: 'phase', title: chart.title, series });
        continue;
      }
      // Several "watch" lines (or charts with the same title) share one chart.
      let target = byTitle.get(chart.title);
      if (!target) {
        target = { kind: 'time', title: chart.title, series: [] };
        byTitle.set(chart.title, target);
        sim.charts.push(target);
      }
      for (const s of series) {
        if (target.series.length >= MAX_CHART_SERIES) {
          this.warn(`A chart shows at most ${MAX_CHART_SERIES} signals so each stays readable; "${s.label}" is left out. Add another chart for the rest.`, chart.span, def.name);
          break;
        }
        if (!target.series.some((x) => x.slot === s.slot)) target.series.push(s);
      }
    }
    sim.charts = sim.charts.filter((c) => c.series.length > 0);
  }
}
