import { Doc } from '@tandem/crdt';
import { markdown } from '@codemirror/lang-markdown';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';

import { api, type Role } from '../api/client.js';
import { applyRemotePatches, collab, setEditable } from '../editor/collab.js';
import { navigate } from '../routing.js';
import { SyncClient, type ConnectionStatus } from '../sync/client.js';
import { ShareDialog } from '../ui/ShareDialog.js';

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

export function EditorPage({ docId }: { docId: string }): React.ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [pending, setPending] = useState(0);
  const [role, setRole] = useState<Role | null>(null);
  const [title, setTitle] = useState('');
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

    const doc = new Doc(replicaId(docId));
    let view: EditorView | null = null;

    const client = new SyncClient({
      url: websocketUrl(),
      docId,
      doc,
      // A ticket is single-use and short-lived, so it is fetched per connection attempt
      // rather than once for the page.
      getTicket: async () => (await api.wsTicket(docId)).ticket,
      onPatches: (patches) => {
        if (view !== null) applyRemotePatches(view, patches);
      },
      onPending: setPending,
      onStatus: setStatus,
      onRole: (granted) => {
        setRole(granted);
        if (view !== null) setEditable(view, granted !== 'viewer');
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
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          markdown(),
          EditorView.lineWrapping,
          collab({
            doc,
            onLocalUpdate: (update) => {
              client.send(update);
            },
          }),
        ],
      }),
    });

    client.connect();

    return () => {
      client.close();
      view?.destroy();
    };
  }, [docId]);

  async function rename(next: string): Promise<void> {
    setTitle(next);
    try {
      await api.renameDocument(docId, next);
    } catch {
      setError('could not rename the document');
    }
  }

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
          data-testid="title"
          readOnly={role === 'viewer'}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={(event) => {
            if (role !== 'viewer') void rename(event.target.value);
          }}
        />

        <div className="meta">
          {role !== null && <span data-testid="role">{role}</span>}
          <span className={`status status-${status}`} data-testid="status">
            {STATUS_LABEL[status]}
          </span>
          <span data-testid="pending">{pending > 0 ? `${String(pending)} unsaved` : 'Saved'}</span>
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
    </div>
  );
}
