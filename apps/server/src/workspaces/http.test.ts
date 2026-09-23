import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../auth/password.js';
import { SESSION_COOKIE, createSession, resolveSession } from '../auth/sessions.js';
import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users } from '../db/schema.js';
import { registerAuthRoutes } from '../http/auth-routes.js';
import { registerWorkspaceHttpRoutes } from './http.js';
import { WorkspaceRepository } from './repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './tickets.js';

/**
 * Workspace HTTP surface, against a real PostgreSQL.
 *
 * The routes' authorisation rules read from the database on every request rather
 * than trusting the session, so proving that they hold means driving them against
 * a real database — a mock would silently agree with the wrong version of the
 * rule. The Fastify instance carries the same session-resolution hook and
 * auth-routes as production so cookies work the same way.
 */

let pg: TestDb;

interface Rig {
  readonly app: FastifyInstance;
  readonly repo: WorkspaceRepository;
  readonly tickets: WorkspaceTicketStore;
  close(): Promise<void>;
}

const rigs: Rig[] = [];

async function startRig(): Promise<Rig> {
  const repo = new WorkspaceRepository(pg.db);
  const tickets = new MemoryWorkspaceTicketStore();

  const app = Fastify({ logger: false });
  await app.register(cookie);

  app.addHook('onRequest', async (request) => {
    const id = request.cookies[SESSION_COOKIE];
    if (id === undefined) return;
    const user = await resolveSession(pg.db, id);
    if (user !== null) request.user = user;
  });

  // Real auth routes for register/login. The workspace routes call `requireUser`,
  // so a working cookie flow is part of the surface under test.
  registerAuthRoutes(app, { db: pg.db, secureCookies: false });
  registerWorkspaceHttpRoutes(app, { repository: repo, tickets });

  const rig: Rig = {
    app,
    repo,
    tickets,
    async close() {
      await app.close();
    },
  };
  rigs.push(rig);
  return rig;
}

class Client {
  readonly #rig: Rig;
  #cookie = '';
  userId = '';

  constructor(rig: Rig) {
    this.#rig = rig;
  }

  async call(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const response = await this.#rig.app.inject({
      method,
      url,
      ...(body === undefined ? {} : { payload: body as object }),
      headers: this.#cookie === '' ? {} : { cookie: this.#cookie },
    });
    const setCookie = response.headers['set-cookie'];
    if (setCookie !== undefined) {
      const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      if (typeof first === 'string') this.#cookie = first.split(';')[0] ?? '';
    }
    let json: unknown;
    try {
      json = response.body === '' ? null : JSON.parse(response.body);
    } catch {
      json = response.body;
    }
    return { status: response.statusCode, json };
  }

  /** Registers by inserting the user directly + creating a session. Skips password work. */
  async loginAs(email: string, displayName: string): Promise<void> {
    const [created] = await pg.db
      .insert(users)
      .values({ email, passwordHash: hashPassword('does-not-matter'), displayName })
      .returning();
    if (created === undefined) throw new Error('could not create user');
    this.userId = created.id;
    const sessionId = await createSession(pg.db, created.id);
    this.#cookie = `${SESSION_COOKIE}=${sessionId}`;
  }
}

beforeAll(async () => {
  pg = await createTestDb('workspace-http');
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

afterEach(async () => {
  while (rigs.length > 0) {
    const rig = rigs.pop();
    if (rig !== undefined) await rig.close();
  }
});

let userSeq = 0;
const uniqueEmail = (base: string): string => `${base}-${String(++userSeq)}@example.com`;

describe('workspace HTTP — CRUD', () => {
  it('creates a workspace and lists it back to its owner', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');

    const created = await alice.call('POST', '/workspaces', { title: 'first' });
    expect(created.status).toBe(201);
    const { id, title, role } = created.json as { id: string; title: string; role: string };
    expect(title).toBe('first');
    expect(role).toBe('owner');

    const listed = await alice.call('GET', '/workspaces');
    expect(listed.status).toBe(200);
    expect((listed.json as { id: string }[]).some((w) => w.id === id)).toBe(true);
  });

  it('answers 401 without a session', async () => {
    const rig = await startRig();
    const anon = new Client(rig);
    expect((await anon.call('GET', '/workspaces')).status).toBe(401);
    expect((await anon.call('POST', '/workspaces', { title: 'x' })).status).toBe(401);
  });

  it('returns 404 for a workspace the caller cannot see', async () => {
    // Two users, one workspace, one wall between them: a member of nothing must
    // not be able to tell whether an id is real. 403 would leak that.
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');

    const created = await alice.call('POST', '/workspaces', { title: 'private' });
    const { id } = created.json as { id: string };

    const bobSees = await bob.call('GET', `/workspaces/${id}`);
    expect(bobSees.status).toBe(404);
  });

  it('renames a workspace for editors and owners, refuses for viewers', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'original' });
    const { id } = created.json as { id: string };

    // Alice, the owner, can rename.
    const renamed = await alice.call('PATCH', `/workspaces/${id}`, { title: 'renamed' });
    expect(renamed.status).toBe(200);
    expect((renamed.json as { title: string }).title).toBe('renamed');

    // Bob is invited as a viewer.
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');
    const bobTry = await bob.call('PATCH', `/workspaces/${id}`, { title: 'nope' });
    expect(bobTry.status).toBe(403);
  });

  it('soft-deletes only for the owner', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'gone' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'editor');

    // Editor cannot delete.
    expect((await bob.call('DELETE', `/workspaces/${id}`)).status).toBe(403);
    // Owner can.
    expect((await alice.call('DELETE', `/workspaces/${id}`)).status).toBe(204);
    // And the workspace disappears from listings for both.
    const listed = await alice.call('GET', '/workspaces');
    expect((listed.json as { id: string }[]).some((w) => w.id === id)).toBe(false);
  });

  it('lists files any member can see', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'shared' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');

    await rig.repo.applyTreeOps(id, 'A', [
      { t: 'file.create', id: 'file-1', path: '/x.ts', language: null, lamport: 1, client: 'A' },
    ]);

    const listed = await bob.call('GET', `/workspaces/${id}/files`);
    expect(listed.status).toBe(200);
    expect((listed.json as { id: string }[]).map((f) => f.id)).toEqual(['file-1']);
  });
});

