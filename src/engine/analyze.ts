import type { Decl, Diagnostic, Expr, ModuleDef, Span, Stmt } from './ast';
import { INTRINSICS, PURE, isIntrinsic, isPure } from './builtins';

export type SymbolKind = 'input' | 'output' | 'param' | 'state' | 'local';

export interface SymbolInfo {
  kind: SymbolKind;
  name: string;
  /** Slot offset inside the instance's memory block. */
  offset: number;
  decl?: Decl;
}

/** Everything the compiler needs to know about a module, independent of any instance. */
export interface ModuleInfo {
  def: ModuleDef;
  symbols: Map<string, SymbolInfo>;
  inputs: SymbolInfo[];
  outputs: SymbolInfo[];
  params: SymbolInfo[];
  states: SymbolInfo[];
  /** Total number of memory slots an instance needs. */
  size: number;
  /** Offset of the hidden memory of each `when` statement and memory-function call. */
  hidden: Map<object, number>;
  /** Index of each delay() call site. */
  delays: Map<object, number>;
  delayCount: number;
  /** Inputs whose value reaches an output within the same step. */
  feedthrough: Set<string>;
  /**
   * Groups of outputs that react to the same inputs within a step. The scheduler
   * orders stages (not whole modules), so a module whose level feeds a controller
   * that drives the same module's valve is not mistaken for an instant loop.
   */
  stages: Stage[];
  /** Stage that computes each output. Outputs that are never assigned have none. */
  outputStage: Map<string, number>;
  /** True when the module has state, events or memory that must be updated each step. */
  hasUpdates: boolean;
  diagnostics: Diagnostic[];
  ok: boolean;
}

export interface Stage {
  /** Inputs these outputs react to within the same step. */
  inputs: string[];
  outputs: string[];
  /** Indexes of the top-level statements needed to compute these outputs, in order. */
  statements: number[];
  /** True when the stage runs the module's whole behaviour. */
  full: boolean;
}

const BUILTIN_VALUES = new Set(['time', 't', 'dt', 'pi', 'inf']);
const EMPTY: ReadonlySet<string> = new Set();

function union(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  if (b.size === 0) return a;
  if (a.size === 0) return b;
  const out = new Set(a);
  for (const x of b) out.add(x);
  return out;
}

