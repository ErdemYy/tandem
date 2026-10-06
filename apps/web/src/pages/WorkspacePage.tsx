import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { FileSummary } from '@tandem/crdt';
import type { AwarenessStateV2, Role } from '@tandem/protocol';

import { api, type Me, type WorkspaceComment } from '../api/client.js';
import { acquireReplicaLease, type ReplicaLease } from '../offline/replica-lease.js';
import { indexedDbStore } from '../offline/store.js';
import { navigate, replaceUrl } from '../routing.js';
import { ThemeToggle } from '../theme/theme.js';
import { ActivityBar, type ActivityView } from '../workspaces/ActivityBar.js';
import { Breadcrumbs } from '../workspaces/Breadcrumbs.js';
import { CommandPalette, type Command } from '../workspaces/CommandPalette.js';
import type { PendingSelection } from '../workspaces/CommentPanel.js';
import { Explorer } from '../workspaces/Explorer.js';
import { MenuBar, type MenuGroup } from '../workspaces/MenuBar.js';
import { WelcomeView } from '../workspaces/WelcomeView.js';
import { StatusBar } from '../workspaces/StatusBar.js';
import { TabBar } from '../workspaces/TabBar.js';
import { WorkspaceEditor, type WorkspaceEditorHandle } from '../workspaces/WorkspaceEditor.js';
import type { ConnectionStatus } from '../workspaces/client.js';
import { anchorForSelection, resolveAnchor } from '../workspaces/comments/anchors.js';
import { languageFromPath } from '../workspaces/paths.js';
import { Workspace } from '../workspaces/workspace.js';

// Panels the user opens on demand: keep them off the initial workspace chunk. Each is
// rendered inside its own Suspense boundary at the call site, with `fallback={null}`
// because the panel is triggered by an explicit user action and a chunk fetch on a
// live workspace is fast — a spinner in a side panel would be more noise than help.
const AgentPanel = lazy(() =>
  import('../workspaces/AgentPanel.js').then((m) => ({ default: m.AgentPanel })),
);
const CommentPanel = lazy(() =>
  import('../workspaces/CommentPanel.js').then((m) => ({ default: m.CommentPanel })),
);
const ExtensionsPanel = lazy(() =>
  import('../workspaces/ExtensionsPanel.js').then((m) => ({ default: m.ExtensionsPanel })),
);
const RunDebugPanel = lazy(() =>
  import('../workspaces/RunDebugPanel.js').then((m) => ({ default: m.RunDebugPanel })),
);
const SearchPanel = lazy(() =>
  import('../workspaces/SearchPanel.js').then((m) => ({ default: m.SearchPanel })),
);
const SourceControlPanel = lazy(() =>
  import('../workspaces/SourceControlPanel.js').then((m) => ({
    default: m.SourceControlPanel,
  })),
);
const ShareDialog = lazy(() =>
  import('../workspaces/ShareDialog.js').then((m) => ({ default: m.ShareDialog })),
);
const VersionPanel = lazy(() =>
  import('../workspaces/VersionPanel.js').then((m) => ({ default: m.VersionPanel })),
);

/**
 * The IDE shell (ADR-0017).
 *
 * Owns the client-side `Workspace` for the length of the visit, wires its callbacks
 * to React state, and lays out Explorer + TabBar + Editor + StatusBar. The command
 * palette is opened with Cmd/Ctrl+K and works off the same state — every command it
 * lists is a real handler on this page.
 */

// Small lucide-style stroke icons used by command palette rows. Kept inline
// so the palette does not need a mapping table; the palette accepts a React
// element and just renders it.
function PaletteIconPlus(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <line
        x1="10"
        y1="4"
        x2="10"
        y2="16"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <line
        x1="4"
        y1="10"
        x2="16"
        y2="10"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}
function PaletteIconClose(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <line
        x1="5"
        y1="5"
        x2="15"
        y2="15"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      <line
        x1="15"
        y1="5"
        x2="5"
        y2="15"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}
