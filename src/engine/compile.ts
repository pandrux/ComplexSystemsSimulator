// Turns expressions and statements into JavaScript closures bound to memory slots.
// Each module instance is compiled separately, so every read and write is a
// direct index into one Float64Array.

import type { Expr, Span, Stmt } from './ast';
import { INTRINSICS, PURE, isIntrinsic, isPure } from './builtins';
import type { DelayLine, Mem, MsgType } from './memory';

export type Num = () => number;
export type Action = () => void;

export interface CompileEnv {
  mem: Mem;
  /** Slot holding the value of a name, or undefined when the name is unknown here. */
  slotOf(name: string): number | undefined;
  /** Value of a named constant such as Aspect.Stop, when the path is one. */
  constOf?(path: string[]): number | undefined;
  /** True while compiling an "on ..." handler, which runs at a moment rather than every step. */
  inHandler?: boolean;
  /** Memory available to `when` and memory functions. Absent in constant contexts. */
  instance?: {
    path: string;
    /** Position of this instance among all instances of the simulation. */
    index: number;
    /** First memory slot of a timer, and its position among the module's timers. */
    timer(name: string): { slot: number; index: number } | undefined;
    outbox(name: string): number;
    messageType(name: string): MsgType | undefined;
    hiddenSlot(node: object): number;
    delayLine(node: object): DelayLine;
    /** Called once per continuous hidden state (integral, smooth). */
    addContinuous(slot: number): void;
    /** Runs on every reset, in order. */
    onReset(action: Action): void;
  };
  error(message: string, span: Span): void;
}

const truthy = (x: number) => x !== 0 && x === x;

export function compileExpr(expr: Expr, env: CompileEnv): Num {
  const mem = env.mem;
  const V = mem.V;
  switch (expr.type) {
    case 'num': {
      const value = expr.value;
      return () => value;
    }
    case 'ref': {
      const constant = env.constOf?.(expr.path);
      if (constant !== undefined) return () => constant;
      const name = expr.path.join('.');
      if (name === 'time' || name === 't') return () => mem.time;
      if (name === 'dt') return () => mem.dt;
      if (name === 'pi') return () => Math.PI;
      if (name === 'inf') return () => Infinity;
      const slot = env.slotOf(name);
      if (slot === undefined) {
        env.error(`Unknown name "${name}".`, expr.span);
        return () => NaN;
      }
      return () => V[slot];
    }
    case 'unary': {
      const arg = compileExpr(expr.arg, env);
      return expr.op === '-' ? () => -arg() : () => (truthy(arg()) ? 0 : 1);
    }
    case 'binary': {
      const a = compileExpr(expr.left, env);
      const b = compileExpr(expr.right, env);
      switch (expr.op) {
        case '+': return () => a() + b();
        case '-': return () => a() - b();
        case '*': return () => a() * b();
        case '/': return () => a() / b();
        case '%': return () => { const x = a(); const y = b(); return x - y * Math.floor(x / y); };
        case '^': return () => Math.pow(a(), b());
        case '<': return () => (a() < b() ? 1 : 0);
        case '<=': return () => (a() <= b() ? 1 : 0);
        case '>': return () => (a() > b() ? 1 : 0);
        case '>=': return () => (a() >= b() ? 1 : 0);
        case '==': return () => (a() === b() ? 1 : 0);
        case '!=': return () => (a() !== b() ? 1 : 0);
        case 'and': return () => (truthy(a()) && truthy(b()) ? 1 : 0);
        case 'or': return () => (truthy(a()) || truthy(b()) ? 1 : 0);
      }
      break;
    }
    case 'cond': {
      const test = compileExpr(expr.test, env);
      const yes = compileExpr(expr.then, env);
      const no = compileExpr(expr.otherwise, env);
      return () => (truthy(test()) ? yes() : no());
    }
    case 'call':
      return compileCall(expr, env);
  }
  return () => NaN;
}

