// Public surface of the simulation engine. Nothing in here depends on the UI.

import type { Definition, Diagnostic } from './ast';
import { analyzeModule, suggest, type Types } from './analyze';
import { buildSimulation, type BuildResult } from './build';
import { parse } from './parser';

export * from './ast';
export { parse, instanceNameFor } from './parser';
export { analyzeModule, type ModuleInfo, type Types } from './analyze';
export { buildSimulation, type BuildResult } from './build';
export {
  Simulation, formatTime,
  type GraphEdge, type GraphNode, type GraphPort, type Leaf, type MessageRecord, type MessageStatus, type ResolvedChart,
  type ScopeGraph, type SignalRef, type SimSettings, type Snapshot, type TimerRecord, type Tunable,
} from './simulation';
export { Recorder, type MsgType, type SimEvent } from './memory';
export { FUNCTION_REFERENCE } from './builtins';

export interface SourceFile {
  id: string;
  text: string;
}

export interface Program {
  /** Every definition by name. When a name is defined twice, the first one wins. */
  defs: Map<string, Definition>;
  /** Which source each definition came from. */
  origin: Map<string, string>;
  /** Definitions found in each source, in order. */
  bySource: Map<string, Definition[]>;
  /** Problems found while reading each source. */
  diagnostics: Map<string, Diagnostic[]>;
  /**
   * Definitions whose text has syntax errors. They are only partly understood,
   * so they must not run: pass this to buildSimulation.
   */
  broken: Set<string>;
}

/** Parse a set of sources into one program and check every module in it. */
export function loadProgram(sources: SourceFile[]): Program {
  const program: Program = { defs: new Map(), origin: new Map(), bySource: new Map(), diagnostics: new Map(), broken: new Set() };
  for (const source of sources) {
    const { definitions, diagnostics } = parse(source.text);
    const found: Diagnostic[] = [...diagnostics];
    const syntaxErrors = diagnostics.some((d) => d.severity === 'error');
    for (const def of definitions) {
      const existing = program.origin.get(def.name);
      if (existing !== undefined) {
        found.push({
          severity: 'error',
          message: `The name "${def.name}" is already used by another ${program.defs.get(def.name)!.type}. Every module, system, message and enum needs its own name.`,
          span: def.nameSpan,
          def: def.name,
        });
        continue;
      }
      program.defs.set(def.name, def);
      program.origin.set(def.name, source.id);
      if (syntaxErrors) program.broken.add(def.name);
    }
    program.bySource.set(source.id, definitions);
    program.diagnostics.set(source.id, found);
  }

  // Modules may use messages and enums declared in any source, so check them once everything is read.
  const types = typesOf(program.defs);
  for (const [id, definitions] of program.bySource) {
    const found = program.diagnostics.get(id)!;
    for (const def of definitions) {
      if (program.defs.get(def.name) !== def) continue;
      if (def.type === 'module') found.push(...analyzeModule(def, types).diagnostics);
      else if (def.type === 'message') {
        for (const field of def.fields) {
          if (field.enumName !== undefined && !types.enums.has(field.enumName)) {
            found.push({
              severity: 'error',
              message: `There is no enum named "${field.enumName}".${suggest(field.enumName, types.enums.keys())} Declare it with "enum ${field.enumName}: First, Second", or leave the field as a plain number.`,
              span: field.span,
              def: def.name,
            });
          }
        }
      }
    }
  }
  return program;
}

export function typesOf(defs: ReadonlyMap<string, Definition>): Types {
  const messages = new Map();
  const enums = new Map();
  for (const def of defs.values()) {
    if (def.type === 'message') messages.set(def.name, def);
    else if (def.type === 'enum') enums.set(def.name, def);
  }
  return { messages, enums };
}

/** Build a runnable simulation of one system from source text (convenience for tests and scripts). */
export function simulate(sources: string | string[], systemName: string): BuildResult {
  const list = (Array.isArray(sources) ? sources : [sources]).map((text, i) => ({ id: String(i), text }));
  const program = loadProgram(list);
  const parseErrors = [...program.diagnostics.values()].flat().filter((d) => d.severity === 'error');
  if (parseErrors.length > 0) return { diagnostics: parseErrors };
  return buildSimulation(program.defs, systemName, program.broken);
}
