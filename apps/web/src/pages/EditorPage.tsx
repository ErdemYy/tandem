import { markdown } from '@codemirror/lang-markdown';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, placeholder } from '@codemirror/view';
import { useCallback, useEffect, useRef, useState } from 'react';

import { api, type Comment, type Me, type Role } from '../api/client.js';
import { applyRemotePatches, collab, setEditable } from '../editor/collab.js';
import {
  DocumentPersistence,
  indexedDbStore,
  localStorageJournal,
  replicaKey,
} from '../offline/store.js';
import { acquireReplicaLease, type ReplicaLease } from '../offline/replica-lease.js';
import { colorFor, resolvePeers, selectionToRefs } from '../presence/anchors.js';
import { peerCursors, showPeerCursors } from '../presence/cursors.js';
import type { SequenceDoc } from '@tandem/crdt';

import { restoreReplica } from '../offline/restore.js';
import { navigate } from '../routing.js';
import { SyncClient, type ConnectionStatus } from '../sync/client.js';
import { ShareDialog } from '../ui/ShareDialog.js';
import { ThemeToggle } from '../theme/theme.js';
import { VersionPanel } from '../ui/VersionPanel.js';
import { ShortcutsDialog } from '../ui/ShortcutsDialog.js';
import { CommentPanel, type PendingSelection } from '../ui/CommentPanel.js';
import { anchorForSelection, resolveAnchor } from '../comments/anchors.js';
import { commentHighlights, highlightComment, showCommentRanges } from '../comments/highlights.js';
import { replacementFor } from '../versions/diff.js';

function websocketUrl(): string {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: 'Connecting…',
  synced: 'Connected',
  offline: 'Offline',
};

/** Presence expires after thirty seconds on the server; this keeps it alive. */
const HEARTBEAT_MS = 10_000;