function PaletteIconTrash(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <path
        d="M5 6h10M8 6V4h4v2M6 6l1 10h6l1-10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function PaletteIconFile(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <path
        d="M6 3h5l4 4v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M11 3v4h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function PaletteIconBack(): React.ReactElement {
  return (
    <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
      <path
        d="M12 4l-6 6 6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function websocketUrl(): string {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

/** Presence expires on the server after thirty seconds; keep it alive. */
const HEARTBEAT_MS = 10_000;

export interface WorkspacePageProps {
  readonly workspaceId: string;
  readonly initialFileId: string | null;
  readonly me: Me;
}

export function WorkspacePage({
  workspaceId,
  initialFileId,
  me,
}: WorkspacePageProps): React.ReactElement {
  const [title, setTitle] = useState<string>('');
  const [files, setFiles] = useState<readonly FileSummary[]>([]);
  const [openFileIds, setOpenFileIds] = useState<readonly string[]>(() =>
    initialFileId === null ? [] : [initialFileId],
  );
  const [activeFileId, setActiveFileId] = useState<string | null>(initialFileId);
  const [snapshotKeys, setSnapshotKeys] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [role, setRole] = useState<Role | null>(null);
  const [peers, setPeers] = useState<ReadonlyMap<string, AwarenessStateV2>>(() => new Map());
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [sidePanel, setSidePanel] = useState<'comments' | 'versions' | null>(null);
  const [agentOpen, setAgentOpen] = useState(true);
  const [activityView, setActivityView] = useState<ActivityView>('explorer');
  const [pendingComment, setPendingComment] = useState<PendingSelection | null>(null);
  const [caret, setCaret] = useState<{ line: number; column: number } | null>(null);
  /**
   * Where each comment currently sits, or null when its anchor no longer resolves.
   * Keyed by comment id. Recomputed from the active file's replica whenever an
   * edit or a refresh moves things around.
   */
  const [placements, setPlacements] = useState<Map<string, { from: number; to: number } | null>>(
    () => new Map(),
  );

  const workspaceRef = useRef<Workspace | null>(null);
  const editorRef = useRef<WorkspaceEditorHandle | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .getWorkspace(workspaceId)
      .then((workspace) => {
        if (cancelled) return;
        setTitle(workspace.title);
      })
      .catch(() => {
        if (cancelled) return;
        setError('could not open this workspace');
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  // -------------------------------------------------------------- workspace lifecycle
  useEffect(() => {
    let disposed = false;
    let workspace: Workspace | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let lease: ReplicaLease | null = null;
    const store = indexedDbStore();
    const listeners: (() => void)[] = [];

    void acquireReplicaLease(me.id, workspaceId)
      .then(async (acquired) => {
        if (disposed) {
          void acquired.release();
          return;
        }
        lease = acquired;
        workspace = new Workspace({
          url: websocketUrl(),
          workspaceId,
          clientId: acquired.clientId,
          getTicket: async () => (await api.wsTicket(workspaceId)).ticket,
          persistence: store,
          onStatus: (next) => {
            setStatus(next);
          },
          onRole: (granted) => {
            setRole(granted);
          },
          onError: (code, message) => {
            setError(`${code}: ${message}`);
          },
          onStale: () => {
            // A too-far-behind replica in a workspace is a rare event and the
            // recovery story is not yet as thorough as v1 documents. For now: tell
            // the user, drop the persisted state, and reload the page — a clean
            // replica id gets minted on the next mount.
            setError('This copy was too far behind; please reload.');
          },
          onTreeChange: () => {
            if (workspace === null) return;
            setFiles(workspace.files());
          },
          onFileChange: (fileId, patches) => {
            if (patches.length === 0) {
              // A fresh snapshot: bump the key so the editor rebuilds if this is
              // the active file, and clear any patch buffer for it.
              setSnapshotKeys((current) => {
                const next = new Map(current);
                next.set(fileId, (next.get(fileId) ?? 0) + 1);
                return next;
              });
              return;
            }
            // Otherwise: an incremental change. Only the visible editor needs the
            // patches — for files open in other tabs (not on screen), the doc has
            // already mutated in place, and when the user switches back the editor
            // will read the current text on mount.
            if (fileId === activeFileIdRef.current) {
              editorRef.current?.applyPatches(patches);
            }
          },
          onPeersChange: (nextPeers) => {
            setPeers(new Map(nextPeers));
          },
          onPending: setPending,
        });
        workspaceRef.current = workspace;

        // The URL's fileId is opened before restore so `restore()` sees it in the
        // open set and hydrates the doc from IDB. `openFile` is safe to call
        // pre-connect: the client buffers the underlying `file.open` message
        // until the socket is up.
        if (initialFileId !== null) workspace.openFile(initialFileId);

        // Load tree + open file docs from IndexedDB before opening the socket, so
        // the first paint after a refresh shows the last-known state instead of a
        // blank pane while the handshake is in flight. LWW handles convergence
        // when `workspace.sync` arrives.
        await workspace.restore();
        if (disposed) return;

        workspace.connect();
        heartbeat = setInterval(() => {
          workspace?.heartbeat();
        }, HEARTBEAT_MS);

        // A closing tab flushes best-effort. The workspace's own persistence hooks
        // do the sync journal write.
        const onPagehide = (): void => {
          void workspace?.close();
        };
        addEventListener('pagehide', onPagehide);
        listeners.push(() => {
          removeEventListener('pagehide', onPagehide);
        });
      })
      .catch(() => {
        if (!disposed) setError('could not connect to this workspace');
      });

    return () => {
      disposed = true;
      for (const remove of listeners) remove();
      if (heartbeat !== null) clearInterval(heartbeat);
      void workspace?.close();
      workspaceRef.current = null;
      store.close();
      void lease?.release();
    };
    // Rebuild on workspaceId change; `initialFileId` is intentionally not a dep so
    // navigating within the workspace does not tear down the socket.
  }, [workspaceId, me.id]);

  // Keep a ref so the workspace's onFileChange callback (captured on construct)
  // can read the current active file without re-binding.
  const activeFileIdRef = useRef<string | null>(initialFileId);
  useEffect(() => {
    activeFileIdRef.current = activeFileId;
  }, [activeFileId]);

  // Deep-link updates: reflect activeFileId back into the URL so the page can be
  // reloaded or shared.
  useEffect(() => {
    replaceUrl({ name: 'workspace', id: workspaceId, fileId: activeFileId });
  }, [workspaceId, activeFileId]);

  // A pending draft and per-comment placements refer to positions in a specific
  // file's replica. Switching files invalidates both; the panel's next refresh
  // will resolve the new file's comments and repopulate.
  useEffect(() => {
    setPendingComment(null);
    setPlacements(new Map());
  }, [activeFileId]);

  // Cmd/Ctrl+K opens the palette. Also ? to open shortcuts is not there yet — the
  // shell is intentionally sparse for now.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const isPalette =
        (event.key === 'k' || event.key === 'K') && (event.metaKey || event.ctrlKey);
      if (!isPalette) return;
      event.preventDefault();
      setPaletteOpen((open) => !open);
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, []);

  // -------------------------------------------------------------- handlers
  const openFile = useCallback((fileId: string) => {
    const workspace = workspaceRef.current;
    if (workspace === null) return;
    if (!workspace.isOpen(fileId)) workspace.openFile(fileId);
    setOpenFileIds((current) => (current.includes(fileId) ? current : [...current, fileId]));
    setActiveFileId(fileId);
    // Focus the editor on next tick, once it has mounted with the new file.
    queueMicrotask(() => editorRef.current?.focus());
  }, []);

  const closeFile = useCallback(
    (fileId: string) => {
      const workspace = workspaceRef.current;
      if (workspace === null) return;
      workspace.closeFile(fileId);
      setSnapshotKeys((current) => {
        if (!current.has(fileId)) return current;
        const next = new Map(current);
        next.delete(fileId);
        return next;
      });
      setOpenFileIds((current) => {
        const next = current.filter((id) => id !== fileId);
        if (fileId === activeFileId) {
          // Focus the neighbour on the same side we were reading — feels less like
          // a shuffle. Prefer the next tab, otherwise the previous.
          const idx = current.indexOf(fileId);
          const candidate = next[idx] ?? next[idx - 1] ?? null;
          setActiveFileId(candidate);
        }
        return next;
      });
    },
    [activeFileId],
  );

  const createFile = useCallback((path: string) => {
    const workspace = workspaceRef.current;
    if (workspace === null) return;
    const id = crypto.randomUUID();
    workspace.createFile(id, path, languageFromPath(path));
    // Open it too, so the caller doesn't have to.
    workspace.openFile(id);
    setOpenFileIds((current) => (current.includes(id) ? current : [...current, id]));
    setActiveFileId(id);
  }, []);

  const renameFile = useCallback((fileId: string, path: string) => {
    const workspace = workspaceRef.current;
    if (workspace === null) return;
    workspace.renameFile(fileId, path);
    workspace.setLanguage(fileId, languageFromPath(path));
  }, []);

  const deleteFile = useCallback(
    (fileId: string) => {
      const workspace = workspaceRef.current;
      if (workspace === null) return;
      workspace.deleteFile(fileId);
      // Local delete also closes any open handle inside Workspace; mirror that in
      // this page's state so the tab disappears too.
      closeFile(fileId);
    },
    [closeFile],
  );

  // -------------------------------------------------------------- command palette
  const commands = useMemo<Command[]>(() => {
    const out: Command[] = [];
    const canEdit = role !== null && role !== 'viewer';

    if (canEdit) {
      out.push({
        id: 'file.new',
        label: 'New file…',
        hint: 'Add a new file to this workspace',
        group: 'Actions',
        icon: <PaletteIconPlus />,
        run: () => {
          const path = prompt('Path for the new file (e.g. /src/index.ts)');
          if (path === null) return;
          createFile(path);
        },
      });
    }

    if (activeFileId !== null) {
      const active = files.find((file) => file.id === activeFileId);
      const label = active?.path ?? '(deleted)';
      out.push({
        id: 'file.close.active',
        label: `Close ${label}`,
        hint: 'Close the current file',
        group: 'Actions',
        icon: <PaletteIconClose />,
        run: () => {
          closeFile(activeFileId);
        },
      });
      if (canEdit && active !== undefined) {
        out.push({
          id: 'file.delete.active',
          label: `Delete ${label}`,
          hint: 'Delete the current file for everyone',
          group: 'Actions',
          icon: <PaletteIconTrash />,
          run: () => {
            if (confirm(`Delete ${label}?`)) deleteFile(activeFileId);
          },
        });
      }
    }

    for (const file of files) {
      if (file.id === activeFileId) continue;
      out.push({
        id: `file.open.${file.id}`,
        label: `Open ${file.path}`,
        hint: 'Switch to this file',
        group: 'Files',
        icon: <PaletteIconFile />,
        run: () => {
          openFile(file.id);
        },
      });
    }

    out.push({
      id: 'workspace.back',
      label: 'Back to workspaces',
      hint: 'Leave this workspace',
      group: 'Navigation',
      icon: <PaletteIconBack />,
      run: () => {
        navigate({ name: 'list' });
      },
    });

    return out;
  }, [files, activeFileId, role, createFile, closeFile, deleteFile, openFile]);

  // -------------------------------------------------------------- comments
  /**
   * Recompute where each comment currently sits in the active file, and push the
   * ranges down to the editor so it can draw them. Called after a fetch, and
   * whenever the active file changes.
   */
  const placeAll = useCallback(
    (comments: readonly WorkspaceComment[]) => {
      const workspace = workspaceRef.current;
      if (workspace === null || activeFileId === null) return;
      const doc = workspace.docFor(activeFileId);
      if (doc === null) return;

      const next = new Map<string, { from: number; to: number } | null>();
      for (const comment of comments) next.set(comment.id, resolveAnchor(doc, comment.anchor));
      setPlacements(next);

      const editor = editorRef.current;
      if (editor === null) return;
      editor.showRanges(
        comments.flatMap((comment) => {
          const range = next.get(comment.id);
          return range === null || range === undefined
            ? []
            : [{ id: comment.id, from: range.from, to: range.to, resolved: comment.resolved }];
        }),
      );
    },
    [activeFileId],
  );

  /**
   * Open the comment panel, starting a draft when there is something selected in
   * the editor. Reading existing comments must not require selecting anything
   * first — that shape means the reader cannot see a thread without highlighting
   * a word at random.
   */
  function openComments(): void {
    setSidePanel('comments');

    const workspace = workspaceRef.current;
    const editor = editorRef.current;
    if (workspace === null || activeFileId === null || editor === null) return;
    const doc = workspace.docFor(activeFileId);
    if (doc === null) return;

    const selection = editor.getSelection();
    if (selection === null || selection.from === selection.to) return;

    const anchor = anchorForSelection(doc, selection.from, selection.to);
    if (anchor === null) return;
    const text = editor.getText() ?? '';
    setPendingComment({ anchor, quoted: text.slice(selection.from, selection.to) });
  }

  const restoreIntoActiveFile = useCallback((fileId: string, text: string) => {
    const workspace = workspaceRef.current;
    if (workspace === null) return;
    // The panel already asked the reader to confirm. The workspace applies this
    // as an ordinary local edit; the collab loop pushes it to every peer.
    workspace.overwriteOpenFile(fileId, text);
  }, []);

  // -------------------------------------------------------------- render
  const canEdit = role !== null && role !== 'viewer';
  const activeFile = activeFileId === null ? null : files.find((f) => f.id === activeFileId);

  // Top menu bar — the full VS Code layout: File / Edit / Selection / View /
  // Go / Run / Terminal / Help. Every item either wires to a real handler
  // this page already has, or dims itself when the backing feature has not
  // landed yet, so the shape of a real IDE menu bar is visible from day one.
  function newFilePrompt(): void {
    const path = prompt('Path for the new file (e.g. /src/index.ts)');
    if (path === null) return;
    createFile(path);
  }
  function dispatchEditorKey(key: string, opts: { ctrl?: boolean; shift?: boolean } = {}): void {
    const target = document.querySelector('.ws-editor .cm-content');
    if (target === null) return;
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        ctrlKey: opts.ctrl ?? false,
        shiftKey: opts.shift ?? false,
        bubbles: true,
      }),
    );
  }
  const menus: readonly MenuGroup[] = [
    {
      label: 'File',
      items: [
        {
          kind: 'action',
          label: 'New File…',
          shortcut: 'Ctrl+N',
          disabled: !canEdit,
          run: newFilePrompt,
        },
        {
          kind: 'action',
          label: 'New Window',
          shortcut: 'Ctrl+Shift+N',
          run: () => {
            window.open(location.href, '_blank');
          },
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Open File…',
          shortcut: 'Ctrl+O',
          run: () => {
            setPaletteOpen(true);
          },
        },
        {
          kind: 'submenu',
          label: 'Open Recent',
          items:
            files.length === 0
              ? [{ kind: 'action', label: '(no files yet)', disabled: true, run: () => undefined }]
              : files.slice(0, 10).map(
                  (file) =>
                    ({
                      kind: 'action',
                      label: file.path,
                      run: () => {
                        openFile(file.id);
                      },
                    }) as const,
                ),
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Save',
          shortcut: 'Ctrl+S',
          disabled: activeFileId === null,
          run: () => {
            // Tandem persists on every keystroke through the CRDT; the file
            // is safe on disk before the reader can lift a finger from the
            // key. Save is here for muscle memory — nothing to do.
          },
        },
        {
          kind: 'action',
          label: 'Save All',
          shortcut: 'Ctrl+K S',
          disabled: openFileIds.length === 0,
          run: () => {
            // Same as Save: the CRDT auto-persists everything.
          },
        },
        { kind: 'separator' },
        {
          kind: 'submenu',
          label: 'Share',
          disabled: role !== 'owner',
          items: [
            {
              kind: 'action',
              label: 'Open Share Dialog…',
              run: () => {
                setSharing(true);
              },
            },
            {
              kind: 'action',
              label: 'Copy Workspace URL',
              run: () => {
                void navigator.clipboard.writeText(location.href).catch(() => undefined);
              },
            },
          ],
        },
        {
          kind: 'submenu',
          label: 'Preferences',
          items: [
            {
              kind: 'action',
              label: 'Toggle Agent Panel',
              run: () => {
                setAgentOpen((open) => !open);
              },
            },
            {
              kind: 'action',
              label: 'Toggle Comments Panel',
              disabled: activeFileId === null,
              run: openComments,
            },
            {
              kind: 'action',
              label: 'Toggle Versions Panel',
              run: () => {
                setSidePanel((current) => (current === 'versions' ? null : 'versions'));
              },
            },
          ],
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Revert File',
          disabled: activeFileId === null,
          run: () => {
            if (confirm('Revert unsynced local edits on this file?')) {
              // A soft revert: reload the page keeps the URL. IndexedDB will
              // re-hydrate from the last snapshot the workspace persisted.
              location.reload();
            }
          },
        },
        {
          kind: 'action',
          label: 'Close Editor',
          shortcut: 'Ctrl+W',
          disabled: activeFileId === null,
          run: () => {
            if (activeFileId !== null) closeFile(activeFileId);
          },
        },
        {
          kind: 'action',
          label: 'Delete File…',
          disabled: !canEdit || activeFile === null || activeFile === undefined,
          run: () => {
            if (activeFileId === null || activeFile === null || activeFile === undefined) return;
            if (confirm(`Delete ${activeFile.path}?`)) deleteFile(activeFileId);
          },
        },
        {
          kind: 'action',
          label: 'Close Workspace',
          shortcut: 'Ctrl+K F',
          run: () => {
            navigate({ name: 'list' });
          },
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Sign Out',
          run: () => {
            void api.logout().finally(() => {
              location.href = '/';
            });
          },
        },
      ],
    },
    {
      label: 'Edit',
      items: [
        {
          kind: 'action',
          label: 'Undo',
          shortcut: 'Ctrl+Z',
          disabled: !canEdit,
          run: () => {
            dispatchEditorKey('z', { ctrl: true });
          },
        },
        {
          kind: 'action',
          label: 'Redo',
          shortcut: 'Ctrl+Shift+Z',
          disabled: !canEdit,
          run: () => {
            dispatchEditorKey('z', { ctrl: true, shift: true });
          },
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Cut',
          shortcut: 'Ctrl+X',
          disabled: !canEdit,
          run: () => {
            document.execCommand?.('cut');
          },
        },
        {
          kind: 'action',
          label: 'Copy',
          shortcut: 'Ctrl+C',
          run: () => {
            document.execCommand?.('copy');
          },
        },
        {
          kind: 'action',
          label: 'Paste',
          shortcut: 'Ctrl+V',
          disabled: !canEdit,
          run: () => {
            document.execCommand?.('paste');
          },
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Find in File',
          shortcut: 'Ctrl+F',
          disabled: activeFileId === null,
          run: () => {
            dispatchEditorKey('f', { ctrl: true });
          },
        },
        {
          kind: 'action',
          label: 'Find in Workspace…',
          shortcut: 'Ctrl+Shift+F',
          run: () => {
            setActivityView('search');
          },
        },
      ],
    },
    {
      label: 'Selection',
      items: [
        {
          kind: 'action',
          label: 'Select All',
          shortcut: 'Ctrl+A',
          disabled: activeFileId === null,
          run: () => {
            dispatchEditorKey('a', { ctrl: true });
          },
        },
        {
          kind: 'action',
          label: 'Expand Selection',
          shortcut: 'Alt+Shift+Right',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Shrink Selection',
          shortcut: 'Alt+Shift+Left',
          disabled: true,
          run: () => undefined,
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Copy Line Up',
          shortcut: 'Alt+Shift+Up',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Copy Line Down',
          shortcut: 'Alt+Shift+Down',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Move Line Up',
          shortcut: 'Alt+Up',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Move Line Down',
          shortcut: 'Alt+Down',
          disabled: true,
          run: () => undefined,
        },
      ],
    },
    {
      label: 'View',
      items: [
        {
          kind: 'action',
          label: 'Command Palette…',
          shortcut: 'Ctrl+K',
          run: () => {
            setPaletteOpen(true);
          },
        },
        { kind: 'separator' },
        {
          kind: 'submenu',
          label: 'Appearance',
          items: [
            {
              kind: 'action',
              label: agentOpen ? 'Hide Agent Panel' : 'Show Agent Panel',
              run: () => {
                setAgentOpen((open) => !open);
              },
            },
            {
              kind: 'action',
              label: sidePanel === 'comments' ? 'Hide Comments' : 'Show Comments',
              disabled: activeFileId === null,
              run: openComments,
            },
            {
              kind: 'action',
              label: sidePanel === 'versions' ? 'Hide Versions' : 'Show Versions',
              run: () => {
                setSidePanel((current) => (current === 'versions' ? null : 'versions'));
              },
            },
          ],
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Explorer',
          shortcut: 'Ctrl+Shift+E',
          run: () => {
            setActivityView('explorer');
          },
        },
        {
          kind: 'action',
          label: 'Search',
          shortcut: 'Ctrl+Shift+F',
          run: () => {
            setActivityView('search');
          },
        },
        {
          kind: 'action',
          label: 'Source Control',
          shortcut: 'Ctrl+Shift+G',
          run: () => {
            setActivityView('scm');
          },
        },
        {
          kind: 'action',
          label: 'Run and Debug',
          shortcut: 'Ctrl+Shift+D',
          run: () => {
            setActivityView('run');
          },
        },
        {
          kind: 'action',
          label: 'Extensions',
          shortcut: 'Ctrl+Shift+X',
          run: () => {
            setActivityView('extensions');
          },
        },
      ],
    },
    {
      label: 'Go',
      items: [
        {
          kind: 'action',
          label: 'Go to File…',
          shortcut: 'Ctrl+P',
          run: () => {
            setPaletteOpen(true);
          },
        },
        {
          kind: 'action',
          label: 'Go to Symbol…',
          shortcut: 'Ctrl+Shift+O',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Go to Line…',
          shortcut: 'Ctrl+G',
          disabled: true,
          run: () => undefined,
        },
        { kind: 'separator' },
        {
          kind: 'submenu',
          label: 'Recent Files',
          items:
            files.length === 0
              ? [{ kind: 'action', label: '(no files yet)', disabled: true, run: () => undefined }]
              : files.slice(0, 10).map(
                  (file) =>
                    ({
                      kind: 'action',
                      label: file.path,
                      disabled: file.id === activeFileId,
                      run: () => {
                        openFile(file.id);
                      },
                    }) as const,
                ),
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Back to Workspaces',
          run: () => {
            navigate({ name: 'list' });
          },
        },
      ],
    },
    {
      label: 'Run',
      items: [
        {
          kind: 'action',
          label: 'Start Debugging',
          shortcut: 'F5',
          disabled: true,
          run: () => undefined,
        },
        {
          kind: 'action',
          label: 'Run Without Debugging',
          shortcut: 'Ctrl+F5',
          disabled: true,
          run: () => undefined,
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'Open Run and Debug',
          shortcut: 'Ctrl+Shift+D',
          run: () => {
            setActivityView('run');
          },
        },
      ],
    },
    {
      label: 'Terminal',
      items: [
        {
          kind: 'action',
          label: 'New Terminal',
          shortcut: 'Ctrl+`',
          disabled: true,
          run: () => undefined,
        },
        { kind: 'action', label: 'Split Terminal', disabled: true, run: () => undefined },
        { kind: 'separator' },
        { kind: 'action', label: 'Kill Terminal', disabled: true, run: () => undefined },
      ],
    },
    {
      label: 'Help',
      items: [
        {
          kind: 'action',
          label: 'Welcome',
          run: () => {
            if (activeFileId !== null) closeFile(activeFileId);
          },
        },
        {
          kind: 'action',
          label: 'Keyboard Shortcuts',
          run: () => {
            setPaletteOpen(true);
          },
        },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'View Source on GitHub',
          run: () => {
            window.open('https://github.com/ErdemYy/tandem', '_blank');
          },
        },
        { kind: 'action', label: 'Report Issue', disabled: true, run: () => undefined },
        { kind: 'separator' },
        {
          kind: 'action',
          label: 'About Tandem…',
          run: () => {
            alert('Tandem — a real-time collaborative editor on a hand-written RGA sequence CRDT.');
          },
        },
      ],
    },
  ];
  const peerCount = Math.max(
    0,
    peers.size - (peers.has(workspaceRef.current?.clientId ?? '') ? 1 : 0),
  );
  const activeSnapshotKey = activeFileId === null ? 0 : (snapshotKeys.get(activeFileId) ?? 0);
  const activeHasDoc =
    activeFileId !== null && (workspaceRef.current?.docFor(activeFileId) ?? null) !== null;

  return (
    <div className="workspace-page">
      <MenuBar menus={menus} />
      <header className="ws-topbar">
        <div className="ws-topbar-left">
          <button
            type="button"
            className="icon-btn ghost back-btn"
            aria-label="Back to workspaces"
            title="Back to workspaces"
            onClick={() => {
              navigate({ name: 'list' });
            }}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
              <path
                d="M12 4l-6 6 6 6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <span className="ws-topbar-title" data-testid="workspace-title">
            {title || 'Workspace'}
          </span>
        </div>
        <div className="ws-topbar-right">
          {activeFileId !== null && (
            <button
              type="button"
              className="icon-btn"
              title="Comments (opens the panel and starts a draft when text is selected)"
              data-testid="open-comments"
              onClick={openComments}
            >
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
                <path
                  d="M3.5 5.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H8l-3.5 3v-3H5.5a2 2 0 0 1-2-2v-6z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                />
              </svg>
              Comment
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="Versions"
            data-testid="open-versions"
            onClick={() => {
              setSidePanel((current) => (current === 'versions' ? null : 'versions'));
            }}
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <circle cx="10" cy="10" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M10 6v4l2.5 1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Versions
          </button>
          <button
            type="button"
            className="icon-btn"
            title="Command palette (⌘K / Ctrl+K)"
            data-testid="open-palette"
            onClick={() => {
              setPaletteOpen(true);
            }}
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <rect
                x="3.5"
                y="4.5"
                width="13"
                height="11"
                rx="1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <path d="M6 10h8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            Commands
          </button>
          <button
            type="button"
            className={`icon-btn${agentOpen ? ' toggle-on' : ''}`}
            title={agentOpen ? 'Hide agent panel' : 'Show agent panel'}
            aria-pressed={agentOpen}
            data-testid="toggle-agent"
            onClick={() => {
              setAgentOpen((open) => !open);
            }}
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <path
                d="M10 3l1.9 4.2L16 9l-4.1 1.8L10 15l-1.9-4.2L4 9l4.1-1.8L10 3z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
            Agent
          </button>
          {role === 'owner' && (
            <button
              type="button"
              className="icon-btn accent"
              title="Share workspace"
              data-testid="open-share"
              onClick={() => {
                setSharing(true);
              }}
            >
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
                <circle
                  cx="6"
                  cy="10"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <circle
                  cx="14"
                  cy="5.5"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <circle
                  cx="14"
                  cy="14.5"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <line x1="8" y1="8.8" x2="12" y2="6.5" stroke="currentColor" strokeWidth="1.5" />
                <line x1="8" y1="11.2" x2="12" y2="13.5" stroke="currentColor" strokeWidth="1.5" />
              </svg>
              Share
            </button>
          )}
          <ThemeToggle />
        </div>
      </header>

      {error !== null && (
        <p className="error banner" role="alert" data-testid="workspace-error">
          {error}
        </p>
      )}

      <div className={`ws-body${agentOpen ? ' ws-body-with-agent' : ''}`}>
        <ActivityBar active={activityView} onSelect={setActivityView} />

        {activityView === 'explorer' && (
          <Explorer
            files={files}
            activeFileId={activeFileId}
            canEdit={canEdit}
            onOpen={openFile}
            onCreate={createFile}
            onRename={renameFile}
            onDelete={deleteFile}
          />
        )}
        {activityView === 'search' && (
          <Suspense fallback={null}>
            <SearchPanel
              workspace={workspaceRef.current}
              files={files}
              onOpen={(fileId) => {
                openFile(fileId);
              }}
            />
          </Suspense>
        )}
        {activityView === 'scm' && (
          <Suspense fallback={null}>
            <SourceControlPanel
              files={files}
              pending={pending}
              onOpenVersions={() => {
                setSidePanel('versions');
              }}
            />
          </Suspense>
        )}
        {activityView === 'run' && (
          <Suspense fallback={null}>
            <RunDebugPanel />
          </Suspense>
        )}
        {activityView === 'extensions' && (
          <Suspense fallback={null}>
            <ExtensionsPanel />
          </Suspense>
        )}

        <section className="ws-editor-column">
          <TabBar
            openFileIds={openFileIds}
            files={files}
            activeFileId={activeFileId}
            onSelect={openFile}
            onClose={closeFile}
          />
          <Breadcrumbs file={activeFile ?? null} />
          {activeFileId !== null && activeHasDoc && workspaceRef.current !== null ? (
            <WorkspaceEditor
              ref={editorRef}
              workspace={workspaceRef.current}
              fileId={activeFileId}
              snapshotKey={activeSnapshotKey}
              language={activeFile?.language ?? null}
              canEdit={canEdit}
              me={me}
              peers={peers}
              onCaretMove={setCaret}
            />
          ) : activeFileId === null ? (
            <WelcomeView
              workspaceTitle={title}
              recentFiles={files}
              canEdit={canEdit}
              onOpen={openFile}
              onNewFile={() => {
                const path = prompt('Path for the new file (e.g. /src/index.ts)');
                if (path === null) return;
                createFile(path);
              }}
              onOpenPalette={() => {
                setPaletteOpen(true);
              }}
            />
          ) : (
            <div className="ws-editor-empty" data-testid="editor-empty">
              Loading file…
            </div>
          )}
        </section>

        {agentOpen && (
          <Suspense fallback={null}>
            <AgentPanel
              workspaceId={workspaceId}
              workspaceTitle={title}
              activeFilePath={activeFile?.path ?? null}
              activeFileText={
                activeFileId === null
                  ? null
                  : (workspaceRef.current?.docFor(activeFileId)?.toString() ?? null)
              }
              onClose={() => {
                setAgentOpen(false);
              }}
            />
          </Suspense>
        )}
      </div>

      <StatusBar
        status={status}
        role={role}
        peerCount={peerCount}
        pending={pending}
        activePath={activeFile?.path ?? null}
        activeLanguage={activeFile?.language ?? null}
        caret={activeFileId === null ? null : caret}
      />

      <CommandPalette
        open={paletteOpen}
        commands={commands}
        onClose={() => {
          setPaletteOpen(false);
        }}
      />

      {sharing && (
        <Suspense fallback={null}>
          <ShareDialog
            workspaceId={workspaceId}
            onClose={() => {
              setSharing(false);
            }}
          />
        </Suspense>
      )}

      {sidePanel === 'comments' && activeFileId !== null && (
        <Suspense fallback={null}>
          <CommentPanel
            workspaceId={workspaceId}
            fileId={activeFileId}
            currentUserId={me.id}
            isOwner={role === 'owner'}
            pending={pendingComment}
            placements={placements}
            onClearPending={() => {
              setPendingComment(null);
            }}
            onHover={(id) => {
              editorRef.current?.highlight(id);
            }}
            onJump={(range) => {
              editorRef.current?.jumpTo(range);
            }}
            onChanged={placeAll}
            onClose={() => {
              setSidePanel(null);
              setPendingComment(null);
            }}
          />
        </Suspense>
      )}

      {sidePanel === 'versions' && (
        <Suspense fallback={null}>
          <VersionPanel
            workspaceId={workspaceId}
            canEdit={canEdit}
            activeTarget={
              activeFileId !== null && activeFile !== null && activeFile !== undefined
                ? { fileId: activeFileId, path: activeFile.path }
                : null
            }
            onRestore={restoreIntoActiveFile}
            onClose={() => {
              setSidePanel(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