describe('workspace HTTP — members', () => {
  it('owner adds a member by email; non-owner cannot', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    const bobEmail = uniqueEmail('bob');
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(bobEmail, 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'invites' });
    const { id } = created.json as { id: string };

    const added = await alice.call('POST', `/workspaces/${id}/members`, {
      email: bobEmail,
      role: 'editor',
    });
    expect(added.status).toBe(201);
    expect((added.json as { userId: string; role: string }).userId).toBe(bob.userId);

    // Bob, now an editor, cannot invite another user.
    const carolEmail = uniqueEmail('carol');
    const carol = new Client(rig);
    await carol.loginAs(carolEmail, 'Carol');
    const carolInvite = await bob.call('POST', `/workspaces/${id}/members`, {
      email: carolEmail,
      role: 'viewer',
    });
    expect(carolInvite.status).toBe(403);
  });

  it('adding by an unknown email returns 404', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const created = await alice.call('POST', '/workspaces', { title: 'invites-unknown' });
    const { id } = created.json as { id: string };
    const result = await alice.call('POST', `/workspaces/${id}/members`, {
      email: 'nobody@example.com',
      role: 'editor',
    });
    expect(result.status).toBe(404);
  });

  it('owner changes a member role via PUT', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'roles' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');

    const changed = await alice.call('PUT', `/workspaces/${id}/members/${bob.userId}`, {
      role: 'editor',
    });
    expect(changed.status).toBe(200);
    expect(await rig.repo.roleOf(id, bob.userId)).toBe('editor');
  });

  it('members can remove themselves; non-owners cannot remove someone else', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    const carol = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    await carol.loginAs(uniqueEmail('carol'), 'Carol');
    const created = await alice.call('POST', '/workspaces', { title: 'remove' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'editor');
    await rig.repo.setMemberRole(id, carol.userId, 'editor');

    // Bob removes Bob: allowed.
    expect((await bob.call('DELETE', `/workspaces/${id}/members/${bob.userId}`)).status).toBe(204);
    expect(await rig.repo.roleOf(id, bob.userId)).toBeNull();

    // Carol tries to remove Alice: not allowed.
    expect((await carol.call('DELETE', `/workspaces/${id}/members/${alice.userId}`)).status).toBe(
      403,
    );
    // Alice is still owner.
    expect(await rig.repo.roleOf(id, alice.userId)).toBe('owner');
  });

  it('members listing shows the owner and explicit adds', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'members' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');

    const listed = await bob.call('GET', `/workspaces/${id}/members`);
    expect(listed.status).toBe(200);
    const rows = listed.json as { userId: string; role: string }[];
    expect(rows.map((r) => r.userId).sort()).toEqual([alice.userId, bob.userId].sort());
  });
});

describe('workspace HTTP — share links', () => {
  it('owner creates a share link and another user accepts it', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'share' });
    const { id } = created.json as { id: string };

    const link = await alice.call('POST', `/workspaces/${id}/share-links`, { role: 'editor' });
    expect(link.status).toBe(201);
    const { token } = link.json as { token: string };
    expect(token.length).toBeGreaterThanOrEqual(32);

    const accepted = await bob.call('POST', `/workspace-share/${token}/accept`);
    expect(accepted.status).toBe(200);
    expect((accepted.json as { workspaceId: string; role: string }).workspaceId).toBe(id);
    expect(await rig.repo.roleOf(id, bob.userId)).toBe('editor');
  });

  it('non-owner cannot create a share link', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'no-share' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'editor');

    const link = await bob.call('POST', `/workspaces/${id}/share-links`, { role: 'viewer' });
    expect(link.status).toBe(403);
  });

  it('accepting a bad or expired link returns 404', async () => {
    const rig = await startRig();
    const bob = new Client(rig);
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const bad = await bob.call('POST', '/workspace-share/does-not-exist/accept');
    expect(bad.status).toBe(404);

    // Too short: the route rejects a token that could not have been minted here
    // rather than letting it hit the database.
    const short = await bob.call('POST', '/workspace-share/xy/accept');
    expect(short.status).toBe(404);
  });
});

describe('workspace HTTP — WebSocket ticket', () => {
  it('issues a ticket that names the user, workspace and role', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const created = await alice.call('POST', '/workspaces', { title: 'ticketed' });
    const { id } = created.json as { id: string };
    const ticketResp = await alice.call('POST', '/ws-ticket-workspace', { workspaceId: id });
    expect(ticketResp.status).toBe(200);
    const { ticket, role } = ticketResp.json as { ticket: string; role: string };
    expect(role).toBe('owner');
    // The ticket redeems to exactly that (userId, workspaceId, role).
    const redeemed = await rig.tickets.redeem(ticket);
    expect(redeemed).toEqual({ userId: alice.userId, workspaceId: id, role: 'owner' });
  });

  it('refuses to issue a ticket for a workspace the caller is not a member of', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'no-strangers' });
    const { id } = created.json as { id: string };
    const attempt = await bob.call('POST', '/ws-ticket-workspace', { workspaceId: id });
    expect(attempt.status).toBe(404);
  });
});
