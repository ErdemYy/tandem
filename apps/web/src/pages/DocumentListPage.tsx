import { useCallback, useEffect, useMemo, useState } from 'react';

import { api, type DocumentSummary, type Me, type WorkspaceSummary } from '../api/client.js';
import { navigate } from '../routing.js';
import { ThemeToggle } from '../theme/theme.js';

/**
 * The dashboard: brand and account controls in the header, a heading and a "new
 * document" call to action, a search input, and the documents split into two
 * groups — the ones this account owns, and the ones shared with it. Uses the same
 * tokens as the rest of the app so the theme toggle flips it in place.
 */

/**
 * A short human relative time. Not internationalised on purpose: the surface here
 * is small enough that a single-locale label is not worth pulling `Intl.RelativeTimeFormat`
 * for, and the values that matter — "just now", "5 min", "yesterday" — are the same
 * length in every language a professional would want.
 */
function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(1, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${String(days)}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${String(weeks)}w ago`;
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
export function DocumentListPage({
  me,
  onSignedOut,
}: {
  me: Me;
  onSignedOut: () => void;
}): React.ReactElement {
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const refresh = useCallback(async () => {
    try {
      setDocuments(await api.listDocuments());
    } catch {
      setError('could not load your documents');
    }
    try {
      setWorkspaces(await api.listWorkspaces());
    } catch {
      // The workspaces list is a nice-to-have on this page; failing quietly here
      // is better than blocking the documents section on it.
      setWorkspaces([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function create(): Promise<void> {
    const created = await api.createDocument();
    navigate({ name: 'document', id: created.id });
  }

  async function createWorkspace(): Promise<void> {
    const created = await api.createWorkspace();
    navigate({ name: 'workspace', id: created.id, fileId: null });
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (documents === null) return null;
    const base =
      q === ''
        ? documents
        : documents.filter(
            (doc) => doc.title.toLowerCase().includes(q) || doc.ownerName.toLowerCase().includes(q),
          );
    // Newest first — most recent activity at the top, the familiar shape.
    return [...base].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }, [documents, query]);

  const owned = useMemo(() => (filtered ?? []).filter((doc) => doc.role === 'owner'), [filtered]);
  const shared = useMemo(() => (filtered ?? []).filter((doc) => doc.role !== 'owner'), [filtered]);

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
            <h1>
              Your documents
              {documents !== null && <span className="doc-count">{documents.length}</span>}
            </h1>
            <p>Everything you have created or been shared on.</p>
          </div>
          <div className="dashboard-hero-actions">
            <button
              type="button"
              className="icon-btn"
              data-testid="new-workspace"
              onClick={() => {
                void createWorkspace();
              }}
            >
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
                <path
                  d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h5A1.5 1.5 0 0 1 17 8.5v6A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-8z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
              New workspace
            </button>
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
          </div>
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
          <>
            {owned.length > 0 && <DocumentSection title="Owned by you" documents={owned} />}
            {shared.length > 0 && <DocumentSection title="Shared with you" documents={shared} />}
          </>
        )}

        {filtered !== null &&
          filtered.length === 0 &&
          documents !== null &&
          documents.length > 0 && <p className="muted">No documents match “{query}”.</p>}

        {workspaces !== null && workspaces.length > 0 && (
          <WorkspaceSection workspaces={workspaces} />
        )}
      </div>
    </main>
  );
}

function WorkspaceSection({
  workspaces,
}: {
  workspaces: readonly WorkspaceSummary[];
}): React.ReactElement {
  const sorted = [...workspaces].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  return (
    <section className="doc-section" data-testid="workspaces-section">
      <div className="doc-section-head">
        <h2>Workspaces</h2>
        <span className="doc-section-count">{workspaces.length}</span>
      </div>
      <ul className="dashboard-grid">
        {sorted.map((workspace) => (
          <li key={workspace.id}>
            <a
              className="doc-card"
              href={`/w/${workspace.id}`}
              data-testid={`workspace-card-${workspace.id}`}
              onClick={(event) => {
                event.preventDefault();
                navigate({ name: 'workspace', id: workspace.id, fileId: null });
              }}
            >
              <div className="doc-card-body">
                <div className="doc-card-icon" aria-hidden>
                  <svg viewBox="0 0 24 24" width="18" height="18">
                    <path
                      d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
                <span className="doc-title">{workspace.title || 'Untitled workspace'}</span>
              </div>
              <div className="doc-meta">
                <span className={`role-badge role-${workspace.role}`}>{workspace.role}</span>
                <span className="doc-meta-owner">{workspace.ownerName}</span>
                <span className="doc-meta-time">{relativeTime(workspace.updatedAt)}</span>
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A titled group of cards. Split out because the empty and one-item cases both need a
 * label to make sense in context — "Shared with you" being empty is not the same as
 * hiding it, but hiding it is what the design wants, so this component simply is not
 * rendered in that case.
 */
function DocumentSection({
  title,
  documents,
}: {
  title: string;
  documents: readonly DocumentSummary[];
}): React.ReactElement {
  return (
    <section className="doc-section">
      <div className="doc-section-head">
        <h2>{title}</h2>
        <span className="doc-section-count">{documents.length}</span>
      </div>
      <ul className="dashboard-grid">
        {documents.map((document) => (
          <li key={document.id}>
            <a
              className="doc-card"
              href={`/d/${document.id}`}
              onClick={(event) => {
                event.preventDefault();
                navigate({ name: 'document', id: document.id });
              }}
            >
              <div className="doc-card-body">
                <div className="doc-card-icon" aria-hidden>
                  <svg viewBox="0 0 24 24" width="18" height="18">
                    <path
                      d="M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                    />
                    <path
                      d="M14 3v4h5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                    />
                    <line
                      x1="8"
                      y1="12"
                      x2="16"
                      y2="12"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                    <line
                      x1="8"
                      y1="15"
                      x2="14"
                      y2="15"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                    <line
                      x1="8"
                      y1="18"
                      x2="12"
                      y2="18"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>
                <span className="doc-title">{document.title || 'Untitled'}</span>
              </div>
              <div className="doc-meta">
                <span className={`role-badge role-${document.role}`}>{document.role}</span>
                <span className="doc-meta-owner">{document.ownerName}</span>
                <span className="doc-meta-time">{relativeTime(document.updatedAt)}</span>
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
