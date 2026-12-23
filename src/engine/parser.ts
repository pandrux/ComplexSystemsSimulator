import type {
  BinaryOp, ChartSeries, ChartStmt, ConnectStmt, Decl, DeclKind, Definition, Diagnostic, EnumDef, Expr,
  Handler, MessageDef, MessageField, ModuleDef, PortDecl, Span, Stmt, SystemDef, UseArg, UseStmt,
} from './ast';
import { tokenize, type Token } from './lexer';

/** Words that can never be used as names. */
export const RESERVED = new Set([
  'module', 'system', 'end', 'input', 'output', 'param', 'state', 'let', 'rate', 'next',
  'if', 'then', 'else', 'when', 'emit', 'and', 'or', 'not', 'true', 'false', 'use', 'connect',
  'time', 't', 'dt', 'pi', 'inf',
]);

/** Default instance name for a module: Tank -> tank, PID -> pid, SIRModel -> sirModel. */
export function instanceNameFor(defName: string): string {
  const caps = /^[A-Z]+/.exec(defName)?.[0] ?? '';
  if (caps.length === 0) return defName;
  const lead = caps.length === defName.length || caps.length === 1 ? caps.length : caps.length - 1;
  return defName.slice(0, lead).toLowerCase() + defName.slice(lead);
}

class ParseError extends Error {
  constructor(message: string, public span: Span) {
    super(message);
  }
}

export interface ParseResult {
  definitions: Definition[];
  diagnostics: Diagnostic[];
}

export function parse(source: string): ParseResult {
  const { tokens, diagnostics } = tokenize(source);
  const parser = new Parser(source, tokens, diagnostics);
  const definitions = parser.parseProgram();
  return { definitions, diagnostics };
}

class Parser {
  private pos = 0;
  private current = '';

  constructor(private source: string, private tokens: Token[], private diagnostics: Diagnostic[]) {}

