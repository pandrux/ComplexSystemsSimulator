// The library: systems you can run and modules you can pull into them.

import { useState } from 'react';
import type { DocInfo } from './workspace';

interface LibraryProps {
  docs: DocInfo[];
  openId: string;
  activeId: string;
  activeSystem?: string;
  /** Ids of documents that currently have errors. */
  broken: Set<string>;
  onOpen: (id: string) => void;
  onUse: (moduleName: string) => void;
  onNew: (kind: 'module' | 'system') => void;
}

export function Library({ docs, openId, activeId, activeSystem, broken, onOpen, onUse, onNew }: LibraryProps) {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const match = (d: DocInfo) => !needle || d.name.toLowerCase().includes(needle) || (d.about ?? '').toLowerCase().includes(needle) || (d.category ?? '').toLowerCase().includes(needle);

  const systems = docs.filter((d) => d.kind === 'system' && match(d));
  const modules = docs.filter((d) => d.kind !== 'system' && d.kind !== 'types' && match(d));
  const types = docs.filter((d) => d.kind === 'types' && match(d));
  const mine = (d: DocInfo) => d.doc.original === undefined;
  const groups = new Map<string, DocInfo[]>();
  for (const d of modules) {
    const key = mine(d) ? 'Your modules' : d.category ?? 'Other';
    const list = groups.get(key) ?? [];
    list.push(d);
    groups.set(key, list);
  }
  const groupNames = [...groups.keys()].sort((a, b) => (a === 'Your modules' ? -1 : b === 'Your modules' ? 1 : 0));

  const row = (d: DocInfo, isSystem: boolean) => (
    <li key={d.doc.id} className={d.doc.id === openId ? 'lib-row open' : 'lib-row'}>
      <button type="button" className="lib-open" onClick={() => onOpen(d.doc.id)} title={d.about} aria-current={d.doc.id === openId ? 'true' : undefined}>
        <span className="lib-name">
          {d.name}
          {d.modified && <span className="tag" title="Changed from the built-in version">edited</span>}
          {mine(d) && isSystem && <span className="tag">yours</span>}
        </span>
        {isSystem && d.doc.id === activeId && <span className="tag running">running</span>}
        {broken.has(d.doc.id) && (
          <span className="status-mark critical" title="Has errors">
            ✕<span className="visually-hidden"> has errors</span>
          </span>
        )}
      </button>
      {!isSystem && d.kind === 'module' && activeSystem && (
        <button type="button" className="icon-button" onClick={() => onUse(d.name)} title={`Add ${d.name} to ${activeSystem}`} aria-label={`Add ${d.name} to ${activeSystem}`}>
          +
        </button>
      )}
    </li>
  );

  return (
    <nav className="library" aria-label="Library">
      <div className="lib-tools">
        <label className="search">
          <span className="visually-hidden">Search the library</span>
          <input id="library-filter" type="search" placeholder="Search systems and modules" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <div className="lib-new">
          <button type="button" className="button" onClick={() => onNew('system')}>New system</button>
          <button type="button" className="button" onClick={() => onNew('module')}>New module</button>
        </div>
      </div>
      <div className="lib-scroll">
        <section>
          <h3>Systems</h3>
          <ul>{systems.map((d) => row(d, true))}</ul>
          {systems.length === 0 && <p className="empty">No system matches.</p>}
        </section>
        {groupNames.map((name) => (
          <section key={name}>
            <h3>{name}</h3>
            <ul>{groups.get(name)!.map((d) => row(d, false))}</ul>
          </section>
        ))}
        {types.length > 0 && (
          <section>
            <h3>Messages and enums</h3>
            <ul>{types.map((d) => row(d, false))}</ul>
          </section>
        )}
        {modules.length === 0 && needle && <p className="empty">No module matches.</p>}
      </div>
    </nav>
  );
}
