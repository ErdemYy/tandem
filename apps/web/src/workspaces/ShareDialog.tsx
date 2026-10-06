import { useCallback, useEffect, useState } from 'react';

import { ApiError, api, type Member, type Role } from '../api/client.js';

/**
 * The sharing dialog for a workspace.
 *
 * Two ways to grant access:
 *   - By email: server looks up the account and grants the role directly. 404 when
 *     the email has no account yet; the caller can then create a share link and
 *     hand that out instead.
 *   - By share link: server issues a token; the client renders a URL the owner
 *     can copy. Anyone signed in who follows it accepts the role once and lands
 *     inside the workspace.
 *
 * Only owners see this dialog. The server enforces the same rule on every write
 * (403 to editors and viewers), so this gate is only about hiding controls the
 * user cannot use — a viewer refreshing after a role change never gets stuck
 * looking at buttons that will fail.
 */

export interface ShareDialogProps {
  readonly workspaceId: string;
  readonly onClose: () => void;
}

const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer',
};

export function ShareDialog({ workspaceId, onClose }: ShareDialogProps): React.ReactElement {
  const [members, setMembers] = useState<readonly Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');

  const [linkRole, setLinkRole] = useState<'editor' | 'viewer'>('editor');
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setMembers(await api.listWorkspaceMembers(workspaceId));
      setError(null);
    } catch (err) {
      setError(errorMessage(err, 'could not load members'));
    }
  }, [workspaceId]);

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

  async function invite(): Promise<void> {
    const email = inviteEmail.trim();
    if (email === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addWorkspaceMember(workspaceId, email, inviteRole);
      setInviteEmail('');
      await refresh();
    } catch (err) {
      // A 404 here means the email is not yet a Tandem account. Nudge the owner
      // toward the share link, which does not require the invitee to exist first.
      if (err instanceof ApiError && err.status === 404) {
        setError('No account with that email — try a share link instead.');
      } else {
        setError(errorMessage(err, 'could not add member'));
      }
    } finally {
      setBusy(false);
    }
  }

  async function changeRole(userId: string, role: Role): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceMemberRole(workspaceId, userId, role);
      await refresh();
    } catch (err) {
      setError(errorMessage(err, 'could not update role'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(userId: string): Promise<void> {
    if (!confirm('Remove this member?')) return;
    setBusy(true);
    setError(null);
    try {
      await api.removeWorkspaceMember(workspaceId, userId);
      await refresh();
    } catch (err) {
      setError(errorMessage(err, 'could not remove member'));
    } finally {
      setBusy(false);
    }
  }

  async function createLink(): Promise<void> {
    setBusy(true);
    setError(null);
    setLinkCopied(false);
    try {
      const { token } = await api.createShareLink(workspaceId, linkRole);
      setLinkUrl(shareLinkUrl(token));
    } catch (err) {
      setError(errorMessage(err, 'could not create a link'));
    } finally {
      setBusy(false);
    }
  }

  async function copyLink(): Promise<void> {
    if (linkUrl === null) return;
    try {
      await navigator.clipboard.writeText(linkUrl);
      setLinkCopied(true);
    } catch {
      // The clipboard API needs a secure origin — the fallback is to leave the
      // URL visible so the owner can select and copy it themselves.
    }
  }

  return (
    <div
      className="ws-dialog-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      data-testid="share-backdrop"
    >
      <div
        className="ws-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Share workspace"
        data-testid="share-dialog"
      >
        <header className="ws-dialog-head">
          <div className="ws-dialog-title">
            <span className="ws-dialog-title-mark" aria-hidden>
              <svg viewBox="0 0 20 20" width="14" height="14">
                <circle
                  cx="6"
                  cy="10"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <circle
                  cx="14"
                  cy="5.5"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <circle
                  cx="14"
                  cy="14.5"
                  r="2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <line x1="8" y1="8.8" x2="12" y2="6.5" stroke="currentColor" strokeWidth="1.6" />
                <line x1="8" y1="11.2" x2="12" y2="13.5" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </span>
            <div>
              <h2>Share workspace</h2>
              <p className="ws-dialog-subtitle">
                Invite people to collaborate, or hand out a link.
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn ghost"
            aria-label="Close"
            data-testid="share-close"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {error !== null && (
          <p className="ws-dialog-error" role="alert" data-testid="share-error">
            {error}
          </p>
        )}

        <section className="ws-dialog-section">
          <h3>Invite by email</h3>
          <div className="ws-share-row">
            <input
              type="email"
              value={inviteEmail}
              placeholder="name@example.com"
              aria-label="Email address"
              data-testid="share-email"
              onChange={(event) => {
                setInviteEmail(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void invite();
              }}
            />
            <select
              value={inviteRole}
              aria-label="Role for invite"
              data-testid="share-role"
              onChange={(event) => {
                setInviteRole(event.target.value as 'editor' | 'viewer');
              }}
            >
              <option value="editor">Editor</option>
              <option value="viewer">Viewer</option>
            </select>
            <button
              type="button"
              className="icon-btn accent"
              disabled={busy || inviteEmail.trim() === ''}
              data-testid="share-invite"
              onClick={() => {
                void invite();
              }}
            >
              Invite
            </button>
          </div>
        </section>

        <section className="ws-dialog-section">
          <h3>Members</h3>
          {members === null ? (
            <p className="muted">Loading…</p>
          ) : members.length === 0 ? (
            <p className="muted">Nobody yet — invite someone above.</p>
          ) : (
            <ul className="ws-member-list" data-testid="share-members">
              {members.map((member) => (
                <li
                  key={member.userId}
                  className="ws-member-row"
                  data-testid={`share-member-${member.userId}`}
                >
                  <MemberAvatar name={member.displayName} email={member.email} />
                  <div className="ws-member-identity">
                    <span className="ws-member-name">{member.displayName}</span>
                    <span className="ws-member-email">{member.email}</span>
                  </div>
                  {member.role === 'owner' ? (
                    <span className={`role-badge role-${member.role}`}>
                      {ROLE_LABELS[member.role]}
                    </span>
                  ) : (
                    <>
                      <select
                        className={`ws-member-role role-${member.role}`}
                        value={member.role}
                        aria-label={`Role for ${member.email}`}
                        disabled={busy}
                        data-testid={`share-member-role-${member.userId}`}
                        onChange={(event) => {
                          void changeRole(member.userId, event.target.value as Role);
                        }}
                      >
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                      <button
                        type="button"
                        className="icon-btn ghost ws-member-remove"
                        aria-label={`Remove ${member.email}`}
                        title="Remove"
                        disabled={busy}
                        data-testid={`share-member-remove-${member.userId}`}
                        onClick={() => {
                          void remove(member.userId);
                        }}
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
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="ws-dialog-section">
          <h3>Share link</h3>
          <div className="ws-share-row">
            <select
              value={linkRole}
              aria-label="Role for share link"
              data-testid="share-link-role"
              onChange={(event) => {
                setLinkRole(event.target.value as 'editor' | 'viewer');
                setLinkUrl(null);
                setLinkCopied(false);
              }}
            >
              <option value="editor">Editor</option>
              <option value="viewer">Viewer</option>
            </select>
            <button
              type="button"
              className="icon-btn"
              disabled={busy}
              data-testid="share-link-create"
              onClick={() => {
                void createLink();
              }}
            >
              Create link
            </button>
          </div>
          {linkUrl !== null && (
            <div className="ws-share-link-out">
              <input
                type="text"
                readOnly
                value={linkUrl}
                aria-label="Share link URL"
                data-testid="share-link-url"
                onFocus={(event) => {
                  event.currentTarget.select();
                }}
              />
              <button
                type="button"
                className={`icon-btn${linkCopied ? ' ws-share-copy-done' : ''}`}
                data-testid="share-link-copy"
                onClick={() => {
                  void copyLink();
                }}
              >
                {linkCopied ? (
                  <>
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                      <path
                        d="M3 8l3 3 7-7"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    Copied
                  </>
                ) : (
                  'Copy'
                )}
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * Small round avatar based on the member's initials. Same treatment as the
 * dashboard user chip. Deterministic hue derived from the email so two
 * members with the same initials still look different — cheap, no image
 * upload needed.
 */
function MemberAvatar({ name, email }: { name: string; email: string }): React.ReactElement {
  const initials =
    name
      .split(/\s+/)
      .filter((s) => s.length > 0)
      .map((part) => part.charAt(0).toUpperCase())
      .slice(0, 2)
      .join('') || email.charAt(0).toUpperCase();
  const hue = hashHue(email);
  return (
    <span
      className="ws-member-avatar"
      aria-hidden
      style={{
        background: `linear-gradient(135deg, hsl(${String(hue)} 65% 55%), hsl(${String((hue + 30) % 360)} 70% 60%))`,
      }}
    >
      {initials}
    </span>
  );
}

/** Fast integer hash → 0–359. Deterministic per input; not a security hash. */
function hashHue(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return h % 360;
}

/**
 * Turn a share-link token into the URL the owner should hand out.
 *
 * `/join/:token` is the client-side redemption route (see `routing.ts`); the
 * server route is `/share/:token/accept` and only fires after `App.tsx`
 * dispatches the accept call. Exported for a test that doesn't need a DOM.
 */
export function shareLinkUrl(token: string): string {
  if (typeof location === 'undefined') return `/join/${encodeURIComponent(token)}`;
  return `${location.origin}/join/${encodeURIComponent(token)}`;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return `${String(err.status)}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return fallback;
}
