import { useCallback, useEffect, useState } from 'react';

import { ApiError, api, type CommentAnchor, type WorkspaceComment } from '../api/client.js';

/**
 * Comments on a range of the active file.
 *
 * Fetched over HTTP and refreshed while the panel is open, rather than pushed down
 * the editing socket. A comment arriving a couple of seconds late is a different
 * thing from a keystroke arriving late, and keeping it off the wire protocol keeps
 * the surface that has to be versioned and tested as small as it already is.
 *
 * A comment whose anchor no longer resolves is shown as **outdated** with the text
 * it was written about. That is not a failure: the words are genuinely gone, and
 * once they have also been collected (ADR-0011) they are not coming back.
 */

const REFRESH_MS = 4000;

export interface PendingSelection {
  readonly anchor: CommentAnchor;
  readonly quoted: string;
}

export interface CommentPanelProps {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly currentUserId: string;
  readonly isOwner: boolean;
  /** A selection the reader has asked to comment on, or null. */
  readonly pending: PendingSelection | null;
  /** Which comments currently resolve to a range, by id. */
  readonly placements: ReadonlyMap<string, { from: number; to: number } | null>;
  readonly onClearPending: () => void;
  readonly onHover: (commentId: string | null) => void;
  readonly onJump: (range: { from: number; to: number }) => void;
  readonly onChanged: (comments: readonly WorkspaceComment[]) => void;
  readonly onClose: () => void;
}

