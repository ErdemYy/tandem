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
        <h2>Comments</h2>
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
          />
          <div className="ws-side-panel-row">
            <button
              type="submit"
              className="icon-btn accent"
              disabled={busy || draft.trim() === ''}
              data-testid="comment-save"
            >
              Comment
            </button>
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => {
                setDraft('');
                onClearPending();
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {comments === null && <p className="muted ws-side-panel-note">Loading…</p>}
      {comments !== null && visible.length === 0 && (
        <p className="muted ws-side-panel-note" data-testid="comments-empty">
          {pending === null
            ? 'Select text in the editor and choose Comment to start a thread.'
            : 'No comments yet.'}
        </p>
      )}

      <ul className="ws-comment-list">
        {visible.map((comment) => {
          const range = placements.get(comment.id) ?? null;
          const outdated = range === null;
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
                <strong>{comment.authorName}</strong>
                {outdated && (
                  <span
                    className="ws-comment-badge"
                    title="The text this comment was written about has been deleted"
                  >
                    outdated
                  </span>
                )}
                {comment.resolved && <span className="ws-comment-badge">resolved</span>}
              </div>

              <blockquote className="ws-quoted">{comment.quoted}</blockquote>
              <p className="ws-comment-body">{comment.body}</p>

              <div className="ws-side-panel-row">
                {!outdated && (
                  <button
                    type="button"
                    className="icon-btn ghost"
                    onClick={() => {
                      onJump(range);
                    }}
                    data-testid={`comment-jump-${comment.id}`}
                  >
                    Show
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn ghost"
                  onClick={() => void setResolved(comment, !comment.resolved)}
                  data-testid={`comment-resolve-${comment.id}`}
                >
                  {comment.resolved ? 'Reopen' : 'Resolve'}
                </button>
                {(comment.authorId === currentUserId || isOwner) && (
                  <button
                    type="button"
                    className="icon-btn ghost"
                    onClick={() => void remove(comment)}
                    data-testid={`comment-delete-${comment.id}`}
                  >
                    Delete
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
