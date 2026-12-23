import type { Decl, Diagnostic, EnumDef, Expr, Handler, MessageDef, ModuleDef, Span, Stmt } from './ast';
import { INTRINSICS, PURE, isIntrinsic, isPure } from './builtins';

export type SymbolKind = 'input' | 'output' | 'param' | 'state' | 'local' | 'inbox' | 'outbox' | 'timer';

/** Message types and enums a module may refer to. */
export interface Types {
  messages: ReadonlyMap<string, MessageDef>;
  enums: ReadonlyMap<string, EnumDef>;
}

export const NO_TYPES: Types = { messages: new Map(), enums: new Map() };

/** Memory slots each timer uses: expiry time, generation, repeat period. */
export const TIMER_SLOTS = 3;
export const TIMER_FUNCTIONS = new Set(['remaining', 'running']);

export interface SymbolInfo {
  kind: SymbolKind;
  name: string;
  /**
   * Slot offset inside the instance's memory block. For an inbox or outbox it is
   * the port's position among the module's inboxes or outboxes instead.
   */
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
  inboxes: SymbolInfo[];
  outboxes: SymbolInfo[];
  timers: SymbolInfo[];
  /** Inbox each message handler listens on. */
  handlerPort: Map<Handler, number>;
  types: Types;
  /** Slots used by declared names and "let" values; hidden memory starts here. */
  declaredSize: number;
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

/** Where an expression or statement appears. */
interface Scope {
  /** True inside an "on ..." handler, which runs when its event happens rather than every step. */
  inHandler: boolean;
  /** The message being handled, and the name its fields are read through. */
  binding?: { name: string; message?: MessageDef };
}

const BODY: Scope = { inHandler: false };

interface Flow {
  /** For each output/local: the inputs it currently depends on within the step. */
  deps: Map<string, ReadonlySet<string>>;
  /** Outputs/locals that definitely have a value at this point of the step. */
  assigned: Set<string>;
}

const cloneFlow = (f: Flow): Flow => ({ deps: new Map(f.deps), assigned: new Set(f.assigned) });

export function analyzeModule(def: ModuleDef, types: Types = NO_TYPES): ModuleInfo {
  const diagnostics: Diagnostic[] = [];
  const error = (message: string, span: Span) => diagnostics.push({ severity: 'error', message, span, def: def.name });
  const warn = (message: string, span: Span) => diagnostics.push({ severity: 'warning', message, span, def: def.name });

  const info: ModuleInfo = {
    def, symbols: new Map(), inputs: [], outputs: [], params: [], states: [],
    inboxes: [], outboxes: [], timers: [], handlerPort: new Map(), types, declaredSize: 0,
    size: 0, hidden: new Map(), delays: new Map(), delayCount: 0,
    feedthrough: new Set(), stages: [], outputStage: new Map(), hasUpdates: false, diagnostics, ok: true,
  };

  const declare = (kind: SymbolKind, name: string, span: Span, decl?: Decl): SymbolInfo | undefined => {
    const existing = info.symbols.get(name);
    if (existing) {
      error(`"${name}" is already declared as ${article(existing.kind)}. Names must be unique inside a module.`, span);
      return undefined;
    }
    if (isPure(name) || isIntrinsic(name) || TIMER_FUNCTIONS.has(name)) {
      error(`"${name}" is the name of a built-in function. Pick a different name.`, span);
      return undefined;
    }
    if (types.enums.has(name)) {
      error(`"${name}" is the name of an enum. Pick a different name.`, span);
      return undefined;
    }
    const sym: SymbolInfo = { kind, name, offset: 0, decl };
    if (kind === 'inbox') sym.offset = info.inboxes.push(sym) - 1;
    else if (kind === 'outbox') sym.offset = info.outboxes.push(sym) - 1;
    else if (kind === 'timer') {
      sym.offset = info.size;
      info.size += TIMER_SLOTS;
      info.timers.push(sym);
    } else sym.offset = info.size++;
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
      if (expr) checkConstant(expr, allowed, decl, error, types.enums);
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
  for (const h of def.handlers) collectLocals(h.body);
  info.declaredSize = info.size;
  for (const port of def.ports) declare(port.kind, port.name, port.span);
  for (const timer of def.timers) declare('timer', timer.name, timer.span);

  // ---- behaviour ------------------------------------------------------------
  const exprDeps = (expr: Expr, flow: Flow, scope: Scope = BODY): ReadonlySet<string> => {
    switch (expr.type) {
      case 'num':
        return EMPTY;
      case 'ref': {
        if (expr.path.length > 1) {
          const [head, member] = expr.path;
          if (expr.path.length === 2 && scope.binding?.name === head) {
            const message = scope.binding.message;
            if (!message) error(`An "on any" handler does not know which fields the message has, so "${head}.${member}" cannot be read. Handle a named message to read its fields.`, expr.span);
            else if (!message.fields.some((f) => f.name === member)) {
              const names = message.fields.map((f) => f.name);
              error(`Message "${message.name}" has no field named "${member}".${suggest(member, names)}${names.length ? ` Its fields: ${names.join(', ')}.` : ' It has no fields.'}`, expr.span);
            }
            return EMPTY;
          }
          const enumDef = expr.path.length === 2 ? types.enums.get(head) : undefined;
          if (enumDef) {
            if (!enumDef.members.includes(member)) error(`Enum "${head}" has no value named "${member}".${suggest(member, enumDef.members)} Its values: ${enumDef.members.join(', ')}.`, expr.span);
            return EMPTY;
          }
          error(`"${expr.path.join('.')}" refers to another module. A module can only use its own inputs, params and state; bring outside signals in through an input or a message.`, expr.span);
          return EMPTY;
        }
        const name = expr.path[0];
        if (BUILTIN_VALUES.has(name)) return EMPTY;
        if (scope.binding?.name === name) {
          error(`"${name}" is the message being handled. Read one of its fields, such as "${name}.${scope.binding.message?.fields[0]?.name ?? 'field'}".`, expr.span);
          return EMPTY;
        }
        const sym = info.symbols.get(name);
        if (sym && (sym.kind === 'inbox' || sym.kind === 'outbox' || sym.kind === 'timer')) {
          error(
            sym.kind === 'timer'
              ? `"${name}" is a timer, not a value. Use remaining(${name}) for the time it has left, or running(${name}).`
              : `"${name}" is ${article(sym.kind)}, not a value. Messages are read in an "on <Message> from ${name}" handler.`,
            expr.span,
          );
          return EMPTY;
        }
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
        return exprDeps(expr.arg, flow, scope);
      case 'binary':
        return union(exprDeps(expr.left, flow, scope), exprDeps(expr.right, flow, scope));
      case 'cond':
        return union(union(exprDeps(expr.test, flow, scope), exprDeps(expr.then, flow, scope)), exprDeps(expr.otherwise, flow, scope));
      case 'call': {
        if (TIMER_FUNCTIONS.has(expr.name)) {
          const arg = expr.args[0];
          const sym = expr.args.length === 1 && arg.type === 'ref' && arg.path.length === 1 ? info.symbols.get(arg.path[0]) : undefined;
          if (!sym || sym.kind !== 'timer') {
            error(`${expr.name}() takes the name of a timer declared in this module, for example ${expr.name}(${info.timers[0]?.name ?? 'watchdog'}).`, expr.span);
          }
          return EMPTY;
        }
        const argDeps = expr.args.map((a) => exprDeps(a, flow, scope));
        const all = argDeps.reduce<ReadonlySet<string>>(union, EMPTY);
        if (isIntrinsic(expr.name)) {
          const fn = INTRINSICS[expr.name];
          checkArity(expr.name, expr.args.length, fn.min, fn.max, fn.signature, expr.span, error);
          if (scope.inHandler) {
            // A handler runs at a moment, not over time, so only the random functions make sense in it.
            if (expr.name !== 'random' && expr.name !== 'normal') {
              error(`${expr.name}() follows a signal over time and cannot be used inside an "on" handler. Compute it in the module's main behaviour and read the result here.`, expr.span);
            }
            return EMPTY;
          }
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
        error(`Unknown function "${expr.name}".${suggest(expr.name, [...Object.keys(PURE), ...Object.keys(INTRINSICS), ...TIMER_FUNCTIONS])}`, expr.span);
        return all;
      }
    }
  };

  const assignedStates = new Set<string>();

  const timerNamed = (name: string, span: Span): boolean => {
    const sym = info.symbols.get(name);
    if (sym?.kind === 'timer') return true;
    const names = info.timers.map((t) => t.name);
    error(`"${name}" is not a timer of this module. Declare it with "timer ${name}".${suggest(name, names)}`, span);
    return false;
  };

  const walk = (stmts: Stmt[], flow: Flow, control: ReadonlySet<string>, scope: Scope = BODY) => {
    for (const s of stmts) {
      switch (s.type) {
        case 'let':
        case 'assign': {
          const name = s.type === 'let' ? s.name : s.target;
          const deps = union(exprDeps(s.value, flow, scope), control);
          const sym = info.symbols.get(name);
          if (!sym) {
            error(`Unknown name "${name}". Declare it as an output, or use "let ${name} = ..." for a temporary value.${suggest(name, info.symbols.keys())}`, s.span);
          } else if (sym.kind === 'state') {
            error(
              scope.inHandler
                ? `"${name}" is a state. Inside an "on" handler, change it with "set ${name} = ...".`
                : `"${name}" is a state. Change it with "rate ${name} = ..." (continuous change per time unit) or "next ${name} = ..." (value for the next step).`,
              s.span,
            );
          } else if (sym.kind === 'output' && scope.inHandler) {
            error(`Output "${name}" is computed every step by the module's main behaviour and cannot be assigned in an "on" handler. Keep the value in a state ("set ...") and define the output from that state.`, s.span);
          } else if (sym.kind !== 'output' && sym.kind !== 'local') {
            error(`"${name}" is ${article(sym.kind)} and cannot be assigned. Only outputs and "let" values can be assigned.`, s.span);
          } else {
            flow.deps.set(name, deps);
            flow.assigned.add(name);
          }
          break;
        }
        case 'rate':
        case 'next': {
          exprDeps(s.value, flow, scope);
          const sym = info.symbols.get(s.target);
          if (scope.inHandler) {
            error(`"${s.type}" describes change over time and cannot be used inside an "on" handler. Use "set ${s.target} = ..." to change the state right away.`, s.span);
          } else if (!sym || sym.kind !== 'state') {
            error(`"${s.type} ${s.target}" needs "${s.target}" to be declared as a state (state ${s.target} = <initial value>).`, s.span);
          } else {
            assignedStates.add(s.target);
          }
          info.hasUpdates = true;
          break;
        }
        case 'emit':
          if (s.value) exprDeps(s.value, flow, scope);
          if (!scope.inHandler) info.hasUpdates = true;
          break;
        case 'set': {
          exprDeps(s.value, flow, scope);
          const sym = info.symbols.get(s.target);
          if (!scope.inHandler) {
            error(`"set" changes a state at the moment something happens, so it belongs inside an "on" handler. In the main behaviour use "next ${s.target} = ..." or "rate ${s.target} = ...".`, s.span);
          } else if (!sym || sym.kind !== 'state') {
            error(`"set ${s.target}" needs "${s.target}" to be declared as a state (state ${s.target} = <initial value>).${suggest(s.target, info.states.map((x) => x.name))}`, s.span);
          } else {
            assignedStates.add(s.target);
          }
          break;
        }
        case 'send': {
          for (const arg of s.args) exprDeps(arg.value, flow, scope);
          if (s.after) exprDeps(s.after, flow, scope);
          if (!scope.inHandler) info.hasUpdates = true;
          const port = info.symbols.get(s.port);
          if (!port || port.kind !== 'outbox') {
            const names = info.outboxes.map((o) => o.name);
            error(`"${s.port}" is not an outbox of this module. Declare it with "outbox ${s.port}".${suggest(s.port, names)}`, s.portSpan);
          }
          if (s.forward !== undefined) {
            if (scope.binding?.name !== s.forward) {
              error(
                scope.binding
                  ? `"${s.forward}" is not the message being handled (that is "${scope.binding.name}"). To send a new message, write its type and fields: send Name(field = value) to ${s.port}.`
                  : `There is no message to pass on here. To send a new message, write its type and fields: send Name(field = value) to ${s.port}.`,
                s.messageSpan,
              );
            }
            break;
          }
          const message = types.messages.get(s.message ?? '');
          if (!message) {
            error(`There is no message named "${s.message}".${suggest(s.message ?? '', types.messages.keys())} Declare it with "message ${s.message}(field, ...)".`, s.messageSpan);
            break;
          }
          const seen = new Set<string>();
          for (const arg of s.args) {
            if (!message.fields.some((f) => f.name === arg.name)) {
              const names = message.fields.map((f) => f.name);
              error(`Message "${message.name}" has no field named "${arg.name}".${suggest(arg.name, names)}${names.length ? ` Its fields: ${names.join(', ')}.` : ' It has no fields.'}`, arg.span);
            } else if (seen.has(arg.name)) error(`Field "${arg.name}" is set twice.`, arg.span);
            seen.add(arg.name);
          }
          break;
        }
        case 'startTimer':
          exprDeps(s.duration, flow, scope);
          timerNamed(s.timer, s.span);
          if (!scope.inHandler) info.hasUpdates = true;
          break;
        case 'cancelTimer':
          timerNamed(s.timer, s.span);
          if (!scope.inHandler) info.hasUpdates = true;
          break;
        case 'when': {
          if (scope.inHandler) {
            error('"when" watches a condition over time and cannot be used inside an "on" handler. Use "if" here.', s.span);
            break;
          }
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
            ctl = union(ctl, exprDeps(b.test, flow, scope));
            const inner = cloneFlow(flow);
            walk(b.body, inner, ctl, scope);
            branches.push(inner);
          }
          if (s.otherwise) {
            const inner = cloneFlow(flow);
            walk(s.otherwise, inner, ctl, scope);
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

  // ---- handlers -------------------------------------------------------------
  const handled = new Set<string>();
  const inboxesHandled = new Set<number>();
  for (const h of def.handlers) {
    const scope: Scope = { inHandler: true };
    if (h.kind === 'start') {
      if (handled.has('start')) error('This module already has an "on start" handler.', h.span);
      handled.add('start');
    } else if (h.kind === 'timer') {
      if (timerNamed(h.timer ?? '', h.span)) {
        if (handled.has(`timer ${h.timer}`)) error(`Timer "${h.timer}" already has a handler.`, h.span);
        handled.add(`timer ${h.timer}`);
      }
    } else {
      let port: SymbolInfo | undefined;
      if (h.port !== undefined) {
        const sym = info.symbols.get(h.port);
        if (sym?.kind === 'inbox') port = sym;
        else error(`"${h.port}" is not an inbox of this module. Declare it with "inbox ${h.port}".${suggest(h.port, info.inboxes.map((i) => i.name))}`, h.portSpan ?? h.span);
      } else if (info.inboxes.length === 1) {
        port = info.inboxes[0];
      } else {
        error(
          info.inboxes.length === 0
            ? 'This module has no inbox for messages to arrive at. Declare one with "inbox <name>".'
            : `This module has several inboxes; say which one: on ${h.message} from ${info.inboxes[0].name} then ...`,
          h.span,
        );
      }
      const message = h.message === 'any' ? undefined : types.messages.get(h.message ?? '');
      if (h.message !== 'any' && !message) {
        error(`There is no message named "${h.message}".${suggest(h.message ?? '', types.messages.keys())} Declare it with "message ${h.message}(field, ...)", or use "on any" to handle every message.`, h.messageSpan ?? h.span);
      }
      if (info.symbols.has(h.binding)) error(`"${h.binding}" is already ${article(info.symbols.get(h.binding)!.kind)} of this module. Give the message another name with "as <name>".`, h.span);
      scope.binding = { name: h.binding, message };
      if (port) {
        const key = `${h.message} from ${port.name}`;
        if (handled.has(key)) error(`"${h.message}" arriving at "${port.name}" already has a handler.`, h.span);
        handled.add(key);
        info.handlerPort.set(h, port.offset);
        inboxesHandled.add(port.offset);
      }
      if (message) {
        info.hidden.set(h, info.size);
        info.size += message.fields.length;
      }
    }
    // Outputs keep the values of the last step, so a handler may read them.
    walk(h.body, { deps: new Map(), assigned: new Set(info.outputs.map((o) => o.name)) }, EMPTY, scope);
  }
  for (const inbox of info.inboxes) {
    if (!inboxesHandled.has(inbox.offset)) warn(`Nothing handles messages arriving at inbox "${inbox.name}". Add "on <Message> from ${inbox.name} then ... end".`, def.ports.find((p) => p.name === inbox.name)!.span);
  }

  for (const out of info.outputs) {
    const deps = flow.deps.get(out.name);
    if (!deps) warn(`Output "${out.name}" is never given a value; it will stay at 0.`, out.decl!.span);
    else for (const d of deps) info.feedthrough.add(d);
  }
  for (const st of info.states) {
    if (!assignedStates.has(st.name)) warn(`State "${st.name}" never changes: there is no "rate ${st.name} = ...", "next ${st.name} = ..." or "set ${st.name} = ...".`, st.decl!.span);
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
    case 'set': return read(stmt.value);
    case 'send':
      stmt.args.forEach((a) => read(a.value));
      if (stmt.after) read(stmt.after);
      return;
    case 'startTimer': return read(stmt.duration);
    case 'cancelTimer': return;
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
  return kind === 'input' || kind === 'output' || kind === 'inbox' || kind === 'outbox' ? `an ${kind}` : kind === 'local' ? 'a "let" value' : `a ${kind}`;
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
  enums: ReadonlyMap<string, EnumDef>,
): void {
  switch (expr.type) {
    case 'num':
      return;
    case 'ref': {
      const name = expr.path.join('.');
      if (name === 'pi' || name === 'inf') return;
      if (expr.path.length === 2 && enums.get(expr.path[0])?.members.includes(expr.path[1])) return;
      if (!params.has(name)) {
        error(`The ${decl.kind === 'state' ? 'initial value' : 'default'} of "${decl.name}" can only use numbers and params declared above it; "${name}" is not one of those.`, expr.span);
      }
      return;
    }
    case 'unary':
      return checkConstant(expr.arg, params, decl, error, enums);
    case 'binary':
      checkConstant(expr.left, params, decl, error, enums);
      return checkConstant(expr.right, params, decl, error, enums);
    case 'cond':
      checkConstant(expr.test, params, decl, error, enums);
      checkConstant(expr.then, params, decl, error, enums);
      return checkConstant(expr.otherwise, params, decl, error, enums);
    case 'call':
      if (!isPure(expr.name)) {
        error(`${expr.name}() cannot be used in the ${decl.kind === 'state' ? 'initial value' : 'default'} of "${decl.name}".`, expr.span);
        return;
      }
      checkArity(expr.name, expr.args.length, PURE[expr.name].min, PURE[expr.name].max, PURE[expr.name].signature, expr.span, error);
      for (const a of expr.args) checkConstant(a, params, decl, error, enums);
  }
}
