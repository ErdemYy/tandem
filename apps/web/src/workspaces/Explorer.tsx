import { useMemo, useState } from 'react';

import type { FileSummary } from '@tandem/crdt';

import { normalisePath } from './paths.js';

/**
 * The left rail. Lists the workspace's non-tombstoned files by path, with hover-only
 * rename/delete controls and one call-to-action to create a new file.
 *
 * Deliberately dumb: every mutating action is a callback so the page (which owns the
 * `Workspace`) is the single place that talks to the CRDT. That keeps the tree the
 * *editor* is looking at and the tree the *explorer* is looking at the same object.
 */

export interface ExplorerProps {
  readonly files: readonly FileSummary[];
  readonly activeFileId: string | null;
  readonly canEdit: boolean;
  readonly onOpen: (fileId: string) => void;
  readonly onCreate: (path: string) => void;
  readonly onRename: (fileId: string, path: string) => void;
  readonly onDelete: (fileId: string) => void;
}

export function Explorer({
  files,
  activeFileId,
  canEdit,
  onOpen,
  onCreate,
  onRename,
  onDelete,
}: ExplorerProps): React.ReactElement {
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; path: string } | null>(null);

  const filtered = useMemo(() => {
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    const q = query.trim().toLowerCase();
    if (q === '') return sorted;
    return sorted.filter((file) => file.path.toLowerCase().includes(q));
  }, [files, query]);

  function commitCreate(): void {
    if (creating === null) return;
    const path = normalisePath(creating);
    if (path !== null) onCreate(path);
    setCreating(null);
  }

  function commitRename(): void {
    if (renaming === null) return;
    const path = normalisePath(renaming.path);
    if (path !== null) onRename(renaming.id, path);
    setRenaming(null);
  }

  return (
    <aside className="ws-explorer" aria-label="Files">
      <header className="ws-explorer-head">
        <span className="ws-explorer-title">Files</span>
        {canEdit && (
          <button
            type="button"
            className="icon-btn ghost ws-explorer-new"
            aria-label="New file"
            title="New file"
            data-testid="explorer-new"
            onClick={() => {
              setCreating('/');
            }}
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <line
                x1="10"
                y1="4"
                x2="10"
                y2="16"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
              <line
                x1="4"
                y1="10"
                x2="16"
                y2="10"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}
      </header>

      {files.length > 0 && (
        <div className="ws-explorer-search">
          <input
            type="search"
            value={query}
            placeholder="Filter files…"
            aria-label="Filter files"
            data-testid="explorer-filter"
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
        </div>
      )}

      {creating !== null && (
        <div className="ws-explorer-row ws-explorer-row-editing">
          <input
            className="ws-explorer-input"
            autoFocus
            value={creating}
            placeholder="/path/to/file"
            aria-label="New file path"
            data-testid="explorer-new-input"
            onChange={(event) => {
              setCreating(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitCreate();
              if (event.key === 'Escape') setCreating(null);
            }}
            onBlur={commitCreate}
          />
        </div>
      )}

      <ul className="ws-explorer-list">
        {filtered.map((file) => {
          const isActive = file.id === activeFileId;
          const isRenaming = renaming?.id === file.id;
          return (
            <li
              key={file.id}
              className={`ws-explorer-row${isActive ? ' ws-explorer-row-active' : ''}`}
              data-testid={`explorer-file-${file.id}`}
            >
              {isRenaming ? (
                <input
                  className="ws-explorer-input"
                  autoFocus
                  value={renaming.path}
                  aria-label="Rename file"
                  data-testid="explorer-rename-input"
                  onChange={(event) => {
                    setRenaming({ id: file.id, path: event.target.value });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitRename();
                    if (event.key === 'Escape') setRenaming(null);
                  }}
                  onBlur={commitRename}
                />
              ) : (
                <button
                  type="button"
                  className="ws-explorer-open"
                  onClick={() => {
                    onOpen(file.id);
                  }}
                >
                  <FileIcon language={file.language} />
                  <span className="ws-explorer-path">{file.path}</span>
                </button>
              )}
              {!isRenaming && canEdit && (
                <div className="ws-explorer-actions">
                  <button
                    type="button"
                    className="icon-btn ghost"
                    aria-label={`Rename ${file.path}`}
                    title="Rename"
                    data-testid={`explorer-rename-${file.id}`}
                    onClick={() => {
                      setRenaming({ id: file.id, path: file.path });
                    }}
                  >
                    <svg viewBox="0 0 20 20" width="12" height="12" aria-hidden>
                      <path
                        d="M4 14l8-8 2 2-8 8H4v-2z"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="icon-btn ghost"
                    aria-label={`Delete ${file.path}`}
                    title="Delete"
                    data-testid={`explorer-delete-${file.id}`}
                    onClick={() => {
                      // A prompt is enough for now — a modal for a text field would be
                      // more clicks than the value warrants, and delete-then-undelete
                      // is the whole reason the CRDT keeps tombstones.
                      if (confirm(`Delete ${file.path}?`)) onDelete(file.id);
                    }}
                  >
                    <svg viewBox="0 0 20 20" width="12" height="12" aria-hidden>
                      <path
                        d="M5 6h10M8 6V4h4v2M6 6l1 10h6l1-10"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {files.length === 0 && creating === null && (
        <p className="ws-explorer-empty muted">
          No files yet. {canEdit ? 'Create one to get started.' : 'A member will add files.'}
        </p>
      )}
    </aside>
  );
}

function FileIcon({ language }: { language: string | null }): React.ReactElement {
  const letter = language === null ? '·' : language.charAt(0).toUpperCase();
  return (
    <span className="ws-file-icon" data-language={language ?? ''} aria-hidden>
      {letter}
    </span>
  );
}
