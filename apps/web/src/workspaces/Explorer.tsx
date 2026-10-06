import { useMemo, useState } from 'react';

import type { FileSummary } from '@tandem/crdt';

import { normalisePath } from './paths.js';

/**
 * The left rail. A collapsible file tree grouped by folder — the same shape a
 * real IDE explorer draws — plus hover-only rename/delete and one call-to-action
 * to create a new file. Filter mode flattens the view so a match at any depth
 * is one click away.
 *
 * Deliberately dumb: every mutating action is a callback so the page (which
 * owns the `Workspace`) is the single place that talks to the CRDT. The tree
 * the explorer draws is derived from the same `files` list the editor is
 * looking at.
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

interface FolderNode {
  readonly kind: 'folder';
  readonly name: string;
  readonly fullPath: string;
  readonly children: TreeNode[];
}

interface FileNode {
  readonly kind: 'file';
  readonly name: string;
  readonly fullPath: string;
  readonly file: FileSummary;
}

type TreeNode = FolderNode | FileNode;

function buildTree(files: readonly FileSummary[]): FolderNode {
  const root: FolderNode = { kind: 'folder', name: '', fullPath: '', children: [] };
  for (const file of files) {
    const segments = file.path.split('/').filter((s) => s.length > 0);
    if (segments.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const name = segments[i]!;
      const fullPath = `${cursor.fullPath}/${name}`;
      let child = cursor.children.find(
        (c): c is FolderNode => c.kind === 'folder' && c.name === name,
      );
      if (child === undefined) {
        child = { kind: 'folder', name, fullPath, children: [] };
        cursor.children.push(child);
      }
      cursor = child;
    }
    const leafName = segments[segments.length - 1]!;
    cursor.children.push({
      kind: 'file',
      name: leafName,
      fullPath: `${cursor.fullPath}/${leafName}`,
      file,
    });
  }
  sortTree(root);
  return root;
}

function sortTree(folder: FolderNode): void {
  folder.children.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const child of folder.children) {
    if (child.kind === 'folder') sortTree(child);
  }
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
  // Everything expanded by default: seeing a file at second glance beats
  // opening one folder to remember which one it was in.
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(() => new Set());

  const tree = useMemo(() => buildTree(files), [files]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === '') return null;
    return [...files]
      .filter((file) => file.path.toLowerCase().includes(q))
      .sort((a, b) => a.path.localeCompare(b.path));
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

  function toggleFolder(fullPath: string): void {
    setCollapsedFolders((current) => {
      const next = new Set(current);
      if (next.has(fullPath)) next.delete(fullPath);
      else next.add(fullPath);
      return next;
    });
  }

  return (
    <aside className="ws-explorer" aria-label="Files">
      <header className="ws-explorer-head">
        <span className="ws-explorer-title">Explorer</span>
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
        <div className="ws-explorer-row ws-explorer-row-editing" style={{ paddingLeft: 12 }}>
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

      <div className="ws-explorer-tree" role="tree">
        {filtered !== null
          ? filtered.map((file) => (
              <FileRow
                key={file.id}
                file={file}
                depth={0}
                isActive={file.id === activeFileId}
                showFullPath
                canEdit={canEdit}
                renaming={renaming}
                setRenaming={setRenaming}
                commitRename={commitRename}
                onOpen={onOpen}
                onDelete={onDelete}
              />
            ))
          : tree.children.map((node) => (
              <TreeRow
                key={node.fullPath}
                node={node}
                depth={0}
                activeFileId={activeFileId}
                canEdit={canEdit}
                collapsed={collapsedFolders}
                toggle={toggleFolder}
                renaming={renaming}
                setRenaming={setRenaming}
                commitRename={commitRename}
                onOpen={onOpen}
                onDelete={onDelete}
              />
            ))}
      </div>

      {files.length === 0 && creating === null && (
        <p className="ws-explorer-empty muted">
          No files yet. {canEdit ? 'Create one to get started.' : 'A member will add files.'}
        </p>
      )}
    </aside>
  );
}

interface TreeRowProps {
  readonly node: TreeNode;
  readonly depth: number;
  readonly activeFileId: string | null;
  readonly canEdit: boolean;
  readonly collapsed: ReadonlySet<string>;
  readonly toggle: (fullPath: string) => void;
  readonly renaming: { id: string; path: string } | null;
  readonly setRenaming: (next: { id: string; path: string } | null) => void;
  readonly commitRename: () => void;
  readonly onOpen: (fileId: string) => void;
  readonly onDelete: (fileId: string) => void;
}

function TreeRow(props: TreeRowProps): React.ReactElement {
  const { node, depth, collapsed, toggle } = props;
  if (node.kind === 'folder') {
    const isCollapsed = collapsed.has(node.fullPath);
    return (
      <>
        <div
          className="ws-explorer-row ws-explorer-row-folder"
          style={{ paddingLeft: 8 + depth * 12 }}
          role="treeitem"
          aria-expanded={!isCollapsed}
          data-testid={`explorer-folder-${node.fullPath}`}
        >
          <button
            type="button"
            className="ws-explorer-open ws-explorer-folder-btn"
            onClick={() => {
              toggle(node.fullPath);
            }}
          >
            <ChevronIcon collapsed={isCollapsed} />
            <FolderIcon open={!isCollapsed} />
            <span className="ws-explorer-path">{node.name}</span>
          </button>
        </div>
        {!isCollapsed &&
          node.children.map((child) => (
            <TreeRow key={child.fullPath} {...props} node={child} depth={depth + 1} />
          ))}
      </>
    );
  }
  return (
    <FileRow
      file={node.file}
      depth={depth}
      isActive={node.file.id === props.activeFileId}
      canEdit={props.canEdit}
      renaming={props.renaming}
      setRenaming={props.setRenaming}
      commitRename={props.commitRename}
      onOpen={props.onOpen}
      onDelete={props.onDelete}
    />
  );
}

interface FileRowProps {
  readonly file: FileSummary;
  readonly depth: number;
  readonly isActive: boolean;
  readonly canEdit: boolean;
  readonly showFullPath?: boolean;
  readonly renaming: { id: string; path: string } | null;
  readonly setRenaming: (next: { id: string; path: string } | null) => void;
  readonly commitRename: () => void;
  readonly onOpen: (fileId: string) => void;
  readonly onDelete: (fileId: string) => void;
}

function FileRow({
  file,
  depth,
  isActive,
  canEdit,
  showFullPath = false,
  renaming,
  setRenaming,
  commitRename,
  onOpen,
  onDelete,
}: FileRowProps): React.ReactElement {
  const isRenaming = renaming?.id === file.id;
  const displayName = showFullPath
    ? file.path
    : (file.path.split('/').filter(Boolean).pop() ?? file.path);
  return (
    <div
      className={`ws-explorer-row${isActive ? ' ws-explorer-row-active' : ''}`}
      style={{ paddingLeft: 8 + depth * 12 }}
      role="treeitem"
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
          title={file.path}
        >
          <span className="ws-explorer-chevron-spacer" aria-hidden />
          <FileIcon path={file.path} language={file.language} />
          <span className="ws-explorer-path">{displayName}</span>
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
    </div>
  );
}

function ChevronIcon({ collapsed }: { collapsed: boolean }): React.ReactElement {
  return (
    <svg
      viewBox="0 0 12 12"
      width="10"
      height="10"
      className={`ws-explorer-chevron${collapsed ? '' : ' ws-explorer-chevron-open'}`}
      aria-hidden
    >
      <path
        d="M4 2l4 4-4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FolderIcon({ open }: { open: boolean }): React.ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden className="ws-explorer-folder-icon">
      {open ? (
        <path
          d="M2 4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1V6H2.5L2 4z M2 6h12l-1 6.5H3L2 6z"
          fill="currentColor"
          opacity="0.85"
        />
      ) : (
        <path
          d="M2 4a1 1 0 0 1 1-1h3l1.5 1.5H13a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4z"
          fill="currentColor"
          opacity="0.85"
        />
      )}
    </svg>
  );
}

/**
 * A per-extension file icon. Resolves in three passes: bundled language name
 * first (that is what the editor's syntax pack knows), then a wider extension
 * table for the languages we don't syntax-highlight but should still label,
 * then a generic doc-with-corner fallback for anything else. Each entry is a
 * small colored tile with a one- or two-glyph label — cheap to render and
 * enough for the "which file is which" glance a real IDE icon set solves.
 */
