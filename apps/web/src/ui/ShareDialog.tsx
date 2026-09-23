import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { ApiError, api, type Member } from '../api/client.js';

/**
 * Sharing: who has access, and a link for people who do not yet.
 *
 * The role a link grants is chosen when it is created, not when it is followed, so a
 * link that leaks cannot be upgraded by whoever finds it.
 */

function MemberAvatar({ name }: { name: string }): React.ReactElement {
  const initials = name
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase())
    .slice(0, 2)
    .join('');
  return (
    <span className="member-avatar" aria-hidden>
      {initials || '·'}
    </span>
  );
}

export function ShareDialog({
  documentId,
  onClose,
}: {
  documentId: string;
  onClose: () => void;
}): React.ReactElement {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setMembers(await api.listMembers(documentId));
    } catch {
      setError('could not load the member list');
    }
  }, [documentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  async function invite(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    try {
      await api.addMember(documentId, email, role);
      setEmail('');
      await refresh();
    } catch (problem) {
      setError(problem instanceof ApiError ? problem.message : 'could not share');
    }
  }

  async function createLink(): Promise<void> {
    setError(null);
    try {
      const created = await api.createShareLink(documentId, role);
      setLink(`${location.origin}/join/${created.token}`);
    } catch (problem) {
      setError(problem instanceof ApiError ? problem.message : 'could not create a link');
    }
  }

  return (
    <div
      className="overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="card" role="dialog" aria-label="Share document" data-testid="share-dialog">
        <h2>Share this document</h2>

        <form
          className="share-invite"
          onSubmit={(event) => {
            void invite(event);
          }}
        >
          <input
            type="email"
            placeholder="name@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
            data-testid="share-email"
          />
          <select
            value={role}
            onChange={(event) => setRole(event.target.value === 'viewer' ? 'viewer' : 'editor')}
            data-testid="share-role"
          >
            <option value="editor">can edit</option>
            <option value="viewer">can view</option>
          </select>
          <button type="submit" className="primary" data-testid="share-submit">
            Invite
          </button>
        </form>

        {error !== null && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <div className="share-section-label">People with access</div>
        <ul className="members" data-testid="members">
          {members.map((member) => (
            <li key={member.userId}>
              <MemberAvatar name={member.displayName} />
              <div className="member-info">
                <span className="member-name">{member.displayName}</span>
                <span className="member-email">{member.email}</span>
              </div>
              <span className={`role-badge role-${member.role}`}>{member.role}</span>
              {member.role !== 'owner' && (
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    void api.removeMember(documentId, member.userId).then(refresh);
                  }}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>

        <div className="share-link-row">
          {link === null ? (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                void createLink();
              }}
              data-testid="create-link"
            >
              <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
                <path
                  d="M8 12a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M12 8a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              Create share link
            </button>
          ) : (
            <>
              <input
                readOnly
                value={link}
                data-testid="share-link"
                onFocus={(e) => e.target.select()}
              />
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(link);
                }}
                aria-label="Copy link"
                title="Copy to clipboard"
              >
                Copy
              </button>
            </>
          )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="link" onClick={onClose} data-testid="close-share">
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
