import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, type Me, type WorkspaceSummary } from '../api/client.js';
import { navigate } from '../routing.js';
import { ThemeToggle } from '../theme/theme.js';

/**
 * Mac users expect ⌘, everyone else expects Ctrl. This is a one-shot cue on the
 * search input, so a rough platform sniff is enough — nothing branches on it
 * outside the label.
 */
function isMacLike(): boolean {
  if (typeof navigator === 'undefined') return false;
  const source = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform;
  const platform = source ?? navigator.platform ?? '';
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

/**
 * The dashboard: brand and account controls in the header, a heading and a "new
 * workspace" call to action, a search input, and the workspaces split into two
 * groups — the ones this account owns, and the ones shared with it.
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

export function DashboardPage({
  me,
  onSignedOut,
}: {
  me: Me;
  onSignedOut: () => void;
}): React.ReactElement {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);

  const refresh = useCallback(async () => {
    try {
      setWorkspaces(await api.listWorkspaces());
    } catch {
      setError('could not load your workspaces');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Cmd/Ctrl+K jumps to the search input. Small QoL — mirrors the palette
  // shortcut inside the workspace, so muscle memory carries over.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const isSearch =
        (event.key === 'k' || event.key === 'K') && (event.metaKey || event.ctrlKey);
      if (!isSearch) return;
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, []);

  async function createWorkspace(): Promise<void> {
    const created = await api.createWorkspace();
    navigate({ name: 'workspace', id: created.id, fileId: null });
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (workspaces === null) return null;
    const base =
      q === ''
        ? workspaces
        : workspaces.filter(
            (workspace) =>
              workspace.title.toLowerCase().includes(q) ||
              workspace.ownerName.toLowerCase().includes(q),
          );
    // Newest first — most recent activity at the top, the familiar shape.
    return [...base].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }, [workspaces, query]);

  const owned = useMemo(
    () => (filtered ?? []).filter((workspace) => workspace.role === 'owner'),
    [filtered],
  );
  const shared = useMemo(
    () => (filtered ?? []).filter((workspace) => workspace.role !== 'owner'),
    [filtered],
  );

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
              Your workspaces
              {workspaces !== null && <span className="doc-count">{workspaces.length}</span>}
            </h1>
            <p>Everything you have created or been shared on.</p>
          </div>
          <button
            type="button"
            className="primary-cta"
            data-testid="new-workspace"
            onClick={() => {
              void createWorkspace();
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
            New workspace
          </button>
        </section>

        {error !== null && <p className="error">{error}</p>}

        {workspaces !== null && workspaces.length > 0 && (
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
              ref={searchRef}
              type="search"
              value={query}
              placeholder="Search by title or owner…"
              aria-label="Search workspaces"
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
            <span className="dashboard-search-kbd" aria-hidden>
              <kbd>{isMacLike() ? '⌘' : 'Ctrl'}</kbd>
              <kbd>K</kbd>
            </span>
          </div>
        )}

        {workspaces === null && <p className="muted">Loading…</p>}

        {workspaces !== null && workspaces.length === 0 && (
          <div className="dashboard-empty" data-testid="empty">
            <span className="dashboard-empty-icon" aria-hidden>
              <svg viewBox="0 0 24 24" width="22" height="22">
                <path
                  d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinejoin="round"
                />
                <path
                  d="M12 11v6M9 14h6"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <strong>Nothing here yet.</strong>
            <span>
              Create your first workspace and start editing — alone or with anyone you share it
              with.
            </span>
          </div>
        )}

        {filtered !== null && workspaces !== null && workspaces.length > 0 && (
          <>
            {owned.length > 0 && <WorkspaceSection title="Owned by you" workspaces={owned} />}
            {shared.length > 0 && <WorkspaceSection title="Shared with you" workspaces={shared} />}
          </>
        )}

        {filtered !== null &&
          filtered.length === 0 &&
          workspaces !== null &&
          workspaces.length > 0 && <p className="muted">No workspaces match “{query}”.</p>}
      </div>
    </main>
  );
}

/**
 * A titled group of cards. Split out because the empty and one-item cases both need a
 * label to make sense in context — "Shared with you" being empty is not the same as
 * hiding it, but hiding it is what the design wants, so this component simply is not
 * rendered in that case.
 */
function WorkspaceSection({
  title,
  workspaces,
}: {
  title: string;
  workspaces: readonly WorkspaceSummary[];
}): React.ReactElement {
  return (
    <section className="doc-section">
      <div className="doc-section-head">
        <h2>{title}</h2>
        <span className="doc-section-count">{workspaces.length}</span>
      </div>
      <ul className="dashboard-grid">
        {workspaces.map((workspace) => (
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
