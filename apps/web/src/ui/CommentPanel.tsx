import { useCallback, useEffect, useState } from 'react';

import { ApiError, api, type Comment, type CommentAnchor } from '../api/client.js';

/**
 * Comments on a range of the document.
 *
 * Fetched over HTTP and refreshed while the panel is open, rather than pushed down the
 * editing socket. A comment arriving a couple of seconds late is a different thing from
 * a keystroke arriving late, and keeping it off the wire protocol keeps the surface that
 * has to be versioned and tested across three instances as small as it already is.
 *
 * A comment whose anchor no longer resolves is shown as **outdated** with the text it
 * was written about. That is not a failure: the words are genuinely gone, and once they
 * have also been collected (ADR-0011) they are not coming back.
 */

const REFRESH_MS = 4000;

export interface PendingSelection {
  readonly anchor: CommentAnchor;
  readonly quoted: string;
}

export function CommentPanel({
  documentId,
  currentUserId,
  isOwner,
  pending,
  placements,
  onClearPending,
  onHover,
  onJump,
  onChanged,
  onClose,
}: {
  documentId: string;
  currentUserId: string;
  isOwner: boolean;
  /** A selection the reader has asked to comment on, or null. */
  pending: PendingSelection | null;
  /** Which comments currently resolve to a range, by id. */
  placements: ReadonlyMap<string, { from: number; to: number } | null>;
  onClearPending: () => void;
  onHover: (commentId: string | null) => void;
  onJump: (range: { from: number; to: number }) => void;
  onChanged: (comments: Comment[]) => void;
  onClose: () => void;
}): React.ReactElement {
  const [comments, setComments] = useState<Comment[] | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await api.listComments(documentId);
      setComments(next);
      onChanged(next);
    } catch {
      setError('could not load the comments');
    }
  }, [documentId, onChanged]);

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
      await api.createComment(documentId, {
        body: draft.trim(),
        anchor: pending.anchor,
        // Bounded here as well as on the server, so a comment on a huge selection does
        // not quietly become a copy of the document.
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

  async function setResolved(comment: Comment, resolved: boolean): Promise<void> {
    try {
      await api.setCommentResolved(documentId, comment.id, resolved);
      await refresh();
    } catch {
      setError('could not update the comment');
    }
  }

  async function remove(comment: Comment): Promise<void> {
    try {
      await api.deleteComment(documentId, comment.id);
      await refresh();
    } catch {
      setError('could not delete the comment');
    }
  }

  const visible = (comments ?? []).filter((comment) => showResolved || !comment.resolved);
  const resolvedCount = (comments ?? []).filter((comment) => comment.resolved).length;

  return (
    <aside className="panel" data-testid="comment-panel" aria-label="Comments">
      <header>
        <h2>Comments</h2>
        <button type="button" onClick={onClose} data-testid="close-comments">
          Close
        </button>
      </header>

      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {pending !== null && (
        <form
          className="comment-draft"
          data-testid="comment-draft"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <blockquote className="quoted">{pending.quoted}</blockquote>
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
          <div className="row">
            <button type="submit" disabled={busy || draft.trim() === ''} data-testid="comment-save">
              Comment
            </button>
            <button
              type="button"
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

      {comments === null && <p className="muted">Loading…</p>}
      {comments !== null && visible.length === 0 && (
        <p className="muted" data-testid="comments-empty">
          {pending === null
            ? 'Select some text and choose Comment to start a thread.'
            : 'No comments yet.'}
        </p>
      )}

      <ul className="comment-list">
        {visible.map((comment) => {
          const range = placements.get(comment.id) ?? null;
          const outdated = range === null;
          return (
            <li
              key={comment.id}
              className={`comment${comment.resolved ? ' resolved' : ''}${outdated ? ' outdated' : ''}`}
              data-testid="comment"
              onMouseEnter={() => {
                onHover(comment.id);
              }}
              onMouseLeave={() => {
                onHover(null);
              }}
            >
              <div className="comment-head">
                <strong>{comment.authorName}</strong>
                {outdated && (
                  <span
                    className="badge"
                    data-testid="comment-outdated"
                    title="The text this comment was written about has been deleted"
                  >
                    outdated
                  </span>
                )}
                {comment.resolved && <span className="badge">resolved</span>}
              </div>

              <blockquote className="quoted">{comment.quoted}</blockquote>
              <p className="comment-body">{comment.body}</p>

              <div className="row">
                {!outdated && (
                  <button
                    type="button"
                    onClick={() => {
                      onJump(range);
                    }}
                    data-testid="comment-jump"
                  >
                    Show
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void setResolved(comment, !comment.resolved)}
                  data-testid="comment-resolve"
                >
                  {comment.resolved ? 'Reopen' : 'Resolve'}
                </button>
                {(comment.authorId === currentUserId || isOwner) && (
                  <button
                    type="button"
                    onClick={() => void remove(comment)}
                    data-testid="comment-delete"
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
          className="link"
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