  // ------------------------------------------------------------ token helpers

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }
  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return tok;
  }
  private isWord(word: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === 'ident' && tok.text === word;
  }
  private isOp(op: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === 'op' && tok.text === op;
  }
  private matchWord(word: string): boolean {
    if (this.isWord(word)) {
      this.advance();
      return true;
    }
    return false;
  }
  private matchOp(op: string): boolean {
    if (this.isOp(op)) {
      this.advance();
      return true;
    }
    return false;
  }
  private describe(tok: Token): string {
    if (tok.kind === 'eof') return 'the end of the text';
    if (tok.kind === 'nl') return 'the end of the line';
    if (tok.kind === 'str') return `"${tok.text}"`;
    if (tok.kind === 'unit') return `[${tok.text}]`;
    return `"${tok.text}"`;
  }
  private fail(message: string, tok = this.peek()): never {
    throw new ParseError(message, tok.span);
  }
  private expectWord(word: string, context: string): Token {
    if (!this.isWord(word)) this.fail(`Expected "${word}" ${context}, but found ${this.describe(this.peek())}.`);
    return this.advance();
  }
  private expectOp(op: string, context: string): Token {
    if (!this.isOp(op)) this.fail(`Expected "${op}" ${context}, but found ${this.describe(this.peek())}.`);
    return this.advance();
  }
  private expectName(what: string): Token {
    const tok = this.peek();
    if (tok.kind !== 'ident') this.fail(`Expected ${what}, but found ${this.describe(tok)}.`);
    if (RESERVED.has(tok.text)) this.fail(`"${tok.text}" is a reserved word and cannot be used as ${what}.`);
    return this.advance();
  }
  private expectString(what: string): Token {
    const tok = this.peek();
    if (tok.kind !== 'str') this.fail(`Expected ${what} in double quotes, but found ${this.describe(tok)}.`);
    return this.advance();
  }
  private endOfStatement(): void {
    const tok = this.peek();
    if (tok.kind === 'nl') {
      this.advance();
      return;
    }
    if (tok.kind === 'eof') return;
    this.fail(`Unexpected ${this.describe(tok)}. Start a new line for the next statement.`);
  }
  private skipNewlines(): void {
    while (this.peek().kind === 'nl') this.advance();
  }
  /** Error recovery: drop the rest of the current line. */
  private skipLine(): void {
    while (this.peek().kind !== 'nl' && this.peek().kind !== 'eof') this.advance();
    this.skipNewlines();
  }
  private report(err: unknown): void {
    if (!(err instanceof ParseError)) throw err;
    this.diagnostics.push({ severity: 'error', message: err.message, span: err.span, def: this.current || undefined });
  }
  private spanFrom(start: Span): Span {
    const prev = this.tokens[Math.max(0, this.pos - 1)];
    const end = prev.span.offset + prev.span.length;
    return { ...start, length: Math.max(1, end - start.offset) };
  }

  // ------------------------------------------------------------------ program

  parseProgram(): Definition[] {
    const defs: Definition[] = [];
    this.skipNewlines();
    while (this.peek().kind !== 'eof') {
      try {
        if (this.isWord('module')) defs.push(this.parseModule());
        else if (this.isWord('system')) defs.push(this.parseSystem());
        else if (this.isWord('message')) defs.push(this.parseMessage());
        else if (this.isWord('enum')) defs.push(this.parseEnum());
        else this.fail(`Expected "module", "system", "message" or "enum" to start a definition, but found ${this.describe(this.peek())}.`);
      } catch (err) {
        this.report(err);
        this.skipLine();
      }
      this.skipNewlines();
    }
    return defs;
  }

  private atDefinitionBoundary(): boolean {
    if (this.peek().kind === 'eof' || this.isWord('module') || this.isWord('system')) return true;
    // "message Name" and "enum Name" start a definition; "message = 1" is an ordinary statement.
    return (this.isWord('message') || this.isWord('enum')) && this.peek(1).kind === 'ident';
  }

  // ----------------------------------------------------------- message, enum

  private parseMessage(): MessageDef {
    const start = this.advance();
    const nameTok = this.expectName('a message name');
    this.current = nameTok.text;
    const fields: MessageField[] = [];
    if (this.matchOp('(')) {
      if (!this.isOp(')')) {
        do {
          const field = this.expectName('a field name');
          const item: MessageField = { name: field.text, span: field.span };
          if (this.matchOp(':')) item.enumName = this.expectName('the name of an enum').text;
          if (fields.some((f) => f.name === item.name)) this.fail(`Field "${item.name}" is listed twice.`, field);
          fields.push(item);
        } while (this.matchOp(','));
      }
      this.expectOp(')', 'to close the list of fields');
    }
    const about = this.peek().kind === 'str' ? this.advance().text : undefined;
    this.endOfStatement();
    const span = this.spanFrom(start.span);
    this.current = '';
    return { type: 'message', name: nameTok.text, about, fields, span, nameSpan: nameTok.span, text: this.source.slice(span.offset, span.offset + span.length) };
  }

  private parseEnum(): EnumDef {
    const start = this.advance();
    const nameTok = this.expectName('an enum name');
    this.current = nameTok.text;
    this.expectOp(':', 'after the enum name (for example: enum Aspect: Stop, Approach, Clear)');
    const members: string[] = [];
    do {
      const member = this.expectName('a value name');
      if (members.includes(member.text)) this.fail(`"${member.text}" is listed twice.`, member);
      members.push(member.text);
    } while (this.matchOp(','));
    this.endOfStatement();
    const span = this.spanFrom(start.span);
    this.current = '';
    return { type: 'enum', name: nameTok.text, members, span, nameSpan: nameTok.span, text: this.source.slice(span.offset, span.offset + span.length) };
  }

  private closeDefinition(kind: string, name: string, start: Token): void {
    if (this.matchWord('end')) {
      if (this.peek().kind !== 'nl' && this.peek().kind !== 'eof') {
        this.report(new ParseError(`Unexpected ${this.describe(this.peek())} after "end".`, this.peek().span));
        this.skipLine();
      }
    } else {
      this.diagnostics.push({
        severity: 'error',
        message: `The ${kind} "${name}" is missing its closing "end".`,
        span: start.span,
        def: name,
      });
    }
  }

  // ------------------------------------------------------------------- module

  private parseModule(): ModuleDef {
    const start = this.advance();
    const nameTok = this.expectName('a module name');
    this.current = nameTok.text;
    const def: ModuleDef = {
      type: 'module', name: nameTok.text, decls: [], ports: [], timers: [], handlers: [], body: [],
      span: start.span, nameSpan: nameTok.span, text: '',
    };
    this.endOfStatement();
    this.skipNewlines();
    while (!this.atDefinitionBoundary() && !this.isWord('end')) {
      try {
        if (this.isWord('about') && this.peek(1).kind === 'str') {
          this.advance();
          def.about = this.advance().text;
          this.endOfStatement();
        } else if (this.isWord('category') && this.peek(1).kind === 'str') {
          this.advance();
          def.category = this.advance().text;
          this.endOfStatement();
        } else if (this.isDeclStart()) {
          const decl = this.parseDecl();
          if (decl.kind === 'output' && decl.init) {
            // `output y = expr` declares the output and defines it in one line.
            def.body.push({ type: 'assign', target: decl.name, value: decl.init, span: decl.span });
            decl.init = undefined;
          }
          def.decls.push(decl);
          this.endOfStatement();
        } else if (this.isPortStart()) {
          def.ports.push(this.parsePort());
          this.endOfStatement();
        } else if (this.isWord('timer') && this.peek(1).kind === 'ident' && !this.isOp('=', 2)) {
          this.advance();
          const name = this.expectName('a name for this timer');
          const doc = this.peek().kind === 'str' ? this.advance().text : undefined;
          def.timers.push({ name: name.text, doc, span: name.span });
          this.endOfStatement();
        } else if (this.isWord('on') && this.peek(1).kind === 'ident') {
          def.handlers.push(this.parseHandler());
        } else if (this.isWord('use') || this.isWord('connect')) {
          this.fail(`"${this.peek().text}" belongs in a system, not in a module. A module describes one function; a system wires modules together.`);
        } else {
          def.body.push(this.parseStatement());
        }
      } catch (err) {
        this.report(err);
        this.skipLine();
      }
      this.skipNewlines();
    }
    this.closeDefinition('module', def.name, start);
    def.span = this.spanFrom(start.span);
    def.text = this.source.slice(def.span.offset, def.span.offset + def.span.length);
    this.current = '';
    return def;
  }

  private isPortStart(): boolean {
    return (this.isWord('inbox') || this.isWord('outbox')) && this.peek(1).kind === 'ident';
  }

  private parsePort(): PortDecl {
    const kind = this.advance().text as 'inbox' | 'outbox';
    const name = this.expectName(`a name for this ${kind}`);
    const doc = this.peek().kind === 'str' ? this.advance().text : undefined;
    return { kind, name: name.text, doc, span: name.span };
  }

  /**
   * on start then ... end
   * on timer <name> then ... end
   * on <Message | any> [from <inbox>] [as <name>] then ... end
   */
  private parseHandler(): Handler {
    const start = this.advance();
    const what = this.advance();
    const handler: Handler = { kind: 'message', binding: 'msg', body: [], span: start.span };
    if (what.text === 'start' && this.isWord('then')) {
      handler.kind = 'start';
    } else if (what.text === 'timer' && this.peek().kind === 'ident' && !this.isWord('then') && !this.isWord('from') && !this.isWord('as')) {
      handler.kind = 'timer';
      handler.timer = this.expectName('the name of a timer').text;
    } else {
      if (RESERVED.has(what.text)) this.fail(`Expected a message name, "any", "timer" or "start" after "on", but found "${what.text}".`, what);
      handler.message = what.text;
      handler.messageSpan = what.span;
      if (this.matchWord('from')) {
        const port = this.expectName('the name of an inbox');
        handler.port = port.text;
        handler.portSpan = port.span;
      }
      if (this.matchWord('as')) handler.binding = this.expectName('a name for the message').text;
    }
    this.expectWord('then', 'to begin what happens (on ... then ... end)');
    this.endOfStatement();
    handler.body = this.parseBlock(['end'], start, 'on');
    this.expectWord('end', 'to close the "on" block');
    this.endOfStatement();
    return handler;
  }

  private isDeclStart(): boolean {
    const tok = this.peek();
    return tok.kind === 'ident' && (tok.text === 'input' || tok.text === 'output' || tok.text === 'param' || tok.text === 'state');
  }

  private parseDecl(): Decl {
    const kindTok = this.advance();
    const kind = kindTok.text as DeclKind;
    const nameTok = this.expectName(`a name for this ${kind}`);
    const decl: Decl = { kind, name: nameTok.text, span: nameTok.span };
    if (this.matchOp('=')) decl.init = this.parseExpr();
    if (this.isWord('from')) {
      this.advance();
      decl.min = this.parseExpr();
      this.expectWord('to', 'to finish the range (from <low> to <high>)');
      decl.max = this.parseExpr();
    }
    if (this.peek().kind === 'unit') decl.unit = this.advance().text;
    if (this.peek().kind === 'str') decl.doc = this.advance().text;
    return decl;
  }

  // --------------------------------------------------------------- statements

  private parseBlock(terminators: string[], opener: Token, what: string): Stmt[] {
    const body: Stmt[] = [];
    this.skipNewlines();
    for (;;) {
      if (this.atDefinitionBoundary()) {
        throw new ParseError(`This "${what}" block is missing its closing "end".`, opener.span);
      }
      if (terminators.some((word) => this.isWord(word))) return body;
      try {
        body.push(this.parseStatement());
      } catch (err) {
        this.report(err);
        this.skipLine();
      }
      this.skipNewlines();
    }
  }

  private parseStatement(): Stmt {
    const tok = this.peek();
    if (tok.kind !== 'ident') this.fail(`Expected a statement, but found ${this.describe(tok)}.`);

    switch (tok.text) {
      case 'let': {
        this.advance();
        const name = this.expectName('a name for this local value');
        this.expectOp('=', 'after the name');
        const value = this.parseExpr();
        this.endOfStatement();
        return { type: 'let', name: name.text, value, span: name.span };
      }
      case 'rate':
      case 'next': {
        this.advance();
        const name = this.expectName('the name of a state');
        this.expectOp('=', `after "${tok.text} ${name.text}"`);
        const value = this.parseExpr();
        this.endOfStatement();
        return { type: tok.text as 'rate' | 'next', target: name.text, value, span: name.span };
      }
      case 'emit': {
        this.advance();
        const message = this.expectString('an event message');
        const value = this.matchOp(',') ? this.parseExpr() : undefined;
        this.endOfStatement();
        return { type: 'emit', message: message.text, value, span: this.spanFrom(tok.span) };
      }
      case 'when': {
        this.advance();
        const test = this.parseExpr();
        this.expectWord('then', 'after the condition');
        this.endOfStatement();
        const body = this.parseBlock(['end'], tok, 'when');
        this.expectWord('end', 'to close the "when" block');
        this.endOfStatement();
        return { type: 'when', test, body, span: tok.span };
      }
      case 'if': {
        this.advance();
        const branches: { test: Expr; body: Stmt[] }[] = [];
        let otherwise: Stmt[] | undefined;
        let test = this.parseExpr();
        for (;;) {
          this.expectWord('then', 'after the condition');
          this.endOfStatement();
          const body = this.parseBlock(['end', 'else'], tok, 'if');
          branches.push({ test, body });
          if (this.matchWord('else')) {
            if (this.matchWord('if')) {
              test = this.parseExpr();
              continue;
            }
            this.endOfStatement();
            otherwise = this.parseBlock(['end'], tok, 'if');
          }
          break;
        }
        this.expectWord('end', 'to close the "if" block');
        this.endOfStatement();
        return { type: 'if', branches, otherwise, span: tok.span };
      }
    }

    if (RESERVED.has(tok.text)) this.fail(`Unexpected "${tok.text}" at the start of a statement.`);

    // These words only act as keywords in the positions below, so they stay usable as names.
    const second = this.peek(1);
    if (tok.text === 'send' && second.kind === 'ident') return this.parseSend();
    if (tok.text === 'set' && second.kind === 'ident' && this.isOp('=', 2)) {
      this.advance();
      const name = this.expectName('the name of a state');
      this.advance();
      const value = this.parseExpr();
      this.endOfStatement();
      return { type: 'set', target: name.text, value, span: name.span };
    }
    if (tok.text === 'start' && second.kind === 'ident' && (this.isWord('for', 2) || this.isWord('every', 2))) {
      this.advance();
      const name = this.advance();
      const repeat = this.advance().text === 'every';
      const duration = this.parseExpr();
      this.endOfStatement();
      return { type: 'startTimer', timer: name.text, duration, repeat, span: name.span };
    }
    if (tok.text === 'start' && second.kind === 'ident' && (this.peek(2).kind === 'nl' || this.peek(2).kind === 'eof')) {
      this.fail(`Say how long the timer runs: "start ${second.text} for 10" (once) or "start ${second.text} every 10" (repeating).`);
    }
    if (tok.text === 'cancel' && second.kind === 'ident' && (this.peek(2).kind === 'nl' || this.peek(2).kind === 'eof')) {
      this.advance();
      const name = this.advance();
      this.endOfStatement();
      return { type: 'cancelTimer', timer: name.text, span: name.span };
    }

    // x = expr   or   x' = expr  (shorthand for `rate x = expr`)
    const name = this.advance();
    if (this.matchOp("'")) {
      this.expectOp('=', `after "${name.text}'"`);
      const value = this.parseExpr();
      this.endOfStatement();
      return { type: 'rate', target: name.text, value, span: name.span };
    }
    if (!this.isOp('=')) {
      this.fail(`Expected "=" after "${name.text}". Statements look like "name = expression", "rate name = expression" or "next name = expression".`);
    }
    this.advance();
    const value = this.parseExpr();
    this.endOfStatement();
    return { type: 'assign', target: name.text, value, span: name.span };
  }

  /**
   * send <Message>(field = value, ...) to <outbox> [after <delay>]
   * send <name> to <outbox> [after <delay>]      (passes on the message being handled)
   */
  private parseSend(): Stmt {
    const start = this.advance();
    const what = this.expectName('a message name');
    const args: UseArg[] = [];
    let forward: string | undefined;
    if (this.matchOp('(')) {
      if (!this.isOp(')')) {
        do {
          const name = this.expectName('a field name');
          this.expectOp('=', `after "${name.text}" (fields are written as name = value)`);
          args.push({ name: name.text, value: this.parseExpr(), span: name.span });
        } while (this.matchOp(','));
      }
      this.expectOp(')', 'to close the fields of the message');
    } else if (this.isWord('to') && /^[a-z_]/.test(what.text)) {
      forward = what.text;
    }
    this.expectWord('to', `to say which outbox the message leaves from (send ${what.text} to <outbox>)`);
    const port = this.expectName('the name of an outbox');
    const after = this.matchWord('after') ? this.parseExpr() : undefined;
    this.endOfStatement();
    return {
      type: 'send', message: forward ? undefined : what.text, messageSpan: what.span, args, forward,
      port: port.text, portSpan: port.span, after, span: start.span,
    };
  }

  // -------------------------------------------------------------- expressions

  parseExpr(): Expr {
    if (this.isWord('if')) {
      const start = this.advance();
      const test = this.parseExpr();
      this.expectWord('then', 'in an inline "if ... then ... else ..." expression');
      const then = this.parseExpr();
      this.expectWord('else', 'in an inline "if ... then ... else ..." expression (the "else" part is required)');
      const otherwise = this.parseExpr();
      return { type: 'cond', test, then, otherwise, span: this.spanFrom(start.span) };
    }
    return this.parseOr();
  }

  private binary(op: BinaryOp, left: Expr, right: Expr): Expr {
    const end = right.span.offset + right.span.length;
    return { type: 'binary', op, left, right, span: { ...left.span, length: Math.max(1, end - left.span.offset) } };
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.matchWord('or')) left = this.binary('or', left, this.parseAnd());
    return left;
  }
  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.matchWord('and')) left = this.binary('and', left, this.parseNot());
    return left;
  }
  private parseNot(): Expr {
    if (this.isWord('not')) {
      const start = this.advance();
      const arg = this.parseNot();
      return { type: 'unary', op: 'not', arg, span: this.spanFrom(start.span) };
    }
    return this.parseComparison();
  }
  private parseComparison(): Expr {
    const left = this.parseAdditive();
    const tok = this.peek();
    if (tok.kind === 'op' && ['<', '<=', '>', '>=', '==', '!='].includes(tok.text)) {
      this.advance();
      return this.binary(tok.text as BinaryOp, left, this.parseAdditive());
    }
    if (tok.kind === 'op' && tok.text === '=') {
      this.fail('Use "==" to compare two values. A single "=" assigns a value.');
    }
    return left;
  }
  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    for (;;) {
      if (this.matchOp('+')) left = this.binary('+', left, this.parseMultiplicative());
      else if (this.matchOp('-')) left = this.binary('-', left, this.parseMultiplicative());
      else return left;
    }
  }
  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    for (;;) {
      if (this.matchOp('*')) left = this.binary('*', left, this.parseUnary());
      else if (this.matchOp('/')) left = this.binary('/', left, this.parseUnary());
      else if (this.matchOp('%')) left = this.binary('%', left, this.parseUnary());
      else return left;
    }
  }
  private parseUnary(): Expr {
    if (this.isOp('-')) {
      const start = this.advance();
      const arg = this.parseUnary();
      return { type: 'unary', op: '-', arg, span: this.spanFrom(start.span) };
    }
    if (this.isOp('+')) {
      this.advance();
      return this.parseUnary();
    }
    return this.parsePower();
  }
  private parsePower(): Expr {
    const base = this.parsePrimary();
    if (this.matchOp('^')) return this.binary('^', base, this.parseUnary());
    return base;
  }
  private parsePrimary(): Expr {
    const tok = this.peek();
    if (tok.kind === 'num') {
      this.advance();
      return { type: 'num', value: tok.value ?? NaN, span: tok.span };
    }
    if (tok.kind === 'op' && tok.text === '(') {
      this.advance();
      const inner = this.parseExpr();
      this.expectOp(')', 'to close the parenthesis');
      return inner;
    }
    if (tok.kind === 'ident') {
      if (tok.text === 'true' || tok.text === 'false') {
        this.advance();
        return { type: 'num', value: tok.text === 'true' ? 1 : 0, span: tok.span };
      }
      if (tok.text === 'if') {
        this.fail('Put parentheses around an inline "if ... then ... else ..." when it is part of a larger expression.');
      }
      if (RESERVED.has(tok.text) && !['time', 't', 'dt', 'pi', 'inf'].includes(tok.text)) {
        this.fail(`Unexpected "${tok.text}" in an expression.`);
      }
      this.advance();
      if (this.isOp('(')) {
        this.advance();
        const args: Expr[] = [];
        if (!this.isOp(')')) {
          do args.push(this.parseExpr());
          while (this.matchOp(','));
        }
        this.expectOp(')', `to close the arguments of ${tok.text}(...)`);
        return { type: 'call', name: tok.text, args, span: this.spanFrom(tok.span) };
      }
      const path = [tok.text];
      while (this.isOp('.') && this.peek(1).kind === 'ident') {
        this.advance();
        path.push(this.advance().text);
      }
      return { type: 'ref', path, span: this.spanFrom(tok.span) };
    }
    this.fail(`Expected a value, but found ${this.describe(tok)}.`);
  }

  // ------------------------------------------------------------------- system

  private parseSystem(): SystemDef {
    const start = this.advance();
    const nameTok = this.expectName('a system name');
    this.current = nameTok.text;
    const def: SystemDef = {
      type: 'system', name: nameTok.text, settings: {}, decls: [], ports: [], uses: [], connects: [], charts: [],
      span: start.span, nameSpan: nameTok.span, text: '',
    };
    this.endOfStatement();
    this.skipNewlines();
    while (!this.atDefinitionBoundary() && !this.isWord('end')) {
      try {
        this.parseSystemItem(def);
      } catch (err) {
        this.report(err);
        this.skipLine();
      }
      this.skipNewlines();
    }
    this.closeDefinition('system', def.name, start);
    def.span = this.spanFrom(start.span);
    def.text = this.source.slice(def.span.offset, def.span.offset + def.span.length);
    this.current = '';
    return def;
  }

  private parseNumberSetting(what: string): number {
    const tok = this.peek();
    const negative = this.matchOp('-');
    const num = this.peek();
    if (num.kind !== 'num') this.fail(`Expected a number for ${what}, but found ${this.describe(num)}.`, tok);
    this.advance();
    return negative ? -(num.value ?? NaN) : num.value ?? NaN;
  }

  private parsePath(what: string): { path: string[]; span: Span } {
    const first = this.expectName(what);
    const path = [first.text];
    while (this.isOp('.') && this.peek(1).kind === 'ident') {
      this.advance();
      path.push(this.advance().text);
    }
    return { path, span: this.spanFrom(first.span) };
  }

  private parseSystemItem(def: SystemDef): void {
    const tok = this.peek();
    if (tok.kind !== 'ident') this.fail(`Expected a system statement, but found ${this.describe(tok)}.`);

    if (tok.text === 'about' && this.peek(1).kind === 'str') {
      this.advance();
      def.about = this.advance().text;
      return this.endOfStatement();
    }
    if (tok.text === 'category' && this.peek(1).kind === 'str') {
      this.advance();
      def.category = this.advance().text;
      return this.endOfStatement();
    }
    if (tok.text === 'timestep' && !this.isOp('=', 1)) {
      this.advance();
      const value = this.parseNumberSetting('the timestep');
      if (!(value > 0)) this.fail('The timestep must be greater than zero.', tok);
      def.settings.timestep = value;
      return this.endOfStatement();
    }
    if (tok.text === 'speed') {
      this.advance();
      const value = this.parseNumberSetting('the speed');
      if (!(value > 0)) this.fail('The speed must be greater than zero.', tok);
      def.settings.speed = value;
      return this.endOfStatement();
    }
    if (tok.text === 'window') {
      this.advance();
      const value = this.parseNumberSetting('the chart window');
      if (!(value > 0)) this.fail('The chart window must be greater than zero.', tok);
      def.settings.window = value;
      return this.endOfStatement();
    }
    if (tok.text === 'seed') {
      this.advance();
      def.settings.seed = this.parseNumberSetting('the seed');
      return this.endOfStatement();
    }
    if (tok.text === 'stop') {
      this.advance();
      this.expectWord('at', 'after "stop" (for example: stop at 100)');
      def.settings.stopAt = this.parseNumberSetting('the stop time');
      return this.endOfStatement();
    }
    if (tok.text === 'method') {
      this.advance();
      const name = this.peek();
      if (name.kind !== 'ident' || (name.text !== 'euler' && name.text !== 'rk4')) {
        this.fail(`Expected "euler" or "rk4" after "method", but found ${this.describe(name)}.`);
      }
      this.advance();
      def.settings.method = name.text as 'euler' | 'rk4';
      return this.endOfStatement();
    }
    if (tok.text === 'input' || tok.text === 'output' || tok.text === 'param') {
      const decl = this.parseDecl();
      if (decl.kind === 'output' && !decl.init) {
        this.fail(`A system output needs a definition, for example: output ${decl.name} = tank.level`, tok);
      }
      def.decls.push(decl);
      return this.endOfStatement();
    }
    if (this.isPortStart()) {
      def.ports.push(this.parsePort());
      return this.endOfStatement();
    }
    if (tok.text === 'state') {
      this.fail('A system has no state of its own. Put state inside a module and use that module here.');
    }
    if (tok.text === 'use') {
      def.uses.push(this.parseUse());
      return this.endOfStatement();
    }
    if (tok.text === 'connect') {
      this.advance();
      const from = this.parseExpr();
      this.expectOp('->', 'between the source and the input it feeds (connect source -> target)');
      const added: ConnectStmt[] = [];
      do {
        const to = this.parsePath('the input to connect to');
        added.push({ from, to, props: [], span: this.spanFrom(tok.span) });
      } while (this.matchOp(','));
      if (this.matchWord('with')) {
        const props: UseArg[] = [];
        do {
          const name = this.expectName('a link setting (delay, jitter or loss)');
          this.expectOp('=', `after "${name.text}"`);
          props.push({ name: name.text, value: this.parseExpr(), span: name.span });
        } while (this.matchOp(','));
        for (const stmt of added) stmt.props = props;
      }
      def.connects.push(...added);
      return this.endOfStatement();
    }
    if (tok.text === 'chart' || tok.text === 'phase' || tok.text === 'watch') {
      def.charts.push(this.parseChart());
      return this.endOfStatement();
    }
    if (tok.text === 'on' && this.peek(1).kind === 'ident') {
      this.fail('"on ..." handlers belong in a module. A system only wires modules together.');
    }
    if (['let', 'rate', 'next', 'if', 'when', 'emit', 'send'].includes(tok.text) || this.isOp('=', 1)) {
      this.fail('Behaviour statements belong in a module. In a system, use "use", "connect", "chart" and the settings (timestep, method, speed, seed, window, stop at).');
    }
    this.fail(`Unexpected "${tok.text}" in a system. Expected use, connect, chart, phase, watch, param, input, output, inbox, outbox or a setting.`);
  }

  private parseUse(): UseStmt {
    this.advance();
    const defTok = this.expectName('the name of a module or system to use');
    let instName = instanceNameFor(defTok.text);
    let instTok = defTok;
    if (this.matchWord('as')) {
      instTok = this.expectName('a name for this instance');
      instName = instTok.text;
    }
    const args: UseArg[] = [];
    if (this.matchWord('with')) {
      do {
        const name = this.expectName('a parameter name');
        this.expectOp('=', `after "${name.text}"`);
        args.push({ name: name.text, value: this.parseExpr(), span: name.span });
      } while (this.matchOp(','));
    }
    return { defName: defTok.text, defSpan: defTok.span, instName, args, span: instTok.span };
  }

  private parseChart(): ChartStmt {
    const start = this.advance();
    const kind = start.text === 'phase' ? 'phase' : 'time';
    let title = start.text === 'watch' ? 'Watch' : '';
    if (start.text !== 'watch') {
      title = this.expectString(`a title for this ${start.text}`).text;
      this.expectOp(':', 'after the title');
    }
    const series: ChartSeries[] = [];
    const one = (): ChartSeries => {
      const ref = this.parsePath('a signal such as tank.level');
      const item: ChartSeries = { path: ref.path, span: ref.span };
      if (this.matchWord('as')) item.label = this.expectString('a label').text;
      return item;
    };
    if (kind === 'phase') {
      series.push(one());
      this.expectWord('vs', 'between the two signals of a phase plot (phase "title": a.x vs a.y)');
      series.push(one());
    } else {
      do series.push(one());
      while (this.matchOp(','));
    }
    return { kind, title, series, span: start.span };
  }
}
