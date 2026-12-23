import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { buildSimulation, loadProgram, type Diagnostic } from '../engine';
import { NEW_MODULE_TEMPLATE, NEW_SYSTEM_TEMPLATE } from '../library';
import { Editor, Problems, type JumpTarget } from './Editor';
import { Guide } from './Guide';
import { Library } from './Library';
import { Runner } from './runner';
import { SimPanel, type BuildProblem } from './SimPanel';
import { getThemeMode, isDark, restoreThemeMode, setThemeMode, useThemeVersion } from './theme';
import {
  describe, exportWorkspace, importWorkspace, insertUse, loadWorkspace, newDocId, saveWorkspace, toStored, uniqueName,
  type Doc, type Workspace,
} from './workspace';

restoreThemeMode();

type Pane = 'library' | 'code' | 'run';
type DialogKind = null | 'guide' | 'share' | { create: 'module' | 'system' } | { remove: string };

const COMPILE_DELAY_MS = 180;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

interface AppProps {
  /** Work handed over by the host across a reload, if any. */
  handedOver?: unknown;
  /** Lets the host ask for the current work before it reloads the page. */
  onSnapshot?: (get: () => unknown) => void;
}

export function App({ handedOver, onSnapshot }: AppProps) {
  const [ws, setWs] = useState<Workspace>(() => loadWorkspace(handedOver));
  const latest = useRef(ws);
  latest.current = ws;
  useEffect(() => onSnapshot?.(() => toStored(latest.current)), [onSnapshot]);
  const [compiled, setCompiled] = useState<Doc[]>(ws.docs);
  const [runner] = useState(() => new Runner());
  const [buildDiagnostics, setBuildDiagnostics] = useState<Diagnostic[]>([]);
  const [jump, setJump] = useState<JumpTarget | undefined>();
  const [pane, setPane] = useState<Pane>('run');
  const [dialog, setDialog] = useState<DialogKind>(null);
  const firstBuild = useRef(true);
  const lastActive = useRef<string | undefined>(undefined);
  useThemeVersion();

  // Compile a moment after the last keystroke, and remember the work.
  useEffect(() => {
    const timer = setTimeout(() => {
      setCompiled(ws.docs);
      saveWorkspace(ws);
    }, COMPILE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ws]);

  useEffect(() => () => runner.dispose(), [runner]);

  const program = useMemo(() => loadProgram(compiled.map((d) => ({ id: d.id, text: d.text }))), [compiled]);
  const infos = useMemo(() => ws.docs.map((d) => describe(d, compiled.includes(d) ? program.bySource.get(d.id) : undefined)), [ws.docs, compiled, program]);
  const openInfo = infos.find((i) => i.doc.id === ws.openId) ?? infos[0];
  const activeInfo = infos.find((i) => i.doc.id === ws.activeId);
  const activeName = activeInfo?.kind === 'system' ? activeInfo.name : undefined;

  // Build the running system whenever the program changes. An edited system keeps
  // its state and clock; a newly chosen one starts fresh.
  useEffect(() => {
    if (!activeName || !program.defs.has(activeName)) {
      setBuildDiagnostics([]);
      return;
    }
    const result = buildSimulation(program.defs, activeName, program.broken);
    setBuildDiagnostics(result.diagnostics);
    if (!result.sim) return;
    const previous = runner.sim;
    const sameSystem = previous !== undefined && previous.systemName === activeName && lastActive.current === ws.activeId;
    lastActive.current = ws.activeId;
    if (sameSystem) {
      result.sim.restore(previous.capture());
      runner.setSim(result.sim);
      return;
    }
    runner.probes = [];
    runner.setSim(result.sim, { window: result.sim.settings.window });
    if (firstBuild.current) {
      // Open with the charts already showing something.
      runner.fastForward(result.sim.settings.window * 0.55);
    }
    firstBuild.current = false;
    if (!reducedMotion()) runner.play();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [program, activeName, runner]);

  // ------------------------------------------------------------- diagnostics

  const namesIn = useCallback((docId: string) => new Set((program.bySource.get(docId) ?? []).map((d) => d.name)), [program]);

  const openDiagnostics = useMemo(() => {
    const names = namesIn(openInfo.doc.id);
    const all = [...(program.diagnostics.get(openInfo.doc.id) ?? []), ...buildDiagnostics.filter((d) => d.def !== undefined && names.has(d.def))];
    const seen = new Set<string>();
    return all
      .filter((d) => {
        const key = `${d.span.line}:${d.span.col}:${d.message}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.span.line - b.span.line || a.span.col - b.span.col);
  }, [program, buildDiagnostics, openInfo.doc.id, namesIn]);

  const broken = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, list] of program.diagnostics) if (list.some((d) => d.severity === 'error')) ids.add(id);
    for (const d of buildDiagnostics) {
      const origin = d.def ? program.origin.get(d.def) : undefined;
      if (d.severity === 'error' && origin) ids.add(origin);
    }
    return ids;
  }, [program, buildDiagnostics]);

  const problems: BuildProblem[] = useMemo(() => {
    const list: BuildProblem[] = buildDiagnostics.map((d) => ({ diagnostic: d, docId: d.def ? program.origin.get(d.def) : undefined }));
    // Syntax errors are found before building; list the ones in the running system's own text.
    for (const d of program.diagnostics.get(ws.activeId) ?? []) {
      if (d.severity === 'error' && !list.some((p) => p.diagnostic.message === d.message && p.diagnostic.span.line === d.span.line)) {
        list.push({ diagnostic: { ...d, def: d.def ?? activeName }, docId: ws.activeId });
      }
    }
    return list;
  }, [buildDiagnostics, program, ws.activeId, activeName]);

  // ------------------------------------------------------------------ actions

  const jumpTo = (d: Diagnostic) => setJump({ line: d.span.line, col: d.span.col, length: d.span.length, nonce: Date.now() });

  const openDoc = (id: string, show: Pane | null = null) => {
    setJump(undefined);
    setWs((w) => {
      const doc = w.docs.find((d) => d.id === id);
      if (!doc) return w;
      const isSystem = describe(doc).kind === 'system';
      return { ...w, openId: id, activeId: isSystem ? id : w.activeId };
    });
    if (show) setPane(show);
  };

  const openDefinition = (name: string) => {
    const id = program.origin.get(name);
    if (!id) return;
    // Opening a system's definition from the diagram should not switch what is running.
    setWs((w) => ({ ...w, openId: id }));
    setPane('code');
  };

  const editOpen = (text: string) => setWs((w) => ({ ...w, docs: w.docs.map((d) => (d.id === w.openId ? { ...d, text } : d)) }));

  const addModuleToSystem = (moduleName: string) => {
    const active = ws.docs.find((d) => d.id === ws.activeId);
    if (!active) return;
    const { text, instance } = insertUse(active.text, moduleName);
    setWs((w) => ({ ...w, openId: active.id, docs: w.docs.map((d) => (d.id === active.id ? { ...d, text } : d)) }));
    const line = text.split('\n').findIndex((l) => l.includes(`as ${instance}`)) + 1;
    setJump({ line, col: 3, length: `use ${moduleName} as ${instance}`.length, nonce: Date.now() });
    setPane('code');
  };

  const createDoc = (kind: 'module' | 'system', name: string) => {
    const id = newDocId();
    const text = kind === 'module' ? NEW_MODULE_TEMPLATE(name) : NEW_SYSTEM_TEMPLATE(name);
    setWs((w) => ({ docs: [...w.docs, { id, text }], openId: id, activeId: kind === 'system' ? id : w.activeId }));
    setPane('code');
    setDialog(null);
  };

  const duplicateOpen = () => {
    const taken = new Set(infos.map((i) => i.name));
    const name = uniqueName(`${openInfo.name}Copy`, taken);
    const text = openInfo.doc.text.replace(/^(\s*(?:module|system)\s+)[A-Za-z_]\w*/m, `$1${name}`);
    const id = newDocId();
    setWs((w) => ({ docs: [...w.docs, { id, text }], openId: id, activeId: openInfo.kind === 'system' ? id : w.activeId }));
  };

  const restoreOpen = () => setWs((w) => ({ ...w, docs: w.docs.map((d) => (d.id === w.openId && d.original !== undefined ? { ...d, text: d.original } : d)) }));

  const removeDoc = (id: string) => {
    setWs((w) => {
      const docs = w.docs.filter((d) => d.id !== id);
      const fallback = docs.find((d) => describe(d).kind === 'system')?.id ?? docs[0].id;
      return { docs, openId: w.openId === id ? fallback : w.openId, activeId: w.activeId === id ? fallback : w.activeId };
    });
    setDialog(null);
  };

  const dark = isDark();
  const toggleTheme = () => setThemeMode(dark ? 'light' : 'dark');
  const kindWord = openInfo.kind === 'system' ? 'System' : openInfo.kind === 'module' ? 'Module' : openInfo.kind === 'types' ? 'Messages' : 'Definition';

  return (
    <div className="app" data-pane={pane}>
      <header className="topbar">
        <h1>Complex systems simulator</h1>
        <div className="pane-switch" role="tablist" aria-label="Show">
          {(['library', 'code', 'run'] as Pane[]).map((p) => (
            <button key={p} type="button" role="tab" aria-selected={pane === p} className={pane === p ? 'tab active' : 'tab'} onClick={() => setPane(p)}>
              {p === 'library' ? 'Library' : p === 'code' ? 'Definition' : 'Simulation'}
            </button>
          ))}
        </div>
        <div className="topbar-actions">
          <button type="button" className="button" onClick={() => setDialog('guide')}>Language guide</button>
          <button type="button" className="button" onClick={() => setDialog('share')}>Export or import</button>
          <button type="button" className="button" onClick={toggleTheme} aria-label={`Switch to ${dark ? 'light' : 'dark'} theme`} title={getThemeMode() === 'auto' ? 'Following your system theme' : undefined}>
            {dark ? 'Light theme' : 'Dark theme'}
          </button>
        </div>
      </header>

      <div className="panes">
        <aside className="pane pane-library">
          <Library
            docs={infos}
            openId={ws.openId}
            activeId={ws.activeId}
            activeSystem={activeName}
            broken={broken}
            onOpen={(id) => openDoc(id)}
            onUse={addModuleToSystem}
            onNew={(kind) => setDialog({ create: kind })}
          />
        </aside>

        <main className="pane pane-code">
          <header className="doc-head">
            <div className="doc-title">
              <span className="tag">{kindWord}</span>
              <h2>{openInfo.name}</h2>
              {openInfo.modified && <span className="tag">edited</span>}
            </div>
            <div className="doc-actions">
              <button type="button" className="button" onClick={duplicateOpen}>Duplicate</button>
              {openInfo.doc.original !== undefined ? (
                <button type="button" className="button" onClick={restoreOpen} disabled={!openInfo.modified} title="Discard your changes to this built-in definition">
                  Restore original
                </button>
              ) : (
                <button type="button" className="button danger" onClick={() => setDialog({ remove: openInfo.doc.id })}>Delete</button>
              )}
            </div>
          </header>
          <Editor key={openInfo.doc.id} value={openInfo.doc.text} onChange={editOpen} diagnostics={openDiagnostics} jump={jump} label={`${kindWord} ${openInfo.name}`} />
          <Problems diagnostics={openDiagnostics} onJump={jumpTo} />
        </main>

        <section className="pane pane-run" aria-label="Simulation">
          <SimPanel
            runner={runner}
            systemName={activeName ?? activeInfo?.name ?? 'No system selected'}
            about={activeInfo?.about}
            problems={problems}
            onJump={(p) => {
              if (p.docId) setWs((w) => ({ ...w, openId: p.docId! }));
              jumpTo(p.diagnostic);
              setPane('code');
            }}
            onOpenDefinition={openDefinition}
          />
        </section>
      </div>

      {dialog === 'guide' && (
        <Modal title="Language guide" onClose={() => setDialog(null)} wide>
          <Guide />
        </Modal>
      )}
      {dialog === 'share' && (
        <ShareDialog
          workspace={ws}
          onClose={() => setDialog(null)}
          onImport={(next) => {
            setWs(next);
            setDialog(null);
          }}
        />
      )}
      {dialog !== null && typeof dialog === 'object' && 'create' in dialog && (
        <CreateDialog kind={dialog.create} taken={new Set(infos.map((i) => i.name))} onCreate={createDoc} onClose={() => setDialog(null)} />
      )}
      {dialog !== null && typeof dialog === 'object' && 'remove' in dialog && (
        <Modal title="Delete this definition?" onClose={() => setDialog(null)}>
          <p>
            “{infos.find((i) => i.doc.id === dialog.remove)?.name}” will be removed from your library. Systems that use it will stop running until
            they are changed. This cannot be undone.
          </p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={() => setDialog(null)}>Keep it</button>
            <button type="button" className="button danger" onClick={() => removeDoc(dialog.remove)}>Delete</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// -------------------------------------------------------------------- dialogs

function Modal({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'modal wide' : 'modal'}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      aria-label={title}
    >
      <header className="modal-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
      </header>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

function CreateDialog({ kind, taken, onCreate, onClose }: { kind: 'module' | 'system'; taken: Set<string>; onCreate: (kind: 'module' | 'system', name: string) => void; onClose: () => void }) {
  const [name, setName] = useState(() => uniqueName(kind === 'module' ? 'MyModule' : 'MySystem', taken));
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  const problem = !valid ? 'Use letters, digits and underscores, starting with a letter.' : taken.has(name) ? 'That name is already in use.' : '';
  return (
    <Modal title={kind === 'module' ? 'New module' : 'New system'} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) onCreate(kind, name);
        }}
      >
        <label htmlFor="new-name" className="field-label">Name</label>
        <input id="new-name" className="text-field" value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-describedby="new-name-help" />
        <p id="new-name-help" className={problem ? 'field-help warn' : 'field-help'}>
          {problem || (kind === 'module' ? 'Starts from a small template you can change. Use it in any system by this name.' : 'Starts from a small working example.')}
        </p>
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={!!problem}>Create {kind}</button>
        </div>
      </form>
    </Modal>
  );
}

function ShareDialog({ workspace, onClose, onImport }: { workspace: Workspace; onClose: () => void; onImport: (ws: Workspace) => void }) {
  const exported = useMemo(() => exportWorkspace(workspace), [workspace]);
  const [incoming, setIncoming] = useState('');
  const [message, setMessage] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(exported);
      setMessage('Copied.');
    } catch {
      setMessage('Copying was blocked. Select the text and copy it by hand.');
    }
  };
  const load = () => {
    try {
      onImport(importWorkspace(incoming));
    } catch (err) {
      setMessage(`That text could not be read: ${err instanceof Error ? err.message : 'it is not valid'}`);
    }
  };
  return (
    <Modal title="Export or import your work" onClose={onClose} wide>
      <p>Your modules, systems and edits are kept in this browser. To move them elsewhere, copy this text and import it there.</p>
      <label htmlFor="export-text" className="field-label">Your work</label>
      <textarea id="export-text" className="text-area" readOnly value={exported} rows={7} onFocus={(e) => e.currentTarget.select()} />
      <div className="dialog-actions">
        <button type="button" className="button" onClick={copy}>Copy</button>
      </div>
      <label htmlFor="import-text" className="field-label">Import</label>
      <textarea id="import-text" className="text-area" value={incoming} onChange={(e) => setIncoming(e.target.value)} rows={5} placeholder="Paste exported text here" />
      <p className="field-help warn" role="status">{message}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>Close</button>
        <button type="button" className="button primary" onClick={load} disabled={!incoming.trim()} title="Replaces your current modules, systems and edits">
          Replace my work with this
        </button>
      </div>
    </Modal>
  );
}
