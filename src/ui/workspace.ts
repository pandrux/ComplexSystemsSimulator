// The set of source documents the user works with: built-in modules and example
// systems (editable, with a way back to the original) plus their own.

import { instanceNameFor, parse, type Definition } from '../engine';
import { BUILTIN_MODULES, EXAMPLE_SYSTEMS, EXAMPLE_TYPES } from '../library';

export interface Doc {
  id: string;
  text: string;
  /** Text this document shipped with; undefined for documents the user created. */
  original?: string;
}

export interface DocInfo {
  doc: Doc;
  /**
   * What the text defines, from its first definition, if it parses far enough to
   * have one. "types" is a document of message and enum declarations.
   */
  kind: 'module' | 'system' | 'types' | 'unknown';
  name: string;
  about?: string;
  category?: string;
  modified: boolean;
}

export interface Workspace {
  docs: Doc[];
  /** Document shown in the editor. */
  openId: string;
  /** Document whose system is running. */
  activeId: string;
}

const STORAGE_KEY = 'complex-systems-simulator.workspace.v1';

export interface Stored {
  user: { id: string; text: string }[];
  edited: Record<string, string>;
  openId?: string;
  activeId?: string;
}

function nameOf(text: string): string | undefined {
  return /^\s*(?:module|system|message|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(text)?.[1];
}

function builtinDocs(): Doc[] {
  return [...EXAMPLE_SYSTEMS, ...BUILTIN_MODULES, ...EXAMPLE_TYPES].map((text) => ({ id: `builtin:${nameOf(text)}`, text: `${text}\n`, original: `${text}\n` }));
}

export function defaultWorkspace(): Workspace {
  const docs = builtinDocs();
  return { docs, openId: 'builtin:TankLevelControl', activeId: 'builtin:TankLevelControl' };
}

/**
 * Restores the user's work. `handedOver` is state passed across a page reload by
 * the host (see main.tsx); otherwise the browser's own storage is used.
 */
export function loadWorkspace(handedOver?: unknown): Workspace {
  const ws = defaultWorkspace();
  if (handedOver && typeof handedOver === 'object' && Array.isArray((handedOver as Stored).user)) {
    return applyStored(ws, handedOver as Stored);
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return ws;
    return applyStored(ws, JSON.parse(raw) as Stored);
  } catch {
    return ws;
  }
}

function applyStored(ws: Workspace, stored: Stored): Workspace {
  const docs = ws.docs.map((d) => (typeof stored.edited?.[d.id] === 'string' ? { ...d, text: stored.edited[d.id] } : d));
  for (const u of stored.user ?? []) {
    if (typeof u?.id === 'string' && typeof u?.text === 'string' && !docs.some((d) => d.id === u.id)) docs.push({ id: u.id, text: u.text });
  }
  const has = (id: string | undefined): id is string => !!id && docs.some((d) => d.id === id);
  return {
    docs,
    openId: has(stored.openId) ? stored.openId : ws.openId,
    activeId: has(stored.activeId) ? stored.activeId : ws.activeId,
  };
}

/** Plain-data form of everything the user wrote or changed. */
export function toStored(ws: Workspace): Stored {
  const edited: Record<string, string> = {};
  for (const d of ws.docs) if (d.original !== undefined && d.text !== d.original) edited[d.id] = d.text;
  return {
    user: ws.docs.filter((d) => d.original === undefined).map((d) => ({ id: d.id, text: d.text })),
    edited,
    openId: ws.openId,
    activeId: ws.activeId,
  };
}

export function saveWorkspace(ws: Workspace): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(toStored(ws)));
  } catch {
    // Storage can be unavailable (private mode, sandboxed frames); the app still works for the session.
  }
}

/** Text form of everything the user wrote or changed, for copying between browsers. */
export function exportWorkspace(ws: Workspace): string {
  return JSON.stringify(toStored(ws), null, 2);
}

export function importWorkspace(text: string): Workspace {
  const stored = JSON.parse(text) as Stored;
  if (!stored || typeof stored !== 'object' || !Array.isArray(stored.user)) throw new Error('This is not a workspace export.');
  return applyStored(defaultWorkspace(), stored);
}

export function describe(doc: Doc, definitions?: Definition[]): DocInfo {
  const defs = definitions ?? parse(doc.text).definitions;
  const def = defs[0];
  const modified = doc.original !== undefined && doc.text !== doc.original;
  if (def && (def.type === 'module' || def.type === 'system')) {
    return { doc, kind: def.type, name: def.name, about: def.about, category: def.category, modified };
  }
  if (def) {
    // A document of messages and enums is named by its opening comment, when it has one.
    const title = /^\s*(?:#|\/\/)\s*(.+)$/m.exec(doc.text.slice(0, def.span.offset))?.[1].trim();
    const count = defs.length;
    return { doc, kind: 'types', name: title || def.name, about: `${count} message and enum ${count === 1 ? 'definition' : 'definitions'}`, modified };
  }
  const loose = /^\s*(module|system)\s+([A-Za-z_][A-Za-z0-9_]*)?/m.exec(doc.text);
  return { doc, kind: (loose?.[1] as 'module' | 'system') ?? 'unknown', name: loose?.[2] ?? 'Untitled', modified };
}

export function uniqueName(base: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base}${i}`)) return `${base}${i}`;
}

export function newDocId(): string {
  return `user:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Adds `use <Module> as <name>` to a system's text, after its last "use" line
 * (or before its closing "end"). Returns the new text and the instance name.
 */
export function insertUse(systemText: string, moduleName: string): { text: string; instance: string } {
  const lines = systemText.split('\n');
  const taken = new Set<string>();
  let lastUse = -1;
  let end = -1;
  lines.forEach((line, i) => {
    const use = /^\s*use\s+([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/.exec(line);
    if (use) {
      lastUse = i;
      taken.add(use[2] ?? instanceNameFor(use[1]));
    }
    const decl = /^\s*(?:param|input|output)\s+([A-Za-z_]\w*)/.exec(line);
    if (decl) taken.add(decl[1]);
    if (/^\s*end\s*$/.test(line)) end = i;
  });
  const instance = uniqueName(instanceNameFor(moduleName), taken);
  const line = `  use ${moduleName} as ${instance}`;
  const at = lastUse >= 0 ? lastUse + 1 : end >= 0 ? end : lines.length;
  lines.splice(at, 0, line);
  return { text: lines.join('\n'), instance };
}
