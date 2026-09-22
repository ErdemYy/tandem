import { markdown } from '@codemirror/lang-markdown';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';

import { api, type Me, type Role } from '../api/client.js';
import { applyRemotePatches, collab, setEditable } from '../editor/collab.js';
import {
  DocumentPersistence,
  indexedDbStore,
  localStorageJournal,
  replicaKey,
} from '../offline/store.js';
import { colorFor, resolvePeers, selectionToRefs } from '../presence/anchors.js';
import { peerCursors, showPeerCursors } from '../presence/cursors.js';
import { restoreReplica } from '../offline/restore.js';
import { navigate } from '../routing.js';
import { SyncClient, type ConnectionStatus } from '../sync/client.js';
import { ShareDialog } from '../ui/ShareDialog.js';
import { VersionPanel } from '../ui/VersionPanel.js';
import { replacementFor } from '../versions/diff.js';

/**
 * Each browser tab is its own replica.
 *
 * The id lives in `sessionStorage` rather than `localStorage` on purpose: it must
 * survive a reload, and it must *not* be shared with another tab. Two tabs using one
 * replica id would hand out the same `seq` numbers to different characters, which
 * corrupts the document rather than merely confusing it. The server enforces the same
 * rule from its side by binding a replica id to the user who first used it.
 */
function replicaId(docId: string): string {
  const key = `tandem.clientId.${docId}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing !== null) return existing;
    const created = nanoid(10);
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    // Private browsing can refuse storage entirely. A fresh id per load is worse than a
    // stable one, but it is correct — it is simply a new replica each time.
    return nanoid(10);
  }
}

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

  useEffect(() => {
    const container = host.current;
    if (container === null) return;

    const clientId = replicaId(docId);
    const store = indexedDbStore();
    const journal = localStorageJournal();
    const key = replicaKey(docId, clientId);
    let disposed = false;
    let view: EditorView | null = null;
    let client: SyncClient | null = null;
    let persistence: DocumentPersistence | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const listeners: (() => void)[] = [];

    /**
     * The stored replica is loaded before the socket opens.
     *
     * That order matters. The version vector in the handshake has to describe what this
     * replica already holds, including the edits it made while offline. Connecting
     * first would have the server send the whole document and only then discover that
     * the client had its own work to contribute.
     */
    void store
      .load(key)
      .then((stored) => {
        if (disposed) return;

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
            try {
              sessionStorage.removeItem(`tandem.clientId.${docId}`);
            } catch {
              /* private browsing; a fresh id is generated anyway */
            }
            void store.remove(key);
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
              // CodeMirror's editable element is a bare contenteditable div, which a
              // screen reader announces as an unnamed text field. This is the only way
              // to name it, because the element is created by the view rather than by us.
              EditorView.contentAttributes.of({ 'aria-label': 'Document text' }),
              history(),
              keymap.of([...defaultKeymap, ...historyKeymap]),
              markdown(),
              EditorView.lineWrapping,
              peerCursors(),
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
    };
    // `reloadKey` is a dependency so that bumping it rebuilds the replica from scratch.
  }, [docId, me.displayName, me.id, reloadKey]);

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
      <header>
        <button
          type="button"
          className="link"
          onClick={() => {
            navigate({ name: 'list' });
          }}
        >
          ← Documents
        </button>

        <input
          className="title-input"
          value={title}
          placeholder="Untitled"
          // A placeholder is not a label: it disappears the moment there is a title, and
          // a screen reader then announces an unnamed text field in the toolbar.
          aria-label="Document title"
          data-testid="title"
          readOnly={!canEdit}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={(event) => {
            if (canEdit) void rename(event.target.value);
          }}
        />

        {/*
          Announced when it changes, politely. Losing the connection is the one thing
          here a person needs to be told about without looking, and "Offline" appearing
          silently in a corner tells only the people who can see the corner.
        */}
        <div className="meta" aria-live="polite">
          {peerCount > 0 && (
            <span data-testid="peers">
              {peerCount} other{peerCount === 1 ? '' : 's'}
            </span>
          )}
          {role !== null && <span data-testid="role">{role}</span>}
          <span className={`status status-${status}`} data-testid="status">
            {STATUS_LABEL[status]}
          </span>
          <span data-testid="pending">{pending > 0 ? `${String(pending)} unsaved` : 'Saved'}</span>
          <button
            type="button"
            onClick={() => {
              setShowingHistory(true);
            }}
            data-testid="open-history"
          >
            History
          </button>
          {role === 'owner' && (
            <button
              type="button"
              onClick={() => {
                setSharing(true);
              }}
              data-testid="open-share"
            >
              Share
            </button>
          )}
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
    </div>
  );
}