export function EditorPage({ docId, me }: { docId: string; me: Me }): React.ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [pending, setPending] = useState(0);
  const [role, setRole] = useState<Role | null>(null);
  const [title, setTitle] = useState('');
  const [peerCount, setPeerCount] = useState(0);
  const [sharing, setSharing] = useState(false);
  const [showingHistory, setShowingHistory] = useState(false);
  const [showingComments, setShowingComments] = useState(false);
  const [showingShortcuts, setShowingShortcuts] = useState(false);
  const [pendingComment, setPendingComment] = useState<PendingSelection | null>(null);
  /**
   * Where each comment currently sits, or null when its anchor no longer resolves.
   *
   * Recomputed from the replica rather than stored: the comment holds CRDT identities,
   * and what they mean changes with every edit anyone makes.
   */
  const [placements, setPlacements] = useState<Map<string, { from: number; to: number } | null>>(
    new Map(),
  );
  const docRef = useRef<SequenceDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Bumped to tear the editor down and build it again as a fresh replica.
   *
   * Used when the server refuses this replica as too far behind: the only way back is a
   * new replica id and a clean sync, and `pendingReconciliation` carries the text this
   * one was showing across the rebuild so the work can be put back.
   */
  const [reloadKey, setReloadKey] = useState(0);
  const pendingReconciliation = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .listDocuments()
      .then((documents) => {
        if (cancelled) return;
        const found = documents.find((document) => document.id === docId);
        if (found !== undefined) setTitle(found.title);
      })
      .catch(() => {
        /* the title is cosmetic; the editor still works without it */
      });
    return () => {
      cancelled = true;
    };
  }, [docId]);

  // A single global "?" opens the shortcuts dialog. Ignored when the user is typing
  // into an input, so a real question mark still reaches the field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== '?') return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return;
      }
      event.preventDefault();
      setShowingShortcuts(true);
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    const container = host.current;
    if (container === null) return;

    const store = indexedDbStore();
    const journal = localStorageJournal();
    let disposed = false;
    let view: EditorView | null = null;
    let client: SyncClient | null = null;
    let persistence: DocumentPersistence | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let lease: ReplicaLease | null = null;
    const listeners: (() => void)[] = [];

    /**
     * The stored replica is loaded before the socket opens.
     *
     * That order matters. The version vector in the handshake has to describe what this
     * replica already holds, including the edits it made while offline. Connecting
     * first would have the server send the whole document and only then discover that
     * the client had its own work to contribute.
     *
     * A lease is acquired first, so this tab uses the persistent replica id if it is
     * the only one for this user + document, and an ephemeral one otherwise. Either
     * way the id is the key both to IndexedDB and to the CRDT itself.
     */
    void acquireReplicaLease(me.id, docId)
      .then(async (acquired) => {
        if (disposed) {
          void acquired.release();
          return { stored: null, clientId: acquired.clientId };
        }
        lease = acquired;
        const stored = await store.load(replicaKey(docId, acquired.clientId));
        return { stored, clientId: acquired.clientId };
      })
      .then(({ stored, clientId }) => {
        if (disposed) return;
        const key = replicaKey(docId, clientId);

        const journalled = journal.read(key);
        const doc = restoreReplica(clientId, [stored, journalled]);

        persistence = new DocumentPersistence({
          store,
          journal,
          key,
          encode: () => doc.encodeState(),
        });
        // The journal held something the snapshot did not, so the snapshot is behind.
        // Writing once now settles that and clears the journal again; leaving it would
        // mean carrying the same few keystrokes forward for the life of the replica.
        if (journalled !== null) persistence.schedule();

        client = new SyncClient({
          url: websocketUrl(),
          docId,
          doc,
          getTicket: async () => (await api.wsTicket(docId)).ticket,
          onPatches: (patches) => {
            if (view !== null) applyRemotePatches(view, patches);
            persistence?.schedule();
          },
          onStatus: (next) => {
            setStatus(next);
            // Once synced, put back whatever the refused replica was showing. The diff
            // is applied as an ordinary edit, which is the same path a restore takes.
            if (next !== 'synced') return;
            const recovering = pendingReconciliation.current;
            if (recovering === null) return;
            pendingReconciliation.current = null;
            queueMicrotask(() => {
              const current = viewRef.current;
              if (current === null) return;
              const change = replacementFor(current.state.doc.toString(), recovering);
              if (change === null) return;
              current.dispatch({
                changes: { from: change.at, to: change.at + change.remove, insert: change.insert },
              });
              setError(null);
            });
          },
          onPending: setPending,
          onRole: (granted) => {
            setRole(granted);
            if (view !== null) setEditable(view, granted !== 'viewer');
          },
          onPeers: (peers) => {
            const resolved = resolvePeers(doc, peers);
            setPeerCount(resolved.length);
            if (view !== null) showPeerCursors(view, resolved);
          },
          onStale: (localText) => {
            // This replica has been away long enough that the characters its edits are
            // anchored to have been collected, so its operations can no longer be
            // placed. The work is not lost. The page starts a fresh replica, syncs, and
            // re-applies the difference between the server's text and the text this one
            // was showing — which is the restore path, pointed the other way.
            //
            // The consequence to be honest about: the merge is at the level of text, so
            // offline work lands as a block rather than interleaved with whatever
            // happened meanwhile. For edits made days ago, that is the right answer.
            //
            // Both storage entries are cleared, because we do not know from here which
            // one was in use — the persistent (primary) id or the per-tab ephemeral
            // one. Whichever was there is stale in the same way and needs replacing.
            try {
              sessionStorage.removeItem(`tandem.clientId.${docId}`);
              localStorage.removeItem(`tandem.replica.persistent.${me.id}.${docId}`);
            } catch {
              /* private browsing; a fresh id is generated anyway */
            }
            void store.remove(key);
            void lease?.release();
            lease = null;
            setError('This copy was too far behind; your changes are being re-applied.');
            pendingReconciliation.current = localText;
            setReloadKey((current) => current + 1);
          },
          onError: (code, message) => {
            setError(`${code}: ${message}`);
          },
        });

        view = new EditorView({
          parent: container,
          state: EditorState.create({
            doc: doc.toString(),
            extensions: [
              lineNumbers(),
              placeholder('Start typing — everything you type is a CRDT operation.'),
              // CodeMirror's editable element is a bare contenteditable div, which a
              // screen reader announces as an unnamed text field. This is the only way
              // to name it, because the element is created by the view rather than by us.
              EditorView.contentAttributes.of({ 'aria-label': 'Document text' }),
              history(),
              keymap.of([...defaultKeymap, ...historyKeymap]),
              markdown(),
              EditorView.lineWrapping,
              peerCursors(),
              commentHighlights(),
              collab({
                doc,
                onLocalUpdate: (update) => {
                  client?.send(update);
                  persistence?.schedule();
                },
                onSelection: (selection) => {
                  client?.sendAwareness({
                    user: { name: me.displayName, color: colorFor(me.id) },
                    cursor: selectionToRefs(doc, selection),
                  });
                },
              }),
            ],
          }),
        });
        viewRef.current = view;
        docRef.current = doc;

        client.connect();
        heartbeat = setInterval(() => {
          client?.heartbeat();
        }, HEARTBEAT_MS);

        // A closing tab has milliseconds, not the hundred the debounce would wait — and
        // not enough of them to finish an IndexedDB write either, hence the sync path.
        const flush = (): void => {
          persistence?.flushSync();
        };
        const onVisibilityChange = (): void => {
          if (document.visibilityState === 'hidden') flush();
        };
        addEventListener('pagehide', flush);
        addEventListener('visibilitychange', onVisibilityChange);
        listeners.push(
          () => {
            removeEventListener('pagehide', flush);
          },
          () => {
            removeEventListener('visibilitychange', onVisibilityChange);
          },
        );
      })
      .catch(() => {
        setError('could not open this document');
      });

    return () => {
      disposed = true;
      for (const remove of listeners) remove();
      if (heartbeat !== null) clearInterval(heartbeat);
      const closing = persistence;
      void closing?.flush().finally(() => {
        closing.dispose();
        store.close();
      });
      client?.close();
      view?.destroy();
      viewRef.current = null;
      // Freeing the replica lock lets another tab of this user take over as the primary.
      // Fire-and-forget: React cleanup functions are synchronous, and nothing after
      // this point depends on the lock actually being released.
      void lease?.release();
    };
    // `reloadKey` is a dependency so that bumping it rebuilds the replica from scratch.
  }, [docId, me.displayName, me.id, reloadKey]);

  /**
   * Re-resolves every comment against the replica as it reads now.
   *
   * Called after a fetch and after any edit. The anchors are CRDT identities, so this is
   * the only place that knows where a comment currently belongs — and the only place
   * that can tell that it no longer belongs anywhere.
   */
  const placeAll = useCallback((comments: readonly Comment[]) => {
    const doc = docRef.current;
    const view = viewRef.current;
    if (doc === null) return;

    const next = new Map<string, { from: number; to: number } | null>();
    for (const comment of comments) next.set(comment.id, resolveAnchor(doc, comment.anchor));
    setPlacements(next);

    if (view === null) return;
    showCommentRanges(
      view,
      comments.flatMap((comment) => {
        const range = next.get(comment.id);
        return range === null || range === undefined
          ? []
          : [{ id: comment.id, from: range.from, to: range.to, resolved: comment.resolved }];
      }),
    );
  }, []);

  /**
   * Opens the comments, and starts a draft when there is something selected.
   *
   * Reading the comments must not require selecting anything first — that was the shape
   * this had at first, and it meant you could not see what anyone had said without
   * highlighting a word at random.
   */
  function openComments(): void {
    setShowingComments(true);

    const view = viewRef.current;
    const doc = docRef.current;
    if (view === null || doc === null) return;

    const { from, to } = view.state.selection.main;
    const anchor = anchorForSelection(doc, from, to);
    if (anchor === null) return;

    setPendingComment({ anchor, quoted: view.state.doc.sliceString(from, to) });
  }

  async function rename(next: string): Promise<void> {
    setTitle(next);
    try {
      await api.renameDocument(docId, next);
    } catch {
      setError('could not rename the document');
    }
  }

  /**
   * Restores a version by editing the document into that shape.
   *
   * Dispatched through the editor rather than applied to the CRDT directly, so it takes
   * exactly the path a typed edit takes — including the undo history, which means an
   * accidental restore can be undone like anything else.
   */
  function restore(text: string): void {
    const view = viewRef.current;
    if (view === null) return;
    const change = replacementFor(view.state.doc.toString(), text);
    if (change === null) return;
    view.dispatch({
      changes: { from: change.at, to: change.at + change.remove, insert: change.insert },
    });
  }

  const canEdit = role !== null && role !== 'viewer';

  return (
    <div className="editor-page">
      <header className="editor-topbar">
        <div className="editor-topbar-left">
          <button
            type="button"
            className="icon-btn ghost back-btn"
            aria-label="Back to documents"
            title="Back to documents"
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
          <div className="editor-title-wrap">
            <input
              className="editor-title"
              value={title}
              placeholder="Untitled document"
              aria-label="Document title"
              data-testid="title"
              readOnly={!canEdit}
              onChange={(event) => setTitle(event.target.value)}
              onBlur={(event) => {
                if (canEdit) void rename(event.target.value);
              }}
            />
            {/*
              Announced when it changes, politely. Losing the connection is the one
              thing here a person needs to be told about without looking, and
              "Offline" appearing silently in a corner tells only the people who can
              see the corner.
            */}
            <div className="editor-meta" aria-live="polite">
              {role !== null && (
                <span className={`chip role role-${role}`} data-testid="role">
                  {role}
                </span>
              )}
              <span className={`chip status status-${status}`} data-testid="status">
                <span className="chip-dot" aria-hidden />
                {STATUS_LABEL[status]}
              </span>
              <span className="chip save" data-testid="pending">
                {pending > 0 ? `${String(pending)} unsaved` : 'Saved'}
              </span>
              {peerCount > 0 && (
                <span className="chip peers" data-testid="peers">
                  <svg viewBox="0 0 20 20" width="12" height="12" aria-hidden>
                    <circle cx="10" cy="7" r="3" fill="currentColor" />
                    <path
                      d="M3.5 17c1.4-3.2 3.9-4.5 6.5-4.5s5.1 1.3 6.5 4.5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                    />
                  </svg>
                  {peerCount} other{peerCount === 1 ? '' : 's'}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="editor-topbar-right">
          <button
            type="button"
            className="icon-btn"
            onClick={openComments}
            data-testid="open-comments"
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
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              setShowingHistory(true);
            }}
            data-testid="open-history"
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <circle cx="10" cy="10" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M10 6v4l2.5 1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
            History
          </button>
          {role === 'owner' && (
            <button
              type="button"
              className="icon-btn accent"
              onClick={() => {
                setSharing(true);
              }}
              data-testid="open-share"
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
          <button
            type="button"
            className="icon-btn ghost shortcut-btn"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={() => {
              setShowingShortcuts(true);
            }}
            data-testid="open-shortcuts"
          >
            <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
              <circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M8 8a2 2 0 1 1 3 1.7c-.5.3-1 .7-1 1.3v0.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <circle cx="10" cy="14" r="0.7" fill="currentColor" />
            </svg>
          </button>
          <span className="topbar-divider" aria-hidden />
          <ThemeToggle />
        </div>
      </header>

      {error !== null && (
        <p className="error banner" role="alert" data-testid="editor-error">
          {error}
        </p>
      )}

      <div className="editor" data-testid="editor" ref={host} />

      {sharing && (
        <ShareDialog
          documentId={docId}
          onClose={() => {
            setSharing(false);
          }}
        />
      )}

      {showingComments && (
        <CommentPanel
          documentId={docId}
          currentUserId={me.id}
          isOwner={role === 'owner'}
          pending={pendingComment}
          placements={placements}
          onClearPending={() => {
            setPendingComment(null);
          }}
          onHover={(id) => {
            const view = viewRef.current;
            if (view !== null) highlightComment(view, id);
          }}
          onJump={(range) => {
            const view = viewRef.current;
            if (view === null) return;
            view.dispatch({
              selection: { anchor: range.from, head: range.to },
              scrollIntoView: true,
            });
            view.focus();
          }}
          onChanged={placeAll}
          onClose={() => {
            setShowingComments(false);
            setPendingComment(null);
          }}
        />
      )}

      {showingHistory && (
        <VersionPanel
          documentId={docId}
          canEdit={canEdit}
          onRestore={restore}
          onClose={() => {
            setShowingHistory(false);
          }}
        />
      )}

      {showingShortcuts && (
        <ShortcutsDialog
          onClose={() => {
            setShowingShortcuts(false);
          }}
        />
      )}
    </div>
  );
}
