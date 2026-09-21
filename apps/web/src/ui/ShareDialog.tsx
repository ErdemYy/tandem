import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { ApiError, api, type Member } from '../api/client.js';

/**
 * Sharing: who has access, and a link for people who do not yet.
 *
 * The role a link grants is chosen when it is created, not when it is followed, so a
 * link that leaks cannot be upgraded by whoever finds it.
 */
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
        <h2>Share</h2>

        <form
          className="row gap"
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
          <button type="submit" data-testid="share-submit">
            Share
          </button>
        </form>

        {error !== null && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <ul className="members" data-testid="members">
          {members.map((member) => (
            <li key={member.userId}>
              <span>{member.displayName}</span>
              <span className="muted">{member.role}</span>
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

        <div className="row gap">
          <button
            type="button"
            onClick={() => {
              void createLink();
            }}
            data-testid="create-link"
          >
            Create share link
          </button>
          {link !== null && (
            <input
              readOnly
              value={link}
              data-testid="share-link"
              onFocus={(e) => e.target.select()}
            />
          )}
        </div>

        <button type="button" className="link" onClick={onClose} data-testid="close-share">
          Close
        </button>
      </div>
    </div>
  );
}
