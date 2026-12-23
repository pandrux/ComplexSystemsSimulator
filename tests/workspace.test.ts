import { describe, expect, it } from 'vitest';
import { defaultWorkspace, describe as describeDoc, exportWorkspace, importWorkspace, insertUse, uniqueName } from '../src/ui/workspace';

describe('workspace', () => {
  it('adds a use line after the last one, with a free instance name', () => {
    const text = 'system S\n  use Tank as tank\n  use Tank as tank2\n\n  connect tank.outflow -> tank2.inflow\nend\n';
    const result = insertUse(text, 'Tank');
    expect(result.instance).toBe('tank3');
    expect(result.text.split('\n')[3]).toBe('  use Tank as tank3');
  });

  it('adds a use line before "end" when the system has none', () => {
    const result = insertUse('system S\n  timestep 0.1\nend\n', 'PID');
    expect(result.text).toBe('system S\n  timestep 0.1\n  use PID as pid\nend\n');
  });

  it('avoids names already taken by params and inputs', () => {
    expect(insertUse('system S\n  param gain = 2\nend', 'Gain').instance).toBe('gain2');
    expect(uniqueName('a', ['a', 'a2'])).toBe('a3');
  });

  it('describes documents even while they do not parse', () => {
    expect(describeDoc({ id: 'x', text: 'module Half\n  input = \n' })).toMatchObject({ kind: 'module', name: 'Half' });
    expect(describeDoc({ id: 'x', text: 'nonsense' })).toMatchObject({ kind: 'unknown', name: 'Untitled' });
  });

  it('round-trips user work through export and import', () => {
    const ws = defaultWorkspace();
    ws.docs.push({ id: 'user:1', text: 'module Mine\nend\n' });
    ws.docs[0] = { ...ws.docs[0], text: `${ws.docs[0].text}# edited\n` };
    const back = importWorkspace(exportWorkspace(ws));
    expect(back.docs.find((d) => d.id === 'user:1')?.text).toBe('module Mine\nend\n');
    expect(back.docs[0].text.endsWith('# edited\n')).toBe(true);
    expect(back.docs[0].original).toBe(defaultWorkspace().docs[0].original);
    expect(() => importWorkspace('{"nope": 1}')).toThrow();
  });
});
