import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { randomUUID } from 'node:crypto';

import { hashPassword } from '../auth/password.js';
import { SESSION_COOKIE, createSession, resolveSession } from '../auth/sessions.js';
import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users, type CommentAnchor, type WorkspaceVersionSnapshot } from '../db/schema.js';
import { registerAuthRoutes } from '../http/auth-routes.js';
import { registerWorkspaceHttpRoutes } from './http.js';
import { WorkspaceRepository } from './repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './tickets.js';

const anchor: CommentAnchor = {
  start: { id: { client: 'A', seq: 0 }, assoc: -1 },
  end: { id: { client: 'A', seq: 2 }, assoc: 1 },
};

async function seedFile(
  repo: WorkspaceRepository,
  workspaceId: string,
  path = '/x.ts',
): Promise<string> {
  const fid = randomUUID();
  await repo.applyTreeOps(workspaceId, 'seed', [
    { t: 'file.create', id: fid, path, language: null, lamport: 1, client: 'seed' },
  ]);
  return fid;
}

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

async function startRig(
  overrides: {
    currentFiles?: (workspaceId: string) => Promise<WorkspaceVersionSnapshot | null>;
  } = {},
): Promise<Rig> {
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
  registerWorkspaceHttpRoutes(app, {
    repository: repo,
    tickets,
    ...(overrides.currentFiles === undefined ? {} : { currentFiles: overrides.currentFiles }),
  });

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

describe('workspace HTTP — comments', () => {
  it('any member can add and list comments; comments do not cross files', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'comments' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');
    const f1 = await seedFile(rig.repo, id, '/one.ts');
    const f2 = await seedFile(rig.repo, id, '/two.ts');

    // Bob is only a viewer, but he may comment — same rule as v1.
    const added = await bob.call('POST', `/workspaces/${id}/files/${f1}/comments`, {
      body: 'nit: rename this',
      anchor,
      quoted: 'foo',
    });
    expect(added.status).toBe(201);

    const listedF1 = await alice.call('GET', `/workspaces/${id}/files/${f1}/comments`);
    expect(listedF1.status).toBe(200);
    expect((listedF1.json as { id: string }[]).length).toBe(1);

    // The other file has none — scoping check.
    const listedF2 = await alice.call('GET', `/workspaces/${id}/files/${f2}/comments`);
    expect((listedF2.json as { id: string }[]).length).toBe(0);
  });

  it('refuses to list comments on a file that is not in the workspace', async () => {
    // A member of workspace A must not see a file of workspace B by naming its id.
    const rig = await startRig();
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const wsA = await alice.call('POST', '/workspaces', { title: 'A' });
    const wsB = await alice.call('POST', '/workspaces', { title: 'B' });
    const idA = (wsA.json as { id: string }).id;
    const idB = (wsB.json as { id: string }).id;
    const fB = await seedFile(rig.repo, idB, '/b.ts');
    const attempt = await alice.call('GET', `/workspaces/${idA}/files/${fB}/comments`);
    expect(attempt.status).toBe(404);
  });

  it('any member can resolve; author or owner can delete', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const bob = new Client(rig);
    const carol = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    await carol.loginAs(uniqueEmail('carol'), 'Carol');
    const created = await alice.call('POST', '/workspaces', { title: 'resolve' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'editor');
    await rig.repo.setMemberRole(id, carol.userId, 'editor');
    const fid = await seedFile(rig.repo, id);

    const added = await bob.call('POST', `/workspaces/${id}/files/${fid}/comments`, {
      body: 'ok?',
      anchor,
      quoted: '',
    });
    const commentId = (added.json as { id: string }).id;

    // Carol, another editor, may resolve.
    const resolved = await carol.call(
      'PATCH',
      `/workspaces/${id}/files/${fid}/comments/${commentId}`,
      { resolved: true },
    );
    expect(resolved.status).toBe(200);

    // Carol may NOT delete Bob's comment.
    const carolDelete = await carol.call(
      'DELETE',
      `/workspaces/${id}/files/${fid}/comments/${commentId}`,
    );
    expect(carolDelete.status).toBe(404);

    // Bob may delete his own.
    const bobDelete = await bob.call(
      'DELETE',
      `/workspaces/${id}/files/${fid}/comments/${commentId}`,
    );
    expect(bobDelete.status).toBe(200);
  });

  it('a non-member cannot see or add comments', async () => {
    const rig = await startRig();
    const alice = new Client(rig);
    const stranger = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await stranger.loginAs(uniqueEmail('stranger'), 'Stranger');
    const created = await alice.call('POST', '/workspaces', { title: 'private' });
    const { id } = created.json as { id: string };
    const fid = await seedFile(rig.repo, id);

    expect((await stranger.call('GET', `/workspaces/${id}/files/${fid}/comments`)).status).toBe(
      404,
    );
    const add = await stranger.call('POST', `/workspaces/${id}/files/${fid}/comments`, {
      body: 'evil',
      anchor,
      quoted: '',
    });
    expect(add.status).toBe(404);
  });
});