function FileIcon({
  path,
  language,
}: {
  path: string;
  language: string | null;
}): React.ReactElement {
  const spec = resolveIcon(path, language);
  if (spec === null) {
    return (
      <span className="ws-file-icon ws-file-icon-generic" aria-hidden>
        <svg viewBox="0 0 16 16" width="12" height="12">
          <path
            d="M4 2h5l3 3v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
          <path
            d="M9 2v3h3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }
  return (
    <span
      className="ws-file-icon"
      data-language={language ?? ''}
      style={{ background: spec.bg, color: spec.fg }}
      aria-hidden
    >
      {spec.letter}
    </span>
  );
}

interface IconSpec {
  readonly letter: string;
  readonly bg: string;
  readonly fg: string;
}

/**
 * Try the language name (from the editor's syntax packs), then the raw
 * extension. Returns null for anything not recognised so the caller renders
 * a generic document icon rather than an ambiguous coloured tile.
 */
function resolveIcon(path: string, language: string | null): IconSpec | null {
  if (language !== null) {
    const byLanguage = ICON_SPEC_BY_LANGUAGE[language];
    if (byLanguage !== undefined) return byLanguage;
  }
  const idx = path.lastIndexOf('.');
  if (idx < 0) return null;
  const ext = path.slice(idx + 1).toLowerCase();
  return ICON_SPEC_BY_EXT[ext] ?? null;
}

const ICON_SPEC_BY_LANGUAGE: Record<string, IconSpec> = {
  typescript: { letter: 'TS', bg: '#3178c6', fg: '#ffffff' },
  javascript: { letter: 'JS', bg: '#f7df1e', fg: '#1f1f1f' },
  json: { letter: '{}', bg: '#8b8b8b', fg: '#ffffff' },
  css: { letter: '#', bg: '#264de4', fg: '#ffffff' },
  html: { letter: '<>', bg: '#e34c26', fg: '#ffffff' },
  markdown: { letter: 'M↓', bg: '#455a64', fg: '#ffffff' },
};

/**
 * Extension → icon for languages we don't bundle a syntax pack for. These
 * still show a colored tile so the file tree reads correctly at a glance;
 * the editor falls back to plain text when opening them.
 */
const ICON_SPEC_BY_EXT: Record<string, IconSpec> = {
  ts: ICON_SPEC_BY_LANGUAGE.typescript!,
  tsx: { letter: 'TSX', bg: '#3178c6', fg: '#ffffff' },
  js: ICON_SPEC_BY_LANGUAGE.javascript!,
  jsx: { letter: 'JSX', bg: '#f7df1e', fg: '#1f1f1f' },
  json: ICON_SPEC_BY_LANGUAGE.json!,
  css: ICON_SPEC_BY_LANGUAGE.css!,
  scss: { letter: 'S#', bg: '#cc6699', fg: '#ffffff' },
  html: ICON_SPEC_BY_LANGUAGE.html!,
  md: ICON_SPEC_BY_LANGUAGE.markdown!,
  markdown: ICON_SPEC_BY_LANGUAGE.markdown!,
  mdx: { letter: 'MX', bg: '#1a76ae', fg: '#ffffff' },
  py: { letter: 'PY', bg: '#3776ab', fg: '#ffe873' },
  rs: { letter: 'RS', bg: '#000000', fg: '#f79237' },
  go: { letter: 'GO', bg: '#00add8', fg: '#ffffff' },
  java: { letter: 'JV', bg: '#b07219', fg: '#ffffff' },
  kt: { letter: 'KT', bg: '#7f52ff', fg: '#ffffff' },
  swift: { letter: 'SW', bg: '#f05138', fg: '#ffffff' },
  rb: { letter: 'RB', bg: '#701516', fg: '#ffffff' },
  php: { letter: 'PHP', bg: '#4f5d95', fg: '#ffffff' },
  c: { letter: 'C', bg: '#555555', fg: '#ffffff' },
  h: { letter: 'H', bg: '#8b4513', fg: '#ffffff' },
  cpp: { letter: 'C++', bg: '#00599c', fg: '#ffffff' },
  cs: { letter: 'C#', bg: '#178600', fg: '#ffffff' },
  sh: { letter: '$', bg: '#2e2e2e', fg: '#7cffb2' },
  bash: { letter: '$', bg: '#2e2e2e', fg: '#7cffb2' },
  zsh: { letter: '$', bg: '#2e2e2e', fg: '#7cffb2' },
  yml: { letter: 'YML', bg: '#cb171e', fg: '#ffffff' },
  yaml: { letter: 'YML', bg: '#cb171e', fg: '#ffffff' },
  toml: { letter: 'TML', bg: '#9c4221', fg: '#ffffff' },
  xml: { letter: 'X', bg: '#005a9e', fg: '#ffffff' },
  sql: { letter: 'SQL', bg: '#336791', fg: '#ffffff' },
  svg: { letter: 'SVG', bg: '#ffb13b', fg: '#1f1f1f' },
  png: { letter: 'IMG', bg: '#764abc', fg: '#ffffff' },
  jpg: { letter: 'IMG', bg: '#764abc', fg: '#ffffff' },
  jpeg: { letter: 'IMG', bg: '#764abc', fg: '#ffffff' },
  gif: { letter: 'IMG', bg: '#764abc', fg: '#ffffff' },
  webp: { letter: 'IMG', bg: '#764abc', fg: '#ffffff' },
  env: { letter: 'ENV', bg: '#ecd53f', fg: '#1f1f1f' },
  lock: { letter: 'LK', bg: '#6c6c6c', fg: '#ffffff' },
  txt: { letter: 'TXT', bg: '#5c5c5c', fg: '#ffffff' },
  gitignore: { letter: '.gi', bg: '#f14e32', fg: '#ffffff' },
  dockerfile: { letter: 'DK', bg: '#2496ed', fg: '#ffffff' },
};
