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

export interface Member {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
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

  /**
   * A WebSocket ticket. Single use and short-lived, so this is called again on every
   * reconnection rather than cached.
   */
  wsTicket: (docId: string) =>
    request<{ ticket: string; role: Role }>('POST', '/ws-ticket', { docId }),
};
