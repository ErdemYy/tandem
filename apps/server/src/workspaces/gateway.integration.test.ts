import { Doc, type FileTreeOp } from '@tandem/crdt';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  encodeClientMessageV2,
  parseServerMessageV2,
  PROTOCOL_VERSION_V2,
  type ServerMessageV2,
} from '@tandem/protocol';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { SESSION_COOKIE, createSession, resolveSession } from '../auth/sessions.js';
import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users } from '../db/schema.js';
import { createLogger } from '../observability/logger.js';
import { WorkspaceFileStore } from './file-store.js';
import { WorkspaceGateway } from './gateway.js';
import { registerWorkspaceHttpRoutes } from './http.js';
import { WorkspaceRepository } from './repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './tickets.js';

/**
 * The v2 workspace path end to end — HTTP ticket, WebSocket handshake, real
 * fanout across two connected clients, and the guard rails on the join.
 *
 * The room, connection and file store each have their own suite; this test
 * exists to prove that when they are wired together against a real HTTP server
 * and real WebSocket clients, the promise of the design holds: two people
 * editing the same file see each other's changes without either of them being
 * the source of truth.
 */

let pg: TestDb;

interface TestRig {
  readonly app: FastifyInstance;
  readonly gateway: WorkspaceGateway;
  readonly tickets: WorkspaceTicketStore;
  readonly repo: WorkspaceRepository;
  readonly port: number;
  close(): Promise<void>;
}

const rigs: TestRig[] = [];

async function startRig(): Promise<TestRig> {
  const repo = new WorkspaceRepository(pg.db);
  const store = new WorkspaceFileStore(pg.db);
  const tickets = new MemoryWorkspaceTicketStore();
  const logger = createLogger('test', 'silent');

  const app = Fastify({ logger: false });
  await app.register(cookie);

  // Same session-resolution hook the production app uses. We do not need CORS
  // or the CSRF guard here because the test injects requests directly; the
  // point is to prove the WS path works when the session cookie is present.
  app.addHook('onRequest', async (request) => {
    const id = request.cookies[SESSION_COOKIE];
    if (id === undefined) return;
    const user = await resolveSession(pg.db, id);
    if (user !== null) request.user = user;
  });

  registerWorkspaceHttpRoutes(app, { repository: repo, tickets });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');

  const gateway = new WorkspaceGateway(app.server, {
    instanceId: 'test',
    repository: repo,
    store,
    tickets,
    logger,
    // Aggressive so tests do not have to wait — the sweeper still only fires
    // when a room is idle and empty.
    roomIdleMs: 50,
    sweepIntervalMs: 20,
  });

  const rig: TestRig = {
    app,
    gateway,
    tickets,
    repo,
    port: address.port,
    async close() {
      await gateway.close();
      await app.close();
    },
  };
  rigs.push(rig);
  return rig;
}

async function makeUser(email: string): Promise<string> {
  const [created] = await pg.db
    .insert(users)
    .values({ email, passwordHash: 'x', displayName: email })
    .returning();
  if (created === undefined) throw new Error('could not create user');
  return created.id;
}

async function loginAs(rig: TestRig, userId: string): Promise<string> {
  // Bypass password hashing: the ticket endpoint only cares about the session
  // cookie being valid. Keeps the test focused on the workspace path.
  const sessionId = await createSession(pg.db, userId);
  return `${SESSION_COOKIE}=${sessionId}`;
}