function compileCall(expr: Extract<Expr, { type: 'call' }>, env: CompileEnv): Num {
  const mem = env.mem;
  const V = mem.V;
  const R = mem.R;
  if (expr.name === 'remaining' || expr.name === 'running') {
    const arg = expr.args[0];
    const timer = env.instance && arg?.type === 'ref' ? env.instance.timer(arg.path[0]) : undefined;
    if (!timer) {
      env.error(`${expr.name}() takes the name of a timer.`, expr.span);
      return () => NaN;
    }
    const slot = timer.slot;
    return expr.name === 'running'
      ? () => (V[slot] === Infinity ? 0 : 1)
      : () => (V[slot] === Infinity ? 0 : Math.max(0, V[slot] - mem.time));
  }

  const args = expr.args.map((a) => compileExpr(a, env));

  if (isPure(expr.name)) {
    const fn = PURE[expr.name].fn;
    if (args.length < PURE[expr.name].min || args.length > PURE[expr.name].max) {
      env.error(`${expr.name}() got the wrong number of arguments. Usage: ${PURE[expr.name].signature}.`, expr.span);
      return () => NaN;
    }
    switch (args.length) {
      case 1: { const [a] = args; return () => fn(a()); }
      case 2: { const [a, b] = args; return () => fn(a(), b()); }
      case 3: { const [a, b, c] = args; return () => fn(a(), b(), c()); }
      default: {
        const buf = new Array<number>(args.length);
        return () => {
          for (let i = 0; i < args.length; i++) buf[i] = args[i]();
          return fn(...buf);
        };
      }
    }
  }

  if (!isIntrinsic(expr.name)) {
    env.error(`Unknown function "${expr.name}".`, expr.span);
    return () => NaN;
  }
  const spec = INTRINSICS[expr.name];
  if (args.length < spec.min || args.length > spec.max) {
    env.error(`${expr.name}() got the wrong number of arguments. Usage: ${spec.signature}.`, expr.span);
    return () => NaN;
  }
  const inst = env.instance;
  if (!inst) {
    env.error(`${expr.name}() keeps memory between steps and cannot be used in a default, initial value or "with" setting.`, expr.span);
    return () => NaN;
  }

  switch (expr.name) {
    case 'integral': {
      const h = inst.hiddenSlot(expr);
      const [x, init] = args;
      inst.addContinuous(h);
      inst.onReset(() => { V[h] = init ? init() : 0; });
      return () => {
        if (mem.record) R[h] = x();
        return V[h];
      };
    }
    case 'smooth': {
      const h = inst.hiddenSlot(expr);
      const [x, tau, init] = args;
      inst.addContinuous(h);
      inst.onReset(() => { V[h] = init ? init() : NaN; });
      return () => {
        const xv = x();
        let y = V[h];
        if (y !== y) {
          y = xv;
          V[h] = y;
        }
        // A time constant shorter than the timestep would be unstable; treat it as "one step".
        if (mem.record) R[h] = (xv - y) / Math.max(tau(), mem.dt);
        return y;
      };
    }
    case 'previous': {
      const h = inst.hiddenSlot(expr);
      const [x, init] = args;
      inst.onReset(() => { V[h] = init ? init() : NaN; });
      return () => {
        const xv = x();
        let p = V[h];
        if (p !== p) {
          p = xv;
          V[h] = p;
        }
        if (mem.major && mem.record) mem.setNext(h, xv);
        return p;
      };
    }
    case 'derivative': {
      const h = inst.hiddenSlot(expr);
      const [x] = args;
      inst.onReset(() => { V[h] = NaN; });
      return () => {
        const xv = x();
        const p = V[h];
        if (mem.major && mem.record) mem.setNext(h, xv);
        return p !== p ? 0 : (xv - p) / mem.dt;
      };
    }
    case 'delay': {
      const line = inst.delayLine(expr);
      const [x, duration, init] = args;
      inst.onReset(() => line.clear());
      return () => {
        const xv = x();
        const d = Math.max(0, duration());
        if (mem.major && mem.record) {
          line.pending = xv;
          line.horizon = d;
          if (!line.hasPending) {
            line.hasPending = true;
            mem.pendingDelays.push(line);
          }
        }
        if (d === 0) return xv;
        return line.read(mem.time - d, init ? init() : line.first ?? xv);
      };
    }
    case 'random':
    case 'normal': {
      const gaussian = expr.name === 'normal';
      if (env.inHandler) {
        // In a handler every call is a fresh draw: there is no "step" to hold it over.
        const fresh = gaussian ? () => mem.gaussian() : () => mem.random();
        if (args.length === 0) return fresh;
        if (args.length === 1) {
          const [a] = args;
          return gaussian ? () => a() + fresh() : () => a() * fresh();
        }
        const [a, b] = args;
        return gaussian ? () => a() + b() * fresh() : () => { const lo = a(); return lo + (b() - lo) * fresh(); };
      }
      const h = inst.hiddenSlot(expr);
      inst.onReset(() => { V[h + 1] = -1; });
      const draw = () => {
        if (V[h + 1] !== mem.step) {
          V[h] = gaussian ? mem.gaussian() : mem.random();
          V[h + 1] = mem.step;
        }
        return V[h];
      };
      if (args.length === 0) return draw;
      if (args.length === 1) {
        // random(high) / normal(mean)
        const [a] = args;
        return gaussian ? () => a() + draw() : () => a() * draw();
      }
      const [a, b] = args;
      return gaussian
        ? () => a() + b() * draw()
        : () => { const lo = a(); return lo + (b() - lo) * draw(); };
    }
  }
}

export interface StatementEnv extends CompileEnv {
  instance: NonNullable<CompileEnv['instance']>;
  /** Slot of a state, output or local declared by the module. */
  targetSlot(name: string): number;
}