describe('workspace HTTP — versions', () => {
  const snapshot: WorkspaceVersionSnapshot = {
    files: [
      {
        fileId: 'file-a',
        path: '/a.ts',
        language: null,
        text: 'hello world',
        versionVector: { A: 3 },
      },
    ],
  };

  it('editors can create a named version; viewers cannot', async () => {
    const rig = await startRig({ currentFiles: () => Promise.resolve(snapshot) });
    const alice = new Client(rig);
    const bob = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await bob.loginAs(uniqueEmail('bob'), 'Bob');
    const created = await alice.call('POST', '/workspaces', { title: 'versions' });
    const { id } = created.json as { id: string };
    await rig.repo.setMemberRole(id, bob.userId, 'viewer');

    const saved = await alice.call('POST', `/workspaces/${id}/versions`, { label: 'v1' });
    expect(saved.status).toBe(201);
    expect((saved.json as { created: boolean }).created).toBe(true);

    // Viewer refused.
    const bobTry = await bob.call('POST', `/workspaces/${id}/versions`, { label: 'nope' });
    expect(bobTry.status).toBe(403);
  });

  it('lists versions without the snapshot, and returns the full one on GET :id', async () => {
    const rig = await startRig({ currentFiles: () => Promise.resolve(snapshot) });
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const created = await alice.call('POST', '/workspaces', { title: 'list-versions' });
    const { id } = created.json as { id: string };
    const saved = await alice.call('POST', `/workspaces/${id}/versions`, { label: 'v1' });
    const versionId = (saved.json as { id: string }).id;

    const listed = await alice.call('GET', `/workspaces/${id}/versions`);
    expect(listed.status).toBe(200);
    const rows = listed.json as { id: string; size: number }[];
    expect(rows[0]?.id).toBe(versionId);
    expect(rows[0]?.size).toBe('hello world'.length);
    // No text in the listing.
    expect(JSON.stringify(rows[0])).not.toContain('hello world');

    const full = await alice.call('GET', `/workspaces/${id}/versions/${versionId}`);
    expect(full.status).toBe(200);
    const body = full.json as { snapshot: WorkspaceVersionSnapshot };
    expect(body.snapshot.files[0]?.text).toBe('hello world');
  });

  it('an automatic version is declined while the interval has not elapsed', async () => {
    const rig = await startRig({ currentFiles: () => Promise.resolve(snapshot) });
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const created = await alice.call('POST', '/workspaces', { title: 'auto' });
    const { id } = created.json as { id: string };

    const first = await alice.call('POST', `/workspaces/${id}/versions`, {});
    expect(first.status).toBe(201);
    expect((first.json as { created: boolean }).created).toBe(true);

    // Second automatic ask within the window: throttled to 200 { created: false }.
    const second = await alice.call('POST', `/workspaces/${id}/versions`, {});
    expect(second.status).toBe(200);
    expect((second.json as { created: boolean }).created).toBe(false);
  });

  it('answers 409 when currentFiles is not wired', async () => {
    // No currentFiles hook — the server cannot capture state, so the route says
    // "not loaded" the same way v1 does.
    const rig = await startRig();
    const alice = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    const created = await alice.call('POST', '/workspaces', { title: 'no-hook' });
    const { id } = created.json as { id: string };
    const attempt = await alice.call('POST', `/workspaces/${id}/versions`, { label: 'v1' });
    expect(attempt.status).toBe(409);
  });

  it('a non-member cannot list or fetch versions', async () => {
    const rig = await startRig({ currentFiles: () => Promise.resolve(snapshot) });
    const alice = new Client(rig);
    const stranger = new Client(rig);
    await alice.loginAs(uniqueEmail('alice'), 'Alice');
    await stranger.loginAs(uniqueEmail('stranger'), 'Stranger');
    const created = await alice.call('POST', '/workspaces', { title: 'no-strangers' });
    const { id } = created.json as { id: string };
    const saved = await alice.call('POST', `/workspaces/${id}/versions`, { label: 'v1' });
    const versionId = (saved.json as { id: string }).id;

    expect((await stranger.call('GET', `/workspaces/${id}/versions`)).status).toBe(404);
    expect((await stranger.call('GET', `/workspaces/${id}/versions/${versionId}`)).status).toBe(
      404,
    );
  });
});