async function requestTicket(
  rig: TestRig,
  sessionCookie: string,
  workspaceId: string,
): Promise<string> {
  const response = await rig.app.inject({
    method: 'POST',
    url: '/ws-ticket-workspace',
    payload: { workspaceId },
    headers: { cookie: sessionCookie, origin: 'http://localhost' },
  });
  if (response.statusCode !== 200) {
    throw new Error(`ticket request failed: ${response.statusCode} ${response.body}`);
  }
  return (JSON.parse(response.body) as { ticket: string }).ticket;
}

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** A test client — knows how to open, send, and wait for particular server messages. */
class WsClient {
  readonly received: ServerMessageV2[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly #ws: WebSocket;

  constructor(port: number) {
    this.#ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws2`);
    this.#ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessageV2(textOf(data));
      if (parsed.ok) this.received.push(parsed.value);
    });
    this.#ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
  }

  async ready(): Promise<void> {
    if (this.#ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.#ws.once('open', () => resolve());
      this.#ws.once('error', reject);
    });
  }

  send(message: Parameters<typeof encodeClientMessageV2>[0]): void {
    this.#ws.send(encodeClientMessageV2(message));
  }

  close(): void {
    this.#ws.close();
  }

  async waitFor<T extends ServerMessageV2['t']>(
    kind: T,
    timeoutMs = 3000,
  ): Promise<Extract<ServerMessageV2, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.received.find((m) => m.t === kind);
      if (found !== undefined) return found as Extract<ServerMessageV2, { t: T }>;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for ${kind}; got ${JSON.stringify(this.received.map((m) => m.t))}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async waitForCount<T extends ServerMessageV2['t']>(
    kind: T,
    count: number,
    timeoutMs = 3000,
  ): Promise<Extract<ServerMessageV2, { t: T }>[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.received.filter((m) => m.t === kind) as Extract<
        ServerMessageV2,
        { t: T }
      >[];
      if (found.length >= count) return found;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for ${String(count)} × ${kind}; got ${JSON.stringify(
            this.received.map((m) => m.t),
          )}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function seedFile(
  repo: WorkspaceRepository,
  workspaceId: string,
  path: string,
  client: string,
): Promise<string> {
  const fid = randomUUID();
  const op: FileTreeOp = {
    t: 'file.create',
    id: fid,
    path,
    language: null,
    lamport: 1,
    client,
  };
  await repo.applyTreeOps(workspaceId, client, [op]);
  return fid;
}

beforeAll(async () => {
  pg = await createTestDb('workspace-gateway-e2e');
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

afterEach(async () => {
  await Promise.all(rigs.map((rig) => rig.close()));
  rigs.length = 0;
});

describe('WorkspaceGateway — end to end', () => {
  it('two clients on the same file: each sees the other’s edits', async () => {
    // The whole point of the workspace path in one test: two people, one file,
    // real socket, and the server carries the causal history rather than
    // relaying opaque bytes.
    const rig = await startRig();
    const aliceId = await makeUser('alice@example.com');
    const bobId = await makeUser('bob@example.com');
    const workspace = await rig.repo.create(aliceId, 'shared');
    await rig.repo.setMemberRole(workspace.id, bobId, 'editor');
    const fileId = await seedFile(rig.repo, workspace.id, '/index.ts', 'seed');

    const aliceCookie = await loginAs(rig, aliceId);
    const bobCookie = await loginAs(rig, bobId);
    const aliceTicket = await requestTicket(rig, aliceCookie, workspace.id);
    const bobTicket = await requestTicket(rig, bobCookie, workspace.id);

    const alice = new WsClient(rig.port);
    const bob = new WsClient(rig.port);
    await Promise.all([alice.ready(), bob.ready()]);

    alice.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'alice',
      sv: {},
      openFileIds: [fileId],
      ticket: aliceTicket,
    });
    bob.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'bob',
      sv: {},
      openFileIds: [fileId],
      ticket: bobTicket,
    });

    await alice.waitFor('workspace.sync');
    await bob.waitFor('workspace.sync');
    await alice.waitFor('file.snapshot');
    await bob.waitFor('file.snapshot');

    // Alice edits — Bob has to see the update.
    const aliceDoc = new Doc('alice');
    alice.send({
      t: 'file.update',
      fileId,
      mid: 1,
      update: aliceDoc.insert(0, 'hello'),
    });

    await alice.waitFor('file.ack');
    const bobUpdates = await bob.waitForCount('file.update', 1);
    expect(bobUpdates[0]!.fileId).toBe(fileId);
    expect(bobUpdates[0]!.from).toBeDefined();

    // Bob edits back — Alice sees it too.
    const bobDoc = new Doc('bob');
    bob.send({
      t: 'file.update',
      fileId,
      mid: 1,
      update: bobDoc.insert(0, 'hi'),
    });
    await bob.waitFor('file.ack');
    await alice.waitForCount('file.update', 1);

    alice.close();
    bob.close();
  });

  it('tree ops fan out to every workspace member, even those on other files', async () => {
    const rig = await startRig();
    const aliceId = await makeUser('alice2@example.com');
    const bobId = await makeUser('bob2@example.com');
    const workspace = await rig.repo.create(aliceId, 'tree');
    await rig.repo.setMemberRole(workspace.id, bobId, 'editor');

    const aliceCookie = await loginAs(rig, aliceId);
    const bobCookie = await loginAs(rig, bobId);
    const aliceTicket = await requestTicket(rig, aliceCookie, workspace.id);
    const bobTicket = await requestTicket(rig, bobCookie, workspace.id);

    const alice = new WsClient(rig.port);
    const bob = new WsClient(rig.port);
    await Promise.all([alice.ready(), bob.ready()]);
    alice.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'alice',
      sv: {},
      openFileIds: [],
      ticket: aliceTicket,
    });
    bob.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'bob',
      sv: {},
      openFileIds: [],
      ticket: bobTicket,
    });
    await alice.waitFor('workspace.sync');
    await bob.waitFor('workspace.sync');

    const newFile = randomUUID();
    alice.send({
      t: 'tree.update',
      mid: 1,
      ops: [
        {
          t: 'file.create',
          id: newFile,
          path: '/new-from-alice.ts',
          language: null,
          lamport: 1,
          client: 'alice',
        },
      ],
    });

    await alice.waitFor('tree.ack');
    const bobTree = await bob.waitFor('tree.update');
    expect(bobTree.ops[0]?.t).toBe('file.create');
    expect(bobTree.from).toBe('alice');

    alice.close();
    bob.close();
  });

  it('refuses a workspace.join with a ticket for a different workspace', async () => {
    const rig = await startRig();
    const aliceId = await makeUser('alice3@example.com');
    const workspaceA = await rig.repo.create(aliceId, 'a');
    const workspaceB = await rig.repo.create(aliceId, 'b');
    const aliceCookie = await loginAs(rig, aliceId);
    const ticketForA = await requestTicket(rig, aliceCookie, workspaceA.id);

    const alice = new WsClient(rig.port);
    await alice.ready();
    // Ticket bound to A, but the join names B — must be refused.
    alice.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspaceB.id,
      clientId: 'alice',
      sv: {},
      openFileIds: [],
      ticket: ticketForA,
    });

    await alice.waitFor('error');
    // And the socket closes.
    for (let i = 0; i < 300 && alice.closed === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alice.closed).not.toBeNull();
  });

  it('a single ticket cannot be redeemed twice', async () => {
    const rig = await startRig();
    const aliceId = await makeUser('alice4@example.com');
    const workspace = await rig.repo.create(aliceId, 'single-use');
    const aliceCookie = await loginAs(rig, aliceId);
    const ticket = await requestTicket(rig, aliceCookie, workspace.id);

    const first = new WsClient(rig.port);
    await first.ready();
    first.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'first',
      sv: {},
      openFileIds: [],
      ticket,
    });
    await first.waitFor('workspace.sync');

    const second = new WsClient(rig.port);
    await second.ready();
    second.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId: workspace.id,
      clientId: 'second',
      sv: {},
      openFileIds: [],
      ticket,
    });
    await second.waitFor('error');

    first.close();
    second.close();
  });

  it('refuses a HTTP ticket for a workspace the user is not a member of', async () => {
    const rig = await startRig();
    const aliceId = await makeUser('alice5@example.com');
    const strangerId = await makeUser('stranger@example.com');
    const workspace = await rig.repo.create(aliceId, 'members-only');
    const cookie = await loginAs(rig, strangerId);

    const response = await rig.app.inject({
      method: 'POST',
      url: '/ws-ticket-workspace',
      payload: { workspaceId: workspace.id },
      headers: { cookie, origin: 'http://localhost' },
    });
    expect(response.statusCode).toBe(404);
  });
});
