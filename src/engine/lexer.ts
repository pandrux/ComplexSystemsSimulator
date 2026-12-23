import type { Diagnostic, Span } from './ast';

export type TokenKind = 'num' | 'str' | 'ident' | 'op' | 'unit' | 'nl' | 'eof';

export interface Token {
  kind: TokenKind;
  /** Identifier text, operator symbol, string contents, or unit text. */
  text: string;
  value?: number;
  span: Span;
}

const OPERATORS = ['->', '==', '!=', '<=', '>=', '+', '-', '*', '/', '%', '^', '<', '>', '=', '(', ')', ',', '.', ':', "'"];

/** After these tokens a line break does not end the statement. */
const CONTINUES_LINE = new Set(['->', '==', '!=', '<=', '>=', '+', '-', '*', '/', '%', '^', '<', '>', '=', '(', ',', 'and', 'or', 'not']);

const isDigit = (c: string) => c >= '0' && c <= '9';
const isIdentStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdentPart = (c: string) => isIdentStart(c) || isDigit(c);

export function tokenize(source: string): { tokens: Token[]; diagnostics: Diagnostic[] } {
  const tokens: Token[] = [];
  const diagnostics: Diagnostic[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let depth = 0;

  const spanAt = (start: number, length: number, atLine = line, atLineStart = lineStart): Span => ({
    line: atLine,
    col: start - atLineStart + 1,
    offset: start,
    length,
  });
  const push = (kind: TokenKind, text: string, start: number, value?: number) => {
    tokens.push({ kind, text, value, span: spanAt(start, Math.max(1, i - start)) });
  };

  while (i < source.length) {
    const c = source[i];

    if (c === '\n') {
      const prev = tokens[tokens.length - 1];
      const continues = depth > 0 || (prev !== undefined && (prev.kind === 'op' || prev.kind === 'ident') && CONTINUES_LINE.has(prev.text));
      if (prev && prev.kind !== 'nl' && !continues) {
        tokens.push({ kind: 'nl', text: '\n', span: spanAt(i, 1) });
      }
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '#' || (c === '/' && source[i + 1] === '/')) {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }

    const start = i;

    if (isDigit(c) || (c === '.' && isDigit(source[i + 1] ?? ''))) {
      while (isDigit(source[i] ?? '') || source[i] === '_') i++;
      if (source[i] === '.' && isDigit(source[i + 1] ?? '')) {
        i++;
        while (isDigit(source[i] ?? '')) i++;
      }
      if ((source[i] === 'e' || source[i] === 'E') && (isDigit(source[i + 1] ?? '') || ((source[i + 1] === '+' || source[i + 1] === '-') && isDigit(source[i + 2] ?? '')))) {
        i += 2;
        while (isDigit(source[i] ?? '')) i++;
      }
      const text = source.slice(start, i);
      push('num', text, start, Number(text.replace(/_/g, '')));
      continue;
    }

    if (isIdentStart(c)) {
      while (i < source.length && isIdentPart(source[i])) i++;
      push('ident', source.slice(start, i), start);
      continue;
    }

    if (c === '"') {
      i++;
      let text = '';
      let closed = false;
      while (i < source.length && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < source.length) {
          text += source[i + 1] === 'n' ? '\n' : source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          closed = true;
          i++;
          break;
        }
        text += source[i++];
      }
      if (!closed) {
        diagnostics.push({ severity: 'error', message: 'This text is missing its closing quote (").', span: spanAt(start, i - start) });
      }
      push('str', text, start);
      continue;
    }

    if (c === '[') {
      const close = source.indexOf(']', i);
      const eol = source.indexOf('\n', i);
      if (close === -1 || (eol !== -1 && eol < close)) {
        i = eol === -1 ? source.length : eol;
        diagnostics.push({ severity: 'error', message: 'A unit starts with [ and must end with ] on the same line, like [m/s].', span: spanAt(start, i - start) });
      } else {
        i = close + 1;
        push('unit', source.slice(start + 1, close).trim(), start);
      }
      continue;
    }

    const op = OPERATORS.find((o) => source.startsWith(o, i));
    if (op) {
      i += op.length;
      if (op === '(') depth++;
      if (op === ')') depth = Math.max(0, depth - 1);
      push('op', op, start);
      continue;
    }

    diagnostics.push({ severity: 'error', message: `Unexpected character "${c}".`, span: spanAt(start, 1) });
    i++;
  }

  const last = tokens[tokens.length - 1];
  if (last && last.kind !== 'nl') tokens.push({ kind: 'nl', text: '\n', span: spanAt(i, 1) });
  tokens.push({ kind: 'eof', text: '', span: spanAt(i, 1) });
  return { tokens, diagnostics };
}
