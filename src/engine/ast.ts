// Abstract syntax tree for SimLang, the simulator's pseudo-language.
//
// A source text holds any number of definitions. A `module` describes one
// reusable system function (inputs, outputs, parameters, state and behaviour).
// A `system` pulls modules (and other systems) together and wires them up.

export interface Span {
  /** 1-based line */
  line: number;
  /** 1-based column */
  col: number;
  offset: number;
  length: number;
}

export type Severity = 'error' | 'warning';

export interface Diagnostic {
  severity: Severity;
  message: string;
  span: Span;
  /** Name of the definition the problem belongs to, when known. */
  def?: string;
}

// ---------------------------------------------------------------- expressions

export type Expr =
  | { type: 'num'; value: number; span: Span }
  | { type: 'ref'; path: string[]; span: Span }
  | { type: 'unary'; op: '-' | 'not'; arg: Expr; span: Span }
  | { type: 'binary'; op: BinaryOp; left: Expr; right: Expr; span: Span }
  | { type: 'call'; name: string; args: Expr[]; span: Span }
  | { type: 'cond'; test: Expr; then: Expr; otherwise: Expr; span: Span };

export type BinaryOp =
  | '+' | '-' | '*' | '/' | '%' | '^'
  | '<' | '<=' | '>' | '>=' | '==' | '!='
  | 'and' | 'or';

// ----------------------------------------------------------------- statements

export type Stmt =
  | { type: 'assign'; target: string; value: Expr; span: Span }
  | { type: 'let'; name: string; value: Expr; span: Span }
  | { type: 'rate'; target: string; value: Expr; span: Span }
  | { type: 'next'; target: string; value: Expr; span: Span }
  | { type: 'if'; branches: { test: Expr; body: Stmt[] }[]; otherwise?: Stmt[]; span: Span }
  | { type: 'when'; test: Expr; body: Stmt[]; span: Span }
  | { type: 'emit'; message: string; value?: Expr; span: Span }
  /** Send a new message, or (with `forward`) pass on the one being handled. */
  | { type: 'send'; message?: string; messageSpan: Span; args: UseArg[]; forward?: string; port: string; portSpan: Span; after?: Expr; span: Span }
  /** Change a state immediately. Only inside an `on ...` handler. */
  | { type: 'set'; target: string; value: Expr; span: Span }
  | { type: 'startTimer'; timer: string; duration: Expr; repeat: boolean; span: Span }
  | { type: 'cancelTimer'; timer: string; span: Span };

// --------------------------------------------------------------- declarations

export type DeclKind = 'input' | 'output' | 'param' | 'state';

export interface Decl {
  kind: DeclKind;
  name: string;
  /** Default (input, param), initial value (state) or definition (system output). */
  init?: Expr;
  /** Suggested range, used for sliders: `from <min> to <max>`. */
  min?: Expr;
  max?: Expr;
  unit?: string;
  doc?: string;
  span: Span;
}

/** A port that messages arrive at (inbox) or leave from (outbox). */
export interface PortDecl {
  kind: 'inbox' | 'outbox';
  name: string;
  doc?: string;
  span: Span;
}

export interface TimerDecl {
  name: string;
  doc?: string;
  span: Span;
}

/** Code that runs when something happens: a message arrives, a timer runs out, or the run starts. */
export interface Handler {
  kind: 'message' | 'timer' | 'start';
  /** Message type name, or "any". */
  message?: string;
  messageSpan?: Span;
  /** Inbox the message arrives at. May be left out when the module has exactly one. */
  port?: string;
  portSpan?: Span;
  /** Name the message's fields are read through, e.g. msg.aspect. */
  binding: string;
  timer?: string;
  body: Stmt[];
  span: Span;
}

export interface ModuleDef {
  type: 'module';
  name: string;
  about?: string;
  category?: string;
  decls: Decl[];
  ports: PortDecl[];
  timers: TimerDecl[];
  handlers: Handler[];
  body: Stmt[];
  span: Span;
  nameSpan: Span;
  /** Exact source text of the definition; used to detect unchanged modules on hot reload. */
  text: string;
}

// -------------------------------------------------------------------- systems

export interface UseArg {
  name: string;
  value: Expr;
  span: Span;
}

export interface UseStmt {
  defName: string;
  defSpan: Span;
  instName: string;
  args: UseArg[];
  span: Span;
}

export interface ConnectStmt {
  from: Expr;
  to: { path: string[]; span: Span };
  /** Link properties of a message connection: delay, jitter, loss. */
  props: UseArg[];
  span: Span;
}

export interface ChartSeries {
  path: string[];
  label?: string;
  span: Span;
}

export interface ChartStmt {
  kind: 'time' | 'phase';
  title: string;
  series: ChartSeries[];
  span: Span;
}

export type Method = 'euler' | 'rk4';

export interface SystemSettings {
  timestep?: number;
  method?: Method;
  speed?: number;
  seed?: number;
  stopAt?: number;
  /** Span of simulated time the charts show by default. */
  window?: number;
}

export interface SystemDef {
  type: 'system';
  name: string;
  about?: string;
  category?: string;
  settings: SystemSettings;
  /** params, inputs and outputs of the system itself */
  decls: Decl[];
  /** message ports of the system itself */
  ports: PortDecl[];
  uses: UseStmt[];
  connects: ConnectStmt[];
  charts: ChartStmt[];
  span: Span;
  nameSpan: Span;
  text: string;
}

// ------------------------------------------------------------ messages, enums

export interface MessageField {
  name: string;
  /** Name of an enum whose member names label this field's values. */
  enumName?: string;
  span: Span;
}

/** A kind of message that modules can send to each other. */
export interface MessageDef {
  type: 'message';
  name: string;
  about?: string;
  fields: MessageField[];
  span: Span;
  nameSpan: Span;
  text: string;
}

/** Named whole-number values: `enum Aspect: Stop, Approach, Clear` gives Aspect.Stop = 0, ... */
export interface EnumDef {
  type: 'enum';
  name: string;
  members: string[];
  span: Span;
  nameSpan: Span;
  text: string;
}

export type Definition = ModuleDef | SystemDef | MessageDef | EnumDef;
