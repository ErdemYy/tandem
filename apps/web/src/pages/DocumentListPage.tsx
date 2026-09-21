import { useCallback, useEffect, useState } from 'react';

import { api, type DocumentSummary, type Me } from '../api/client.js';
import { navigate } from '../routing.js';

export function DocumentListPage({
  me,
  onSignedOut,
}: {
  me: Me;
  onSignedOut: () => void;
}): React.ReactElement {
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setDocuments(await api.listDocuments());
    } catch {
      setError('could not load your documents');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function create(): Promise<void> {
    const created = await api.createDocument();
    navigate({ name: 'document', id: created.id });
  }

  return (
    <main className="centred wide">
      <header className="row">
        <h1>Documents</h1>
        <div className="row gap">
          <span className="muted">{me.displayName}</span>
          <button
            type="button"
            className="link"
            onClick={() => {
              void api.logout().then(onSignedOut);
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      <button
        type="button"
        className="primary"
        data-testid="new-document"
        onClick={() => {
          void create();
        }}
      >
        New document
      </button>

      {error !== null && <p className="error">{error}</p>}
      {documents === null && <p className="muted">Loading…</p>}
      {documents?.length === 0 && (
        <p className="muted" data-testid="empty">
          Nothing here yet. Create a document to get started.
        </p>
      )}

      <ul className="documents">
        {documents?.map((document) => (
          <li key={document.id}>
            <a
              href={`/d/${document.id}`}
              onClick={(event) => {
                event.preventDefault();
                navigate({ name: 'document', id: document.id });
              }}
            >
              <span className="title">{document.title}</span>
              <span className="muted">
                {document.role} · {document.ownerName}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}
