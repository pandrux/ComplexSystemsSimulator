import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSimulation, loadProgram } from '../src/engine';
import { BUILTIN_MODULES, EXAMPLE_TYPES } from '../src/library';

/** Complete definitions shown in a Markdown file's code blocks. */
function examples(path: string): string[] {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  return [...text.matchAll(/```\n((?:module|system|message|enum) [\s\S]*?)```/g)].map((m) => m[1]);
}

describe.each(['../README.md', '../docs/LANGUAGE.md'])('examples in %s', (path) => {
  const blocks = examples(path);
  // The document's own definitions come first, so they win over built-ins of the same name.
  const program = loadProgram([...blocks, ...BUILTIN_MODULES, ...EXAMPLE_TYPES].map((text, i) => ({ id: String(i), text })));

  it('has examples that parse', () => {
    expect(blocks.length).toBeGreaterThan(0);
    blocks.forEach((_, i) => {
      const errors = (program.diagnostics.get(String(i)) ?? []).filter((d) => d.severity === 'error');
      expect(errors.map((d) => `line ${d.span.line}: ${d.message}`)).toEqual([]);
    });
  });

  it('has systems that build and run', () => {
    const systems = blocks.flatMap((_, i) => program.bySource.get(String(i)) ?? []).filter((d) => d.type === 'system');
    expect(systems.length).toBeGreaterThan(0);
    for (const def of systems) {
      const result = buildSimulation(program.defs, def.name, program.broken);
      expect(result.diagnostics.filter((d) => d.severity === 'error').map((d) => `${def.name}: ${d.message}`)).toEqual([]);
      result.sim!.run(500);
      expect(result.sim!.failure).toBeUndefined();
    }
  });
});

it('README states the right number of built-in modules', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  expect(readme).toContain(`ships with ${BUILTIN_MODULES.length} built-in modules`);
});