function suggest(name: string, candidates: Iterable<string>): string {
  let best = '';
  let bestScore = 3;
  for (const c of candidates) {
    const d = editDistance(name.toLowerCase(), c.toLowerCase());
    if (d < bestScore) {
      best = c;
      bestScore = d;
    }
  }
  return best ? ` Did you mean "${best}"?` : '';
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

export { suggest };

interface Flow {
  /** For each output/local: the inputs it currently depends on within the step. */
  deps: Map<string, ReadonlySet<string>>;
  /** Outputs/locals that definitely have a value at this point of the step. */
  assigned: Set<string>;
}

const cloneFlow = (f: Flow): Flow => ({ deps: new Map(f.deps), assigned: new Set(f.assigned) });

export function analyzeModule(def: ModuleDef): ModuleInfo {
  const diagnostics: Diagnostic[] = [];
  const error = (message: string, span: Span) => diagnostics.push({ severity: 'error', message, span, def: def.name });
  const warn = (message: string, span: Span) => diagnostics.push({ severity: 'warning', message, span, def: def.name });

  const info: ModuleInfo = {
    def, symbols: new Map(), inputs: [], outputs: [], params: [], states: [],
    size: 0, hidden: new Map(), delays: new Map(), delayCount: 0,
    feedthrough: new Set(), stages: [], outputStage: new Map(), hasUpdates: false, diagnostics, ok: true,
  };

  const declare = (kind: SymbolKind, name: string, span: Span, decl?: Decl): SymbolInfo | undefined => {
    const existing = info.symbols.get(name);
    if (existing) {
      error(`"${name}" is already declared as ${article(existing.kind)}. Names must be unique inside a module.`, span);
      return undefined;
    }
    if (isPure(name) || isIntrinsic(name)) {
      error(`"${name}" is the name of a built-in function. Pick a different name.`, span);
      return undefined;
    }
    const sym: SymbolInfo = { kind, name, offset: info.size++, decl };
    info.symbols.set(name, sym);
    if (kind === 'input') info.inputs.push(sym);
    else if (kind === 'output') info.outputs.push(sym);
    else if (kind === 'param') info.params.push(sym);
    else if (kind === 'state') info.states.push(sym);
    return sym;
  };

  // ---- declarations ---------------------------------------------------------
  const paramsSoFar = new Set<string>();
  for (const decl of def.decls) {
    const allowed = new Set(paramsSoFar);
    for (const expr of [decl.init, decl.min, decl.max]) {
      if (expr) checkConstant(expr, allowed, decl, error);
    }
    if (declare(decl.kind, decl.name, decl.span, decl) && decl.kind === 'param') paramsSoFar.add(decl.name);
    if (decl.kind === 'output' && (decl.min || decl.max)) warn('A range ("from ... to ...") only has an effect on params and inputs.', decl.span);
  }

  // Locals are module-wide names, so collect them before walking the behaviour.
  const collectLocals = (stmts: Stmt[]) => {
    for (const s of stmts) {
      if (s.type === 'let' && !info.symbols.has(s.name)) declare('local', s.name, s.span);
      else if (s.type === 'let' && info.symbols.get(s.name)?.kind !== 'local') {
        error(`"${s.name}" is already declared as ${article(info.symbols.get(s.name)!.kind)}; "let" cannot redefine it.`, s.span);
      } else if (s.type === 'if') {
        for (const b of s.branches) collectLocals(b.body);
        if (s.otherwise) collectLocals(s.otherwise);
      } else if (s.type === 'when') collectLocals(s.body);
    }
  };
  collectLocals(def.body);

  // ---- behaviour ------------------------------------------------------------
  const exprDeps = (expr: Expr, flow: Flow): ReadonlySet<string> => {
    switch (expr.type) {
      case 'num':
        return EMPTY;
      case 'ref': {
        if (expr.path.length > 1) {
          error(`"${expr.path.join('.')}" refers to another module. A module can only use its own inputs, params and state; bring outside signals in through an input.`, expr.span);
          return EMPTY;
        }
        const name = expr.path[0];
        if (BUILTIN_VALUES.has(name)) return EMPTY;
        const sym = info.symbols.get(name);
        if (!sym) {
          const hint = isPure(name) || isIntrinsic(name) ? ` "${name}" is a function; call it with parentheses.` : suggest(name, info.symbols.keys());
          error(`Unknown name "${name}".${hint}`, expr.span);
          return EMPTY;
        }
        if (sym.kind === 'input') return new Set([name]);
        if (sym.kind === 'output' || sym.kind === 'local') {
          if (!flow.assigned.has(name)) {
            error(
              sym.kind === 'output'
                ? `Output "${name}" is read before it is given a value in this step. Outputs do not remember earlier steps; keep remembered values in a state and update it with "next" or "rate".`
                : `"${name}" is read before it is given a value.`,
              expr.span,
            );
          }
          return flow.deps.get(name) ?? EMPTY;
        }
        return EMPTY;
      }
      case 'unary':
        return exprDeps(expr.arg, flow);
      case 'binary':
        return union(exprDeps(expr.left, flow), exprDeps(expr.right, flow));
      case 'cond':
        return union(union(exprDeps(expr.test, flow), exprDeps(expr.then, flow)), exprDeps(expr.otherwise, flow));
      case 'call': {
        const argDeps = expr.args.map((a) => exprDeps(a, flow));
        const all = argDeps.reduce<ReadonlySet<string>>(union, EMPTY);
        if (isIntrinsic(expr.name)) {
          const fn = INTRINSICS[expr.name];
          checkArity(expr.name, expr.args.length, fn.min, fn.max, fn.signature, expr.span, error);
          if (fn.updates) info.hasUpdates = true;
          if (expr.name === 'delay') info.delays.set(expr, info.delayCount++);
          else {
            info.hidden.set(expr, info.size);
            info.size += fn.slots;
          }
          if (expr.name === 'derivative') return argDeps[0] ?? EMPTY;
          return fn.feedthrough ? all : EMPTY;
        }
        if (isPure(expr.name)) {
          const fn = PURE[expr.name];
          checkArity(expr.name, expr.args.length, fn.min, fn.max, fn.signature, expr.span, error);
          if (expr.name === 'lookup' && expr.args.length % 2 === 0) {
            error('lookup needs x followed by pairs of points: lookup(x, x0, y0, x1, y1, ...).', expr.span);
          }
          return all;
        }
        error(`Unknown function "${expr.name}".${suggest(expr.name, [...Object.keys(PURE), ...Object.keys(INTRINSICS)])}`, expr.span);
        return all;
      }
    }
  };

  const assignedStates = new Set<string>();

  const walk = (stmts: Stmt[], flow: Flow, control: ReadonlySet<string>) => {
    for (const s of stmts) {
      switch (s.type) {
        case 'let':
        case 'assign': {
          const name = s.type === 'let' ? s.name : s.target;
          const deps = union(exprDeps(s.value, flow), control);
          const sym = info.symbols.get(name);
          if (!sym) {
            error(`Unknown name "${name}". Declare it as an output, or use "let ${name} = ..." for a temporary value.${suggest(name, info.symbols.keys())}`, s.span);
          } else if (sym.kind === 'state') {
            error(`"${name}" is a state. Change it with "rate ${name} = ..." (continuous change per time unit) or "next ${name} = ..." (value for the next step).`, s.span);
          } else if (sym.kind === 'input' || sym.kind === 'param') {
            error(`"${name}" is ${article(sym.kind)} and cannot be assigned. Only outputs and "let" values can be assigned.`, s.span);
          } else {
            flow.deps.set(name, deps);
            flow.assigned.add(name);
          }
          break;
        }
        case 'rate':
        case 'next': {
          exprDeps(s.value, flow);
          const sym = info.symbols.get(s.target);
          if (!sym || sym.kind !== 'state') {
            error(`"${s.type} ${s.target}" needs "${s.target}" to be declared as a state (state ${s.target} = <initial value>).`, s.span);
          } else {
            assignedStates.add(s.target);
          }
          info.hasUpdates = true;
          break;
        }
        case 'emit':
          if (s.value) exprDeps(s.value, flow);
          info.hasUpdates = true;
          break;
        case 'when': {
          info.hasUpdates = true;
          info.hidden.set(s, info.size++);
          const inner = cloneFlow(flow);
          walk(s.body, inner, union(control, exprDeps(s.test, flow)));
          mergeDeps(flow, inner);
          break;
        }
        case 'if': {
          let ctl = control;
          const branches: Flow[] = [];
          for (const b of s.branches) {
            ctl = union(ctl, exprDeps(b.test, flow));
            const inner = cloneFlow(flow);
            walk(b.body, inner, ctl);
            branches.push(inner);
          }
          if (s.otherwise) {
            const inner = cloneFlow(flow);
            walk(s.otherwise, inner, ctl);
            branches.push(inner);
          }
          const before = new Set(flow.assigned);
          for (const inner of branches) mergeDeps(flow, inner);
          if (s.otherwise) {
            // Definitely assigned only when every branch assigns it.
            for (const name of branches[0].assigned) {
              if (!before.has(name) && branches.every((b) => b.assigned.has(name))) flow.assigned.add(name);
            }
          }
          break;
        }
      }
    }
  };

  const flow: Flow = { deps: new Map(), assigned: new Set() };
  walk(def.body, flow, EMPTY);

  for (const out of info.outputs) {
    const deps = flow.deps.get(out.name);
    if (!deps) warn(`Output "${out.name}" is never given a value; it will stay at 0.`, out.decl!.span);
    else for (const d of deps) info.feedthrough.add(d);
  }
  for (const st of info.states) {
    if (!assignedStates.has(st.name)) warn(`State "${st.name}" never changes: there is no "rate ${st.name} = ..." or "next ${st.name} = ...".`, st.decl!.span);
  }

  info.ok = !diagnostics.some((d) => d.severity === 'error');
  if (info.ok) buildStages(info, flow.deps);
  return info;
}

/** Names of outputs and locals a statement assigns (defs) and reads (uses), including nested blocks. */
function namesOf(stmt: Stmt, info: ModuleInfo, defs: Set<string>, uses: Set<string>): void {
  const read = (expr: Expr): void => {
    switch (expr.type) {
      case 'ref': {
        const kind = info.symbols.get(expr.path[0])?.kind;
        if (kind === 'output' || kind === 'local') uses.add(expr.path[0]);
        return;
      }
      case 'unary': return read(expr.arg);
      case 'binary': read(expr.left); return read(expr.right);
      case 'cond': read(expr.test); read(expr.then); return read(expr.otherwise);
      case 'call': expr.args.forEach(read); return;
      case 'num': return;
    }
  };
  switch (stmt.type) {
    case 'assign': defs.add(stmt.target); return read(stmt.value);
    case 'let': defs.add(stmt.name); return read(stmt.value);
    case 'rate':
    case 'next': return read(stmt.value);
    case 'emit': if (stmt.value) read(stmt.value); return;
    case 'when':
      read(stmt.test);
      stmt.body.forEach((s) => namesOf(s, info, defs, uses));
      return;
    case 'if':
      for (const b of stmt.branches) {
        read(b.test);
        b.body.forEach((s) => namesOf(s, info, defs, uses));
      }
      stmt.otherwise?.forEach((s) => namesOf(s, info, defs, uses));
  }
}

function buildStages(info: ModuleInfo, deps: Map<string, ReadonlySet<string>>): void {
  const body = info.def.body;
  const defs = body.map(() => new Set<string>());
  const uses = body.map(() => new Set<string>());
  body.forEach((stmt, i) => namesOf(stmt, info, defs[i], uses[i]));

  const byKey = new Map<string, { stage: Stage; picked: Set<number> }>();
  for (const out of info.outputs) {
    const inputs = deps.get(out.name);
    if (!inputs) continue;
    // Backward slice: the statements this output's value is built from.
    const needed = new Set([out.name]);
    const picked: number[] = [];
    for (let i = body.length - 1; i >= 0; i--) {
      let relevant = false;
      for (const name of defs[i]) if (needed.has(name)) relevant = true;
      if (!relevant) continue;
      picked.push(i);
      for (const name of uses[i]) needed.add(name);
    }
    const sorted = [...inputs].sort();
    const key = sorted.join('\n');
    let entry = byKey.get(key);
    if (!entry) {
      entry = { stage: { inputs: sorted, outputs: [], statements: [], full: false }, picked: new Set() };
      byKey.set(key, entry);
      info.stages.push(entry.stage);
    }
    entry.stage.outputs.push(out.name);
    for (const i of picked) entry.picked.add(i);
    info.outputStage.set(out.name, info.stages.indexOf(entry.stage));
  }
  for (const { stage, picked } of byKey.values()) {
    stage.statements = [...picked].sort((a, b) => a - b);
    stage.full = stage.statements.length === body.length;
  }
}

function mergeDeps(into: Flow, from: Flow): void {
  for (const [name, deps] of from.deps) into.deps.set(name, union(into.deps.get(name) ?? EMPTY, deps));
}

function article(kind: SymbolKind): string {
  return kind === 'input' || kind === 'output' ? `an ${kind}` : kind === 'local' ? 'a "let" value' : `a ${kind}`;
}

function checkArity(
  name: string, count: number, min: number, max: number, signature: string, span: Span,
  error: (message: string, span: Span) => void,
): void {
  if (count < min || count > max) {
    const expected = max === Infinity ? `at least ${min}` : min === max ? `${min}` : `${min} to ${max}`;
    error(`${name}() takes ${expected} argument${expected === '1' ? '' : 's'}, but got ${count}. Usage: ${signature}.`, span);
  }
}

/** Defaults, initial values and ranges may only use numbers, earlier params and pure functions. */
function checkConstant(
  expr: Expr, params: ReadonlySet<string>, decl: Decl,
  error: (message: string, span: Span) => void,
): void {
  switch (expr.type) {
    case 'num':
      return;
    case 'ref': {
      const name = expr.path.join('.');
      if (name === 'pi' || name === 'inf') return;
      if (!params.has(name)) {
        error(`The ${decl.kind === 'state' ? 'initial value' : 'default'} of "${decl.name}" can only use numbers and params declared above it; "${name}" is not one of those.`, expr.span);
      }
      return;
    }
    case 'unary':
      return checkConstant(expr.arg, params, decl, error);
    case 'binary':
      checkConstant(expr.left, params, decl, error);
      return checkConstant(expr.right, params, decl, error);
    case 'cond':
      checkConstant(expr.test, params, decl, error);
      checkConstant(expr.then, params, decl, error);
      return checkConstant(expr.otherwise, params, decl, error);
    case 'call':
      if (!isPure(expr.name)) {
        error(`${expr.name}() cannot be used in the ${decl.kind === 'state' ? 'initial value' : 'default'} of "${decl.name}".`, expr.span);
        return;
      }
      checkArity(expr.name, expr.args.length, PURE[expr.name].min, PURE[expr.name].max, PURE[expr.name].signature, expr.span, error);
      for (const a of expr.args) checkConstant(a, params, decl, error);
  }
}