export function CommentPanel({
  workspaceId,
  fileId,
  currentUserId,
  isOwner,
  pending,
  placements,
  onClearPending,
  onHover,
  onJump,
  onChanged,
  onClose,
}: CommentPanelProps): React.ReactElement {
  const [comments, setComments] = useState<WorkspaceComment[] | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await api.listWorkspaceComments(workspaceId, fileId);
      setComments(next);
      onChanged(next);
    } catch {
      setError('could not load the comments');
    }
  }, [workspaceId, fileId, onChanged]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);

  async function submit(): Promise<void> {
    if (pending === null || draft.trim() === '' || busy) return;
    setBusy(true);
    try {
      await api.createWorkspaceComment(workspaceId, fileId, {
        body: draft.trim(),
        anchor: pending.anchor,
        // Bounded here as well as on the server, so a comment on a huge selection
        // does not quietly become a copy of the file.
        quoted: pending.quoted.slice(0, 2000),
      });
      setDraft('');
      onClearPending();
      await refresh();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'could not save the comment');
    } finally {
      setBusy(false);
    }
  }

  async function setResolved(comment: WorkspaceComment, resolved: boolean): Promise<void> {
    try {
      await api.setWorkspaceCommentResolved(workspaceId, fileId, comment.id, resolved);
      await refresh();
    } catch {
      setError('could not update the comment');
    }
  }

  async function remove(comment: WorkspaceComment): Promise<void> {
    try {
      await api.deleteWorkspaceComment(workspaceId, fileId, comment.id);
      await refresh();
    } catch {
      setError('could not delete the comment');
    }
  }

  const visible = (comments ?? []).filter((comment) => showResolved || !comment.resolved);
  const resolvedCount = (comments ?? []).filter((comment) => comment.resolved).length;

  return (
    <aside className="ws-side-panel" data-testid="comment-panel" aria-label="Comments">
      <header className="ws-side-panel-head">
        <div className="ws-side-panel-title">
          <span className="ws-side-panel-title-mark" aria-hidden>
            <svg viewBox="0 0 16 16" width="12" height="12">
              <path
                d="M2 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7l-3 3v-3H4a2 2 0 0 1-2-2V4z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <h2>Comments</h2>
          {comments !== null && visible.length > 0 && (
            <span className="ws-side-panel-count">{visible.length}</span>
          )}
        </div>
        <button
          type="button"
          className="icon-btn ghost"
          onClick={onClose}
          data-testid="close-comments"
          aria-label="Close comments"
        >
          ×
        </button>
      </header>

      {error !== null && (
        <p className="ws-side-panel-error" role="alert">
          {error}
        </p>
      )}

      {pending !== null && (
        <form
          className="ws-comment-draft"
          data-testid="comment-draft"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <blockquote className="ws-quoted">{pending.quoted}</blockquote>
          <textarea
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
            }}
            placeholder="Add a comment"
            aria-label="Comment text"
            data-testid="comment-body"
            rows={3}
            autoFocus
          />
          <div className="ws-comment-draft-actions">
            <button
              type="button"
              className="ws-comment-btn-text"
              onClick={() => {
                setDraft('');
                onClearPending();
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="ws-comment-btn-accent"
              disabled={busy || draft.trim() === ''}
              data-testid="comment-save"
            >
              Comment
            </button>
          </div>
        </form>
      )}

      {comments === null && <p className="muted ws-side-panel-note">Loading…</p>}
      {comments !== null && visible.length === 0 && (
        <div className="ws-comment-empty" data-testid="comments-empty">
          <span className="ws-comment-empty-mark" aria-hidden>
            <svg viewBox="0 0 24 24" width="22" height="22">
              <path
                d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V5z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <p>
            {pending === null
              ? 'Select text in the editor and choose Comment to start a thread.'
              : 'No comments yet.'}
          </p>
        </div>
      )}

      <ul className="ws-comment-list">
        {visible.map((comment) => {
          const range = placements.get(comment.id) ?? null;
          const outdated = range === null;
          const canDelete = comment.authorId === currentUserId || isOwner;
          return (
            <li
              key={comment.id}
              className={`ws-comment${comment.resolved ? ' ws-comment-resolved' : ''}${outdated ? ' ws-comment-outdated' : ''}`}
              data-testid={`comment-${comment.id}`}
              onMouseEnter={() => {
                onHover(comment.id);
              }}
              onMouseLeave={() => {
                onHover(null);
              }}
            >
              <div className="ws-comment-head">
                <CommentAvatar name={comment.authorName} id={comment.authorId} />
                <div className="ws-comment-head-body">
                  <strong>{comment.authorName}</strong>
                  <span className="ws-comment-time" title={new Date(comment.createdAt).toLocaleString()}>
                    {relativeTime(comment.createdAt)}
                  </span>
                </div>
                <div className="ws-comment-head-badges">
                  {outdated && (
                    <span
                      className="ws-comment-badge is-outdated"
                      data-testid="comment-outdated"
                      title="The text this comment was written about has been deleted"
                    >
                      outdated
                    </span>
                  )}
                  {comment.resolved && (
                    <span className="ws-comment-badge is-resolved">resolved</span>
                  )}
                </div>
              </div>

              <blockquote className="ws-quoted">{comment.quoted}</blockquote>
              <p className="ws-comment-body">{comment.body}</p>

              <div className="ws-comment-actions">
                {!outdated && (
                  <button
                    type="button"
                    className="ws-comment-action"
                    onClick={() => {
                      onJump(range);
                    }}
                    title="Jump to this range in the editor"
                    data-testid={`comment-jump-${comment.id}`}
                  >
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                      <path
                        d="M4 4l8 4-8 4V4z"
                        fill="currentColor"
                      />
                    </svg>
                    Show
                  </button>
                )}
                <button
                  type="button"
                  className={`ws-comment-action${comment.resolved ? '' : ' is-resolve'}`}
                  onClick={() => void setResolved(comment, !comment.resolved)}
                  title={comment.resolved ? 'Reopen this thread' : 'Mark as resolved'}
                  data-testid={`comment-resolve-${comment.id}`}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                    <path
                      d={comment.resolved ? 'M4 8h8' : 'M3 8l3 3 7-7'}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  {comment.resolved ? 'Reopen' : 'Resolve'}
                </button>
                {canDelete && (
                  <button
                    type="button"
                    className="ws-comment-action is-danger"
                    onClick={() => void remove(comment)}
                    title="Delete this comment"
                    data-testid={`comment-delete-${comment.id}`}
                  >
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                      <path
                        d="M4 6h8M6 6V4h4v2M5 6l1 8h4l1-8"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {resolvedCount > 0 && (
        <button
          type="button"
          className="ws-side-panel-link"
          onClick={() => {
            setShowResolved((current) => !current);
          }}
          data-testid="toggle-resolved"
        >
          {showResolved ? 'Hide' : 'Show'} {resolvedCount} resolved
        </button>
      )}
    </aside>
  );
}

/** Round avatar with initials on a hue-driven gradient — mirrors the
 *  ShareDialog member avatar. Deterministic hue derived from authorId so
 *  the same person's dot stays the same colour across every thread. */
function CommentAvatar({ name, id }: { name: string; id: string }): React.ReactElement {
  const initials =
    name
      .split(/\s+/)
      .filter((s) => s.length > 0)
      .map((part) => part.charAt(0).toUpperCase())
      .slice(0, 2)
      .join('') || '·';
  const hue = hashHue(id);
  return (
    <span
      className="ws-comment-avatar"
      aria-hidden
      style={{
        background: `linear-gradient(135deg, hsl(${String(hue)} 65% 55%), hsl(${String((hue + 30) % 360)} 70% 60%))`,
      }}
    >
      {initials}
    </span>
  );
}

function hashHue(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return h % 360;
}

/** Same short relative time the dashboard and version panel use. */
function relativeTime(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.max(1, Math.round((now - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${String(days)}d ago`;
  return new Date(then).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
