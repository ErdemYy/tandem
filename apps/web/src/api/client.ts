import type { OpRef } from '@tandem/crdt';

/**
 * The REST client.
 *
 * `credentials: 'include'` on every call, because the session lives in an httpOnly
 * cookie the page cannot read. `Origin` is sent by the browser automatically and is
 * what the server's CSRF guard checks, so there is no token to thread through here.
 */

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: 'include',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const parsed: unknown = text === '' ? null : JSON.parse(text);

  if (!response.ok) {
    const message =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String(parsed.error)
        : `request failed with ${String(response.status)}`;
    throw new ApiError(response.status, message);
  }

  return parsed as T;
}

export interface Me {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
}

export type Role = 'owner' | 'editor' | 'viewer';

export interface DocumentSummary {
  readonly id: string;
  readonly title: string;
  readonly role: Role;
  readonly ownerName: string;
  readonly updatedAt: string;
}

/** Where a comment is attached: CRDT identities, so it survives edits around it. */
export interface CommentAnchor {
  readonly start: OpRef;
  readonly end: OpRef;
}

export interface Comment {
  readonly id: string;
  readonly body: string;
  readonly anchor: CommentAnchor;
  /**
   * The text as it read when the comment was written.
   *
   * Shown when the anchor no longer resolves — the words were deleted, and once they
   * have also been collected they are gone for good. Without it the comment would be
   * about nothing.
   */
  readonly quoted: string;
  readonly createdAt: string;
  readonly resolved: boolean;
  readonly authorId: string;
  readonly authorName: string;
}

export interface VersionSummary {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly size: number;
}

export interface Version {
  readonly id: string;
  readonly text: string;
  readonly label: string | null;
  readonly createdAt: string;
}

export interface Member {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
}

// -------------------------------------------------------------------- v2 workspaces

export interface WorkspaceSummary {
  readonly id: string;
  readonly title: string;
  readonly role: Role;
  readonly ownerName: string;
  readonly updatedAt: string;
}

export interface WorkspaceFileSummary {
  readonly id: string;
  readonly path: string;
  readonly language: string | null;
  readonly opCounter: number;
}

/** A comment on a range of a file. Same anchor shape as v1, just file-scoped. */
export interface WorkspaceComment {
  readonly id: string;
  readonly fileId: string;
  readonly body: string;
  readonly anchor: CommentAnchor;
  readonly quoted: string;
  readonly createdAt: string;
  readonly resolved: boolean;
  readonly authorId: string;
  readonly authorName: string;
}

export interface WorkspaceVersionFile {
  readonly fileId: string;
  readonly path: string;
  readonly language: string | null;
  readonly text: string;
  readonly versionVector: Record<string, number>;
}

export interface WorkspaceVersionSnapshot {
  readonly files: readonly WorkspaceVersionFile[];
}

/** A version listing row: metadata plus a summed size, without the snapshot. */
export interface WorkspaceVersionSummary {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly size: number;
}

export interface WorkspaceVersion {
  readonly id: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly snapshot: WorkspaceVersionSnapshot;
}

