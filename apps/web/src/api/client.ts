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

/** Where a comment is attached: CRDT identities, so it survives edits around it. */
export interface CommentAnchor {
  readonly start: OpRef;
  readonly end: OpRef;
}

export interface Member {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
}

// -------------------------------------------------------------------- workspaces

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

/** A comment on a range of a file. */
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

  createShareLink: (id: string, role: 'editor' | 'viewer') =>
    request<{ token: string; role: Role }>('POST', `/workspaces/${id}/share-links`, { role }),
  acceptShareLink: (token: string) =>
    request<{ workspaceId: string; role: Role }>('POST', `/share/${token}/accept`),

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
   * A WebSocket ticket. Single use and short-lived, so this is called again on every
   * reconnection rather than cached.
   */
  wsTicket: (workspaceId: string) =>
    request<{ ticket: string; role: Role }>('POST', '/ws-ticket', { workspaceId }),

  /**
   * Probe whether the workspace Agent is available on this deployment. When
   * `enabled` is false, the panel shows its preview banner and never posts.
   */
  agentStatus: () => request<{ enabled: boolean; model: string }>('GET', '/agent/status'),

  /**
   * Stream a chat completion from the workspace Agent. Yields each token as
   * a `text` string. `abort` lets the caller cancel — the server aborts its
   * upstream call in turn, so a closed tab does not burn tokens.
   */
  streamAgent: (
    input: {
      workspaceId: string;
      filePath?: string | null;
      fileContext?: string | null;
      messages: readonly { role: 'user' | 'assistant'; content: string }[];
    },
    handlers: {
      onDelta: (text: string) => void;
      onError?: (message: string) => void;
    },
    abort?: AbortSignal,
  ): Promise<void> => streamAgentImpl(input, handlers, abort),
};

/**
 * Parse the `/agent/stream` SSE frames.
 *
 * The server emits three event types: `delta` (a token), `done` (final flush),
 * and `error` (a message we surface to the panel). The frame format is the
 * ordinary SSE `event: NAME\ndata: JSON\n\n` shape; we parse it manually to
 * keep the client zero-dependency and to give callers a plain async function
 * rather than an EventSource (which does not support POST or streaming
 * cookies uniformly).
 */
async function streamAgentImpl(
  input: {
    workspaceId: string;
    filePath?: string | null;
    fileContext?: string | null;
    messages: readonly { role: 'user' | 'assistant'; content: string }[];
  },
  handlers: {
    onDelta: (text: string) => void;
    onError?: (message: string) => void;
  },
  abort?: AbortSignal,
): Promise<void> {
  const response = await fetch('/agent/stream', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(input),
    ...(abort === undefined ? {} : { signal: abort }),
  });

  if (!response.ok || response.body === null) {
    const text = await response.text().catch(() => '');
    const parsed: unknown = text === '' ? null : safeJson(text);
    const message =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String(parsed.error)
        : `agent request failed (${String(response.status)})`;
    throw new ApiError(response.status, message);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE frames are separated by a blank line.
    let sep = buffer.indexOf('\n\n');
    while (sep !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      handleFrame(frame, handlers);
      sep = buffer.indexOf('\n\n');
    }
  }
}

function handleFrame(
  frame: string,
  handlers: { onDelta: (text: string) => void; onError?: (message: string) => void },
): void {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7).trim();
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (data === '') return;
  const parsed: unknown = safeJson(data);
  if (parsed === null || typeof parsed !== 'object') return;
  if (event === 'delta' && 'text' in parsed && typeof parsed.text === 'string') {
    handlers.onDelta(parsed.text);
  } else if (event === 'error' && 'message' in parsed && typeof parsed.message === 'string') {
    handlers.onError?.(parsed.message);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
