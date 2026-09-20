import { Doc } from '@tandem/crdt';
import { markdown } from '@codemirror/lang-markdown';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { history, historyKeymap, defaultKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';

import { applyRemotePatches, collab } from '../editor/collab.js';
import { SyncClient, type ConnectionStatus } from '../sync/client.js';

/**
 * Each browser tab is its own replica.
 *
 * The id lives in `sessionStorage` rather than `localStorage` on purpose: it must
 * survive a reload, and it must *not* be shared with another tab. Two tabs using one
 * replica id would hand out the same `seq` numbers to different characters, which
 * corrupts the document rather than merely confusing it.
 */
function replicaId(): string {
  const key = 'tandem.clientId';
  try {
    const existing = sessionStorage.getItem(key);
    if (existing !== null) return existing;
    const created = nanoid(10);
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    // Private browsing can refuse storage entirely. A fresh id per load is worse than
    // a stable one, but it is correct — it is simply a new replica each time.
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

  useEffect(() => {
    const container = host.current;
    if (container === null) return;

    const doc = new Doc(replicaId());
    let view: EditorView | null = null;

    const client = new SyncClient({
      url: websocketUrl(),
      docId,
      doc,
      onPatches: (patches) => {
        if (view !== null) applyRemotePatches(view, patches);
        setPending(client.unacknowledged);
      },
      onStatus: setStatus,
      onError: (code, message) => {
        console.error(`sync error [${code}] ${message}`);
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
              setPending(client.unacknowledged);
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

  return (
    <div className="editor-page">
      <header>
        <h1>Tandem</h1>
        <div className="meta">
          <code>{docId}</code>
          <span className={`status status-${status}`} data-testid="status">
            {STATUS_LABEL[status]}
          </span>
          <span data-testid="pending">{pending > 0 ? `${String(pending)} unsaved` : 'Saved'}</span>
        </div>
      </header>
      <div className="editor" data-testid="editor" ref={host} />
    </div>
  );
}