export const api = {
  register: (email: string, password: string, displayName: string) =>
    request<Me>('POST', '/auth/register', { email, password, displayName }),
  login: (email: string, password: string) =>
    request<Me>('POST', '/auth/login', { email, password }),
  logout: () => request<{ ok: true }>('POST', '/auth/logout'),
  me: () => request<Me>('GET', '/me'),

  listDocuments: () => request<DocumentSummary[]>('GET', '/docs'),
  createDocument: (title?: string) =>
    request<{ id: string; title: string; role: Role }>(
      'POST',
      '/docs',
      title === undefined ? {} : { title },
    ),
  getDocument: (id: string) => request<{ id: string; role: Role }>('GET', `/docs/${id}`),
  renameDocument: (id: string, title: string) =>
    request<{ id: string; title: string }>('PATCH', `/docs/${id}`, { title }),
  deleteDocument: (id: string) => request<void>('DELETE', `/docs/${id}`),

  listMembers: (id: string) => request<Member[]>('GET', `/docs/${id}/members`),
  addMember: (id: string, email: string, role: 'editor' | 'viewer') =>
    request<{ userId: string; role: Role }>('POST', `/docs/${id}/members`, { email, role }),
  removeMember: (id: string, userId: string) =>
    request<void>('DELETE', `/docs/${id}/members/${userId}`),
  createShareLink: (id: string, role: 'editor' | 'viewer') =>
    request<{ token: string; role: Role }>('POST', `/docs/${id}/share-links`, { role }),
  acceptShareLink: (token: string) =>
    request<{ documentId: string; role: Role }>('POST', `/share/${token}/accept`),

  listComments: (id: string) => request<Comment[]>('GET', `/docs/${id}/comments`),
  createComment: (id: string, input: { body: string; anchor: CommentAnchor; quoted: string }) =>
    request<Comment>('POST', `/docs/${id}/comments`, input),
  setCommentResolved: (id: string, commentId: string, resolved: boolean) =>
    request<{ ok: true }>('PATCH', `/docs/${id}/comments/${commentId}`, { resolved }),
  deleteComment: (id: string, commentId: string) =>
    request<{ ok: true }>('DELETE', `/docs/${id}/comments/${commentId}`),

  listVersions: (id: string) => request<VersionSummary[]>('GET', `/docs/${id}/versions`),
  getVersion: (id: string, versionId: string) =>
    request<Version>('GET', `/docs/${id}/versions/${versionId}`),
  /** A label makes it a deliberate save; without one the server may decline as too soon. */
  createVersion: (id: string, label: string | null) =>
    request<{ created: boolean; id?: string }>('POST', `/docs/${id}/versions`, { label }),

  /**
   * A WebSocket ticket. Single use and short-lived, so this is called again on every
   * reconnection rather than cached.
   */
  wsTicket: (docId: string) =>
    request<{ ticket: string; role: Role }>('POST', '/ws-ticket', { docId }),

  // ---------------------------------------------------------------- v2 workspaces

  listWorkspaces: () => request<WorkspaceSummary[]>('GET', '/workspaces'),
  createWorkspace: (title?: string) =>
    request<{ id: string; title: string; role: Role }>(
      'POST',
      '/workspaces',
      title === undefined ? {} : { title },
    ),
  getWorkspace: (id: string) =>
    request<{ id: string; title: string; role: Role }>('GET', `/workspaces/${id}`),
  renameWorkspace: (id: string, title: string) =>
    request<{ id: string; title: string }>('PATCH', `/workspaces/${id}`, { title }),
  deleteWorkspace: (id: string) => request<void>('DELETE', `/workspaces/${id}`),

  listWorkspaceFiles: (id: string) =>
    request<WorkspaceFileSummary[]>('GET', `/workspaces/${id}/files`),

  listWorkspaceMembers: (id: string) => request<Member[]>('GET', `/workspaces/${id}/members`),
  addWorkspaceMember: (id: string, email: string, role: 'editor' | 'viewer') =>
    request<{ userId: string; role: Role }>('POST', `/workspaces/${id}/members`, { email, role }),
  setWorkspaceMemberRole: (id: string, userId: string, role: Role) =>
    request<{ userId: string; role: Role }>('PUT', `/workspaces/${id}/members/${userId}`, {
      role,
    }),
  removeWorkspaceMember: (id: string, userId: string) =>
    request<void>('DELETE', `/workspaces/${id}/members/${userId}`),

  createWorkspaceShareLink: (id: string, role: 'editor' | 'viewer') =>
    request<{ token: string; role: Role }>('POST', `/workspaces/${id}/share-links`, { role }),
  acceptWorkspaceShareLink: (token: string) =>
    request<{ workspaceId: string; role: Role }>('POST', `/workspace-share/${token}/accept`),

  listWorkspaceComments: (id: string, fileId: string) =>
    request<WorkspaceComment[]>('GET', `/workspaces/${id}/files/${fileId}/comments`),
  createWorkspaceComment: (
    id: string,
    fileId: string,
    input: { body: string; anchor: CommentAnchor; quoted: string },
  ) => request<WorkspaceComment>('POST', `/workspaces/${id}/files/${fileId}/comments`, input),
  setWorkspaceCommentResolved: (id: string, fileId: string, commentId: string, resolved: boolean) =>
    request<{ ok: true }>('PATCH', `/workspaces/${id}/files/${fileId}/comments/${commentId}`, {
      resolved,
    }),
  deleteWorkspaceComment: (id: string, fileId: string, commentId: string) =>
    request<{ ok: true }>('DELETE', `/workspaces/${id}/files/${fileId}/comments/${commentId}`),

  listWorkspaceVersions: (id: string) =>
    request<WorkspaceVersionSummary[]>('GET', `/workspaces/${id}/versions`),
  getWorkspaceVersion: (id: string, versionId: string) =>
    request<WorkspaceVersion>('GET', `/workspaces/${id}/versions/${versionId}`),
  createWorkspaceVersion: (id: string, label: string | null) =>
    request<{ created: boolean; id?: string }>('POST', `/workspaces/${id}/versions`, { label }),

  /**
   * A workspace WebSocket ticket. Same rule as v1: single use and short-lived, so
   * this is called again on every reconnection rather than cached.
   */
  wsTicketWorkspace: (workspaceId: string) =>
    request<{ ticket: string; role: Role }>('POST', '/ws-ticket-workspace', { workspaceId }),
};