/** Compile each statement separately, so the scheduler can run subsets of a module. */
export function compileStatements(stmts: Stmt[], env: StatementEnv): Action[] {
  return stmts.map((s) => compileStatement(s, env));
}

export function sequence(actions: Action[]): Action {
  if (actions.length === 0) return () => {};
  if (actions.length === 1) return actions[0];
  const n = actions.length;
  return () => {
    for (let i = 0; i < n; i++) actions[i]();
  };
}

export function compileBlock(stmts: Stmt[], env: StatementEnv): Action {
  const actions = stmts.map((s) => compileStatement(s, env));
  if (actions.length === 0) return () => {};
  if (actions.length === 1) return actions[0];
  const n = actions.length;
  return () => {
    for (let i = 0; i < n; i++) actions[i]();
  };
}

function compileStatement(stmt: Stmt, env: StatementEnv): Action {
  const mem = env.mem;
  const V = mem.V;
  const R = mem.R;
  switch (stmt.type) {
    case 'assign':
    case 'let': {
      const slot = env.targetSlot(stmt.type === 'let' ? stmt.name : stmt.target);
      const value = compileExpr(stmt.value, env);
      return () => { V[slot] = value(); };
    }
    case 'rate': {
      const slot = env.targetSlot(stmt.target);
      const value = compileExpr(stmt.value, env);
      return () => { if (mem.record) R[slot] = value(); };
    }
    case 'next': {
      const slot = env.targetSlot(stmt.target);
      const value = compileExpr(stmt.value, env);
      return () => { if (mem.major && mem.record) mem.setNext(slot, value()); };
    }
    case 'emit': {
      const value = stmt.value ? compileExpr(stmt.value, env) : undefined;
      const message = stmt.message;
      const source = env.instance.path;
      return () => {
        if (mem.major && mem.record) {
          mem.events.push({ time: mem.time, source, message, value: value ? value() : undefined, kind: 'event' });
        }
      };
    }
    case 'set': {
      const slot = env.targetSlot(stmt.target);
      const value = compileExpr(stmt.value, env);
      return () => { V[slot] = value(); };
    }
    case 'send': {
      const leaf = env.instance.index;
      const outbox = env.instance.outbox(stmt.port);
      const after = stmt.after ? compileExpr(stmt.after, env) : undefined;
      if (stmt.forward !== undefined) {
        return () => {
          if (mem.major && mem.record) mem.host?.forward(leaf, outbox, after ? Math.max(0, after()) : 0);
        };
      }
      const type = env.instance.messageType(stmt.message ?? '');
      if (!type) {
        env.error(`There is no message named "${stmt.message}".`, stmt.messageSpan);
        return () => {};
      }
      // One closure per field, in the message's own field order; unset fields are 0.
      const fields = type.fields.map((f) => {
        const arg = stmt.args.find((a) => a.name === f.name);
        return arg ? compileExpr(arg.value, env) : undefined;
      });
      return () => {
        if (!(mem.major && mem.record)) return;
        const values = new Array<number>(fields.length);
        for (let i = 0; i < fields.length; i++) values[i] = fields[i] ? fields[i]!() : 0;
        mem.host?.post(leaf, outbox, type, values, after ? Math.max(0, after()) : 0);
      };
    }
    case 'startTimer': {
      const leaf = env.instance.index;
      const timer = env.instance.timer(stmt.timer)?.index ?? 0;
      const duration = compileExpr(stmt.duration, env);
      const repeat = stmt.repeat;
      return () => { if (mem.major && mem.record) mem.host?.startTimer(leaf, timer, duration(), repeat); };
    }
    case 'cancelTimer': {
      const leaf = env.instance.index;
      const timer = env.instance.timer(stmt.timer)?.index ?? 0;
      return () => { if (mem.major && mem.record) mem.host?.cancelTimer(leaf, timer); };
    }
    case 'when': {
      const h = env.instance.hiddenSlot(stmt);
      const test = compileExpr(stmt.test, env);
      const body = compileBlock(stmt.body, env);
      env.instance.onReset(() => { V[h] = 0; });
      return () => {
        if (!mem.major) return;
        const now = truthy(test());
        if (now && V[h] === 0) body();
        if (mem.record) mem.setNext(h, now ? 1 : 0);
      };
    }
    case 'if': {
      const tests = stmt.branches.map((b) => compileExpr(b.test, env));
      const bodies = stmt.branches.map((b) => compileBlock(b.body, env));
      const otherwise = stmt.otherwise ? compileBlock(stmt.otherwise, env) : undefined;
      if (tests.length === 1) {
        const test = tests[0];
        const body = bodies[0];
        return otherwise
          ? () => { if (truthy(test())) body(); else otherwise(); }
          : () => { if (truthy(test())) body(); };
      }
      return () => {
        for (let i = 0; i < tests.length; i++) {
          if (truthy(tests[i]())) {
            bodies[i]();
            return;
          }
        }
        if (otherwise) otherwise();
      };
    }
  }
}
