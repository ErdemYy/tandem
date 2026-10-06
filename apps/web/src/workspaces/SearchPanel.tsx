import { useMemo, useState } from 'react';

import type { FileSummary } from '@tandem/crdt';

import type { Workspace } from './workspace.js';

/**
 * The Search view — workspace-wide grep across every open file's text plus
 * a filename match. Case-insensitive by default, opt in to case-sensitive
 * and whole-word via the toggle row (a shape a reader knows from VS Code).
 *
 * Content search runs off `workspace.docFor(fileId)`, which is why we ask
 * for a `Workspace` reference — we skim the live in-memory replicas rather
 * than round-trip Postgres. That means only files that were loaded (opened
 * at least once this session, or restored from IndexedDB) contribute to
 * content matches; filenames always match against the whole file list.
 * "Files not yet loaded" is a normal state; the count in the header notes
 * it so nobody thinks the tree is empty.
 */

export interface SearchPanelProps {
  readonly workspace: Workspace | null;
  readonly files: readonly FileSummary[];
  readonly onOpen: (fileId: string, at?: { line: number; column: number }) => void;
}

interface Match {
  readonly file: FileSummary;
  readonly hits: readonly { line: number; column: number; excerpt: string }[];
  readonly filenameHit: boolean;
}

export function SearchPanel({ workspace, files, onOpen }: SearchPanelProps): React.ReactElement {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);

  const results = useMemo<Match[]>(() => {
    if (workspace === null) return [];
    const q = query.trim();
    if (q.length === 0) return [];
    const needle = caseSensitive ? q : q.toLowerCase();
    const wordBoundary = /\w/.test(q) ? /\b/ : null;
    const out: Match[] = [];
    for (const file of files) {
      const doc = workspace.docFor(file.id);
      const nameHay = caseSensitive ? file.path : file.path.toLowerCase();
      const filenameHit = nameHay.includes(needle);
      const hits: { line: number; column: number; excerpt: string }[] = [];
      if (doc !== null) {
        const text = doc.toString();
        const hay = caseSensitive ? text : text.toLowerCase();
        let cursor = 0;
        while (cursor < hay.length) {
          const found = hay.indexOf(needle, cursor);
          if (found < 0) break;
          const before = text.charAt(found - 1);
          const after = text.charAt(found + needle.length);
          const okBoundary =
            !wholeWord || wordBoundary === null || (!/\w/.test(before) && !/\w/.test(after));
          if (okBoundary) {
            const line = text.slice(0, found).split('\n').length;
            const column = found - text.lastIndexOf('\n', found - 1);
            const lineStart = text.lastIndexOf('\n', found - 1) + 1;
            const lineEnd = text.indexOf('\n', found);
            const excerpt = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
            hits.push({ line, column, excerpt });
            if (hits.length >= 25) break;
          }
          cursor = found + needle.length;
        }
      }
      if (hits.length > 0 || filenameHit) out.push({ file, hits, filenameHit });
    }
    return out;
  }, [files, workspace, query, caseSensitive, wholeWord]);

  const totalHits = results.reduce((sum, r) => sum + r.hits.length, 0);
  const notLoaded =
    workspace === null ? files.length : files.filter((f) => workspace.docFor(f.id) === null).length;

  return (
    <aside className="ws-sidepanel" aria-label="Search">
      <header className="ws-sidepanel-head">
        <span className="ws-sidepanel-title">Search</span>
      </header>
      <div className="ws-search-form">
        <input
          type="search"
          value={query}
          placeholder="Search"
          aria-label="Search query"
          className="ws-search-input"
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          autoFocus
        />
        <div className="ws-search-toggles">
          <label>
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={(event) => {
                setCaseSensitive(event.target.checked);
              }}
            />
            <span>Match case</span>
          </label>
          <label>
            <input
              type="checkbox"
              checked={wholeWord}
              onChange={(event) => {
                setWholeWord(event.target.checked);
              }}
            />
            <span>Whole word</span>
          </label>
        </div>
      </div>

      <div className="ws-search-summary muted">
        {query.trim().length === 0
          ? 'Type to search across every open file.'
          : `${String(totalHits)} results in ${String(results.length)} files${notLoaded > 0 ? ` · ${String(notLoaded)} not loaded` : ''}`}
      </div>

      <ol className="ws-search-results">
        {results.map((match) => (
          <li key={match.file.id} className="ws-search-file">
            <button
              type="button"
              className="ws-search-file-head"
              onClick={() => {
                onOpen(match.file.id);
              }}
            >
              <span className="ws-search-file-name">
                {match.file.path.split('/').filter(Boolean).pop() ?? match.file.path}
              </span>
              <span className="ws-search-file-path muted">{match.file.path}</span>
              {match.filenameHit && <span className="ws-search-badge">name</span>}
              {match.hits.length > 0 && (
                <span className="ws-search-count">{match.hits.length}</span>
              )}
            </button>
            {match.hits.length > 0 && (
              <ol className="ws-search-hits">
                {match.hits.map((hit, index) => (
                  <li key={index}>
                    <button
                      type="button"
                      className="ws-search-hit"
                      onClick={() => {
                        onOpen(match.file.id, { line: hit.line, column: hit.column });
                      }}
                      title={`Line ${String(hit.line)}, col ${String(hit.column)}`}
                    >
                      <span className="ws-search-hit-line">{hit.line}</span>
                      <span className="ws-search-hit-text">
                        {renderExcerpt(hit.excerpt, query, caseSensitive)}
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            )}
          </li>
        ))}
      </ol>
    </aside>
  );
}

function renderExcerpt(
  excerpt: string,
  query: string,
  caseSensitive: boolean,
): React.ReactElement[] {
  const q = query.trim();
  if (q.length === 0) return [<span key={0}>{excerpt}</span>];
  const hay = caseSensitive ? excerpt : excerpt.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();
  const parts: React.ReactElement[] = [];
  let cursor = 0;
  let n = 0;
  while (cursor < hay.length) {
    const idx = hay.indexOf(needle, cursor);
    if (idx < 0) {
      parts.push(<span key={n}>{excerpt.slice(cursor)}</span>);
      break;
    }
    if (idx > cursor) {
      parts.push(<span key={n}>{excerpt.slice(cursor, idx)}</span>);
      n += 1;
    }
    parts.push(
      <mark key={n} className="ws-search-mark">
        {excerpt.slice(idx, idx + needle.length)}
      </mark>,
    );
    n += 1;
    cursor = idx + needle.length;
  }
  return parts;
}
