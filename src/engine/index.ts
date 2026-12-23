// Public surface of the simulation engine. Nothing in here depends on the UI.

import type { Definition, Diagnostic } from './ast';
import { analyzeModule } from './analyze';
import { buildSimulation, type BuildResult } from './build';
import { parse } from './parser';

export * from './ast';
export { parse, instanceNameFor } from './parser';
export { analyzeModule, type ModuleInfo } from './analyze';
export { buildSimulation, type BuildResult } from './build';
export {
  Simulation, formatTime,
  type GraphEdge, type GraphNode, type GraphPort, type Leaf, type ResolvedChart, type ScopeGraph,
  type SignalRef, type SimSettings, type Snapshot, type Tunable,
} from './simulation';
export { Recorder, type SimEvent } from './memory';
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
          message: `The name "${def.name}" is already used by another ${program.defs.get(def.name)!.type}. Every module and system needs its own name.`,
          span: def.nameSpan,
          def: def.name,
        });
        continue;
      }
      program.defs.set(def.name, def);
      program.origin.set(def.name, source.id);
      if (syntaxErrors) program.broken.add(def.name);
      if (def.type === 'module') found.push(...analyzeModule(def).diagnostics);
    }
    program.bySource.set(source.id, definitions);
    program.diagnostics.set(source.id, found);
  }
  return program;
}

/** Build a runnable simulation of one system from source text (convenience for tests and scripts). */
export function simulate(sources: string | string[], systemName: string): BuildResult {
  const list = (Array.isArray(sources) ? sources : [sources]).map((text, i) => ({ id: String(i), text }));
  const program = loadProgram(list);
  const parseErrors = [...program.diagnostics.values()].flat().filter((d) => d.severity === 'error');
  if (parseErrors.length > 0) return { diagnostics: parseErrors };
  return buildSimulation(program.defs, systemName, program.broken);
}
