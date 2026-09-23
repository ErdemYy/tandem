import { useCallback, useEffect, useMemo, useState } from 'react';

import { api, type DocumentSummary, type Me } from '../api/client.js';
import { navigate } from '../routing.js';
import { ThemeToggle } from '../theme/theme.js';

/**
 * The dashboard: brand and account controls in the header, a heading and a "new
 * document" call to action, a search input over the document grid, and cards for
 * each document. Uses the same tokens as the rest of the app so the theme toggle
 * flips it in place.
 */
export function DocumentListPage({
  me,
  onSignedOut,
}: {
  me: Me;
  onSignedOut: () => void;
}): React.ReactElement {
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (documents === null) return null;
    if (q === '') return documents;
    return documents.filter(
      (doc) => doc.title.toLowerCase().includes(q) || doc.ownerName.toLowerCase().includes(q),
    );
  }, [documents, query]);

  const initials = me.displayName
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase())
    .slice(0, 2)
    .join('');

  return (
    <main className="dashboard">
      <div className="dashboard-shell">
        <header className="dashboard-header">
          <div className="dashboard-brand">
            <span className="brand-mark" aria-hidden />
            <span>Tandem</span>
          </div>
          <div className="dashboard-user">
            <ThemeToggle />
            <div className="user-chip" title={me.email}>
              <span className="user-avatar" aria-hidden>
                {initials || '·'}
              </span>
              <span>{me.displayName}</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                void api.logout().then(onSignedOut);
              }}
            >
              Sign out
            </button>
          </div>
        </header>

        <section className="dashboard-hero">
          <div>
            <h1>Your documents</h1>
            <p>Everything you have created or been shared on.</p>
          </div>
          <button
            type="button"
            className="primary-cta"
            data-testid="new-document"
            onClick={() => {
              void create();
            }}
          >
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
              <line
                x1="10"
                y1="4"
                x2="10"
                y2="16"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
              <line
                x1="4"
                y1="10"
                x2="16"
                y2="10"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
            New document
          </button>
        </section>

        {error !== null && <p className="error">{error}</p>}

        {documents !== null && documents.length > 0 && (
          <div className="dashboard-search">
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
              <circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
              <line
                x1="13"
                y1="13"
                x2="17"
                y2="17"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
            <input
              type="search"
              value={query}
              placeholder="Search by title or owner…"
              aria-label="Search documents"
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
          </div>
        )}

        {documents === null && <p className="muted">Loading…</p>}

        {documents !== null && documents.length === 0 && (
          <div className="dashboard-empty" data-testid="empty">
            <strong>Nothing here yet.</strong>
            Create your first document and start editing — alone or with anyone you share it with.
          </div>
        )}

        {filtered !== null && documents !== null && documents.length > 0 && (
          <ul className="dashboard-grid">
            {filtered.map((document) => (
              <li key={document.id}>
                <a
                  className="doc-card"
                  href={`/d/${document.id}`}
                  onClick={(event) => {
                    event.preventDefault();
                    navigate({ name: 'document', id: document.id });
                  }}
                >
                  <span className="doc-title">{document.title || 'Untitled'}</span>
                  <div className="doc-meta">
                    <span className={`role-badge role-${document.role}`}>{document.role}</span>
                    <span>·</span>
                    <span>{document.ownerName}</span>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        )}

        {filtered !== null &&
          filtered.length === 0 &&
          documents !== null &&
          documents.length > 0 && <p className="muted">No documents match “{query}”.</p>}
      </div>
    </main>
  );
}
