// Plain-textarea code editor with a syntax-coloured layer behind it. The
// textarea carries the text, caret and selection; the layer only paints.

import { useEffect, useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { Diagnostic } from '../engine';
import { FUNCTION_REFERENCE } from '../engine';

const LINE_HEIGHT = 20;

const STRUCTURE = new Set(['module', 'system', 'end', 'use', 'connect', 'chart', 'phase', 'watch']);
/** Words that are keywords only at the start of a line, so they stay usable as names elsewhere. */
const LEADING: Record<string, string> = {
  message: 'tok-structure', enum: 'tok-structure',
  inbox: 'tok-declare', outbox: 'tok-declare', timer: 'tok-declare',
  on: 'tok-flow', send: 'tok-flow', set: 'tok-flow', start: 'tok-flow', cancel: 'tok-flow',
  about: 'tok-flow', category: 'tok-flow', timestep: 'tok-flow', method: 'tok-flow', speed: 'tok-flow',
  seed: 'tok-flow', stop: 'tok-flow', window: 'tok-flow',
};
const DECLARE = new Set(['input', 'output', 'param', 'state', 'let']);
const FLOW = new Set(['if', 'then', 'else', 'when', 'emit', 'rate', 'next', 'and', 'or', 'not', 'as', 'with', 'from', 'to', 'vs', 'after', 'every']);
const VALUE = new Set(['time', 't', 'dt', 'pi', 'inf', 'true', 'false']);
const FUNCTIONS = new Set(FUNCTION_REFERENCE.map((f) => f.name));

const TOKEN = /(#.*|\/\/.*)|("(?:[^"\\\n]|\\.)*"?)|(\[[^\]\n]*\]?)|(\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)|([A-Za-z_]\w*)|(\s+)|(.)/g;

function highlightLine(line: string, key: number): ReactNode {
  const parts: ReactNode[] = [];
  let m: RegExpExecArray | null;
  TOKEN.lastIndex = 0;
  let i = 0;
  let first = true;
  while ((m = TOKEN.exec(line)) !== null) {
    const text = m[0];
    let cls = '';
    if (m[1]) cls = 'tok-comment';
    else if (m[2]) cls = 'tok-string';
    else if (m[3]) cls = 'tok-unit';
    else if (m[4]) cls = 'tok-number';
    else if (m[5]) {
      const next = line[TOKEN.lastIndex];
      if (STRUCTURE.has(text)) cls = 'tok-structure';
      else if (DECLARE.has(text)) cls = 'tok-declare';
      else if (FLOW.has(text)) cls = 'tok-flow';
      else if (first && LEADING[text] && next !== '=' && !/^\s*=/.test(line.slice(TOKEN.lastIndex))) cls = LEADING[text];
      else if (VALUE.has(text)) cls = 'tok-number';
      else if (FUNCTIONS.has(text) && next === '(') cls = 'tok-function';
    }
    if (!m[6]) first = false;
    parts.push(cls ? <span key={i++} className={cls}>{text}</span> : text);
  }
  return <div key={key} className="code-line">{parts.length ? parts : '\u200b'}</div>;
}

export interface JumpTarget {
  line: number;
  col: number;
  length: number;
  /** Changes on every request so the same place can be jumped to twice. */
  nonce: number;
}

interface EditorProps {
  value: string;
  onChange: (text: string) => void;
  diagnostics: Diagnostic[];
  jump?: JumpTarget;
  label: string;
}

function offsetOf(text: string, line: number, col: number): number {
  let offset = 0;
  for (let l = 1; l < line; l++) {
    const nl = text.indexOf('\n', offset);
    if (nl < 0) return text.length;
    offset = nl + 1;
  }
  return Math.min(text.length, offset + col - 1);
}

export function Editor({ value, onChange, diagnostics, jump, label }: EditorProps) {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => value.split('\n'), [value]);
  const painted = useMemo(() => lines.map(highlightLine), [lines]);

  const worst = useMemo(() => {
    const byLine = new Map<number, 'error' | 'warning'>();
    for (const d of diagnostics) {
      if (d.severity === 'error' || !byLine.has(d.span.line)) byLine.set(d.span.line, d.severity);
    }
    return byLine;
  }, [diagnostics]);

  useEffect(() => {
    if (!jump) return;
    const area = areaRef.current;
    const scroller = scrollRef.current;
    if (!area || !scroller) return;
    const start = offsetOf(area.value, jump.line, jump.col);
    area.focus({ preventScroll: true });
    area.setSelectionRange(start, Math.min(area.value.length, start + Math.max(1, jump.length)));
    const top = (jump.line - 1) * LINE_HEIGHT;
    if (top < scroller.scrollTop + LINE_HEIGHT || top > scroller.scrollTop + scroller.clientHeight - 2 * LINE_HEIGHT) {
      scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
    }
  }, [jump]);

  const insert = (area: HTMLTextAreaElement, text: string) => {
    // execCommand keeps the browser's undo history intact; fall back to a manual splice.
    if (!document.execCommand?.('insertText', false, text)) {
      const { selectionStart: a, selectionEnd: b, value: v } = area;
      onChange(v.slice(0, a) + text + v.slice(b));
      requestAnimationFrame(() => area.setSelectionRange(a + text.length, a + text.length));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const area = e.currentTarget;
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      insert(area, '  ');
    } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      const before = area.value.slice(0, area.selectionStart);
      const current = before.slice(before.lastIndexOf('\n') + 1);
      const indent = /^\s*/.exec(current)?.[0] ?? '';
      const opens = /^\s*(module|system|when|if|else)\b/.test(current) && !/\bend\s*$/.test(current);
      e.preventDefault();
      insert(area, `\n${indent}${opens ? '  ' : ''}`);
    }
  };

  return (
    <div className="code-editor" ref={scrollRef} style={{ ['--gutter-w' as string]: `calc(${Math.max(2, String(lines.length).length)}ch + 24px)` }}>
      <div className="code-gutter" aria-hidden="true">
        {lines.map((_, i) => {
          const mark = worst.get(i + 1);
          return (
            <div key={i} className={mark ? `gutter-line ${mark}` : 'gutter-line'}>
              {i + 1}
            </div>
          );
        })}
      </div>
      <div className="code-stack">
        <pre className="code-paint" aria-hidden="true">
          {painted}
        </pre>
        <div className="code-marks" aria-hidden="true">
          {diagnostics.map((d, i) => (
            <span
              key={i}
              className={`squiggle ${d.severity}`}
              style={{
                top: (d.span.line - 1) * LINE_HEIGHT,
                left: `${d.span.col - 1}ch`,
                width: `${Math.max(1, Math.min(d.span.length, (lines[d.span.line - 1]?.length ?? 1) - d.span.col + 1))}ch`,
              }}
            />
          ))}
        </div>
        <textarea
          id="code-editor-text"
          ref={areaRef}
          className="code-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          wrap="off"
          aria-label={label}
        />
      </div>
    </div>
  );
}

interface ProblemsProps {
  diagnostics: Diagnostic[];
  onJump: (d: Diagnostic) => void;
}

export function Problems({ diagnostics, onJump }: ProblemsProps) {
  if (diagnostics.length === 0) {
    return (
      <div className="problems ok">
        <span className="status-mark good" aria-hidden="true">✓</span> No problems found
      </div>
    );
  }
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.length - errors;
  return (
    <div className="problems">
      <div className="problems-head">
        {errors > 0 && <span>{errors} {errors === 1 ? 'error' : 'errors'}</span>}
        {errors > 0 && warnings > 0 && ' · '}
        {warnings > 0 && <span>{warnings} {warnings === 1 ? 'warning' : 'warnings'}</span>}
      </div>
      <ul>
        {diagnostics.map((d, i) => (
          <li key={i}>
            <button type="button" className={`problem ${d.severity}`} onClick={() => onJump(d)}>
              <span className={`status-mark ${d.severity === 'error' ? 'critical' : 'warning'}`} aria-hidden="true">
                {d.severity === 'error' ? '✕' : '!'}
              </span>
              <span className="problem-where">
                {d.severity === 'error' ? 'Error' : 'Warning'}, line {d.span.line}
              </span>
              <span className="problem-text">{d.message}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
