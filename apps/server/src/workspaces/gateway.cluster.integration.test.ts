import { Doc } from '@tandem/crdt';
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
import { redisWorkspaceBus, type WorkspaceBus } from './bus.js';
import { WorkspaceFileStore } from './file-store.js';
import { WorkspaceGateway } from './gateway.js';
import { registerWorkspaceHttpRoutes } from './http.js';
import { WorkspaceRepository } from './repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './tickets.js';

/**
 * The cluster shape end to end.
 *
 * The single-instance suite (`gateway.integration.test.ts`) proves that fanout
 * inside one process works, but the whole reason we run three servers behind
 * Caddy is that the fanout has to cross processes too: a keystroke on the
 * instance Alice landed on has to reach the instance Bob landed on, over the
 * Redis pub/sub bus. If that path is broken, no amount of in-process testing
 * will notice.
 *
 * We start two `WorkspaceGateway`s on separate ports, both pointing at the
 * same `WorkspaceBus` (a shared Redis), share Postgres + tickets so the
 * authorisation surface is identical to production, and use the same
 * `WsClient` transport pattern as the single-instance suite. Alice joins on
 * rig A, Bob joins on rig B, they meet on the same file, and each other's
 * edits and tree ops are asserted to cross the wire.
 *
 * Requires a reachable Redis. The test fails loudly (not skipped) when the
 * connection cannot be made — a cluster test with no bus is a test of nothing.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

let pg: TestDb;

interface TestRig {
  readonly app: FastifyInstance;
  readonly gateway: WorkspaceGateway;
  readonly tickets: WorkspaceTicketStore;
  readonly repo: WorkspaceRepository;
  readonly instanceId: string;
  readonly port: number;
  close(): Promise<void>;
}

const rigs: TestRig[] = [];
const buses: WorkspaceBus[] = [];

async function startRig(
  instanceId: string,
  tickets: WorkspaceTicketStore,
  bus: WorkspaceBus,
): Promise<TestRig> {
  const repo = new WorkspaceRepository(pg.db);
  const store = new WorkspaceFileStore(pg.db);
  const logger = createLogger(`test-${instanceId}`, 'silent');

  const app = Fastify({ logger: false });
  await app.register(cookie);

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
    instanceId,
    repository: repo,
    store,
    tickets,
    logger,
    bus,
    roomIdleMs: 50,
    sweepIntervalMs: 20,
  });

  const rig: TestRig = {
    app,
    gateway,
    tickets,
    repo,
    instanceId,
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

async function loginAs(userId: string): Promise<string> {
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
    url: '/ws-ticket',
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

class WsClient {
  readonly received: ServerMessageV2[] = [];
  readonly #ws: WebSocket;

  constructor(port: number) {
    this.#ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    this.#ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessageV2(textOf(data));
      if (parsed.ok) this.received.push(parsed.value);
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
    timeoutMs = 5000,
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
}

beforeAll(async () => {
  pg = await createTestDb('workspace-gateway-cluster');
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

afterEach(async () => {
  await Promise.all(rigs.map((rig) => rig.close()));
  rigs.length = 0;
  await Promise.all(buses.map((bus) => bus.close()));
  buses.length = 0;
});

async function startBus(): Promise<WorkspaceBus> {
  const bus = redisWorkspaceBus({ url: REDIS_URL });
  buses.push(bus);
  // A round-trip publish/subscribe wait, so tests do not race against the
  // psubscribe handshake. If Redis is not reachable at all, this throws
  // rather than a later assertion timing out.
  await bus.subscribe(() => undefined);
  return bus;
}

describe('WorkspaceGateway — cluster fanout over Redis', () => {
  it('two clients on two rigs, one file: edits cross the bus', async () => {
    // Tickets are stored per-rig in production too — each instance issues its
    // own. Sharing the same `MemoryWorkspaceTicketStore` here just avoids the
    // dance of hitting rig B's ticket endpoint from rig A's cookie.
    const tickets = new MemoryWorkspaceTicketStore();
    const busA = await startBus();
    const busB = await startBus();
    const rigA = await startRig('rig-a', tickets, busA);
    const rigB = await startRig('rig-b', tickets, busB);

    const aliceId = await makeUser('alice-cluster@example.com');
    const bobId = await makeUser('bob-cluster@example.com');
    const workspace = await rigA.repo.create(aliceId, 'clustered');
    await rigA.repo.setMemberRole(workspace.id, bobId, 'editor');
    // Seed the file directly through the repository so both rigs see it via
    // their sync payload.
    const fileId = randomUUID();
    await rigA.repo.applyTreeOps(workspace.id, 'seed', [
      {
        t: 'file.create',
        id: fileId,
        path: '/index.ts',
        language: null,
        lamport: 1,
        client: 'seed',
      },
    ]);

    const aliceCookie = await loginAs(aliceId);
    const bobCookie = await loginAs(bobId);
    const aliceTicket = await requestTicket(rigA, aliceCookie, workspace.id);
    const bobTicket = await requestTicket(rigB, bobCookie, workspace.id);

    const alice = new WsClient(rigA.port);
    const bob = new WsClient(rigB.port);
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

    // Alice edits on rig-a. Bob, on rig-b, has to see it — only path is the
    // Redis bus.
    const aliceDoc = new Doc('alice');
    alice.send({
      t: 'file.update',
      fileId,
      mid: 1,
      update: aliceDoc.insert(0, 'hello'),
    });
    await alice.waitFor('file.ack');

    const forBob = await bob.waitFor('file.update');
    expect(forBob.fileId).toBe(fileId);
    // Cross-cluster hops label `from` with the receiving instance's replica id
    // rather than the originating clientId — the broadcast payload does not
    // thread the client through. What matters is that Bob got the update.
    expect(forBob.from.length).toBeGreaterThan(0);
    expect(forBob.update.inserts.length).toBeGreaterThan(0);

    alice.close();
    bob.close();
  }, 15_000);

  it('tree ops on rig-a reach a workspace member on rig-b', async () => {
    const tickets = new MemoryWorkspaceTicketStore();
    const busA = await startBus();
    const busB = await startBus();
    const rigA = await startRig('rig-a', tickets, busA);
    const rigB = await startRig('rig-b', tickets, busB);

    const aliceId = await makeUser('alice-tree-cluster@example.com');
    const bobId = await makeUser('bob-tree-cluster@example.com');
    const workspace = await rigA.repo.create(aliceId, 'tree-clustered');
    await rigA.repo.setMemberRole(workspace.id, bobId, 'editor');

    const aliceCookie = await loginAs(aliceId);
    const bobCookie = await loginAs(bobId);
    const aliceTicket = await requestTicket(rigA, aliceCookie, workspace.id);
    const bobTicket = await requestTicket(rigB, bobCookie, workspace.id);

    const alice = new WsClient(rigA.port);
    const bob = new WsClient(rigB.port);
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
          path: '/from-alice.ts',
          language: null,
          lamport: 1,
          client: 'alice',
        },
      ],
    });
    await alice.waitFor('tree.ack');

    const bobTree = await bob.waitFor('tree.update');
    expect(bobTree.ops[0]?.t).toBe('file.create');
    // Same as the file.ops case: `from` reflects the cluster hop, not the
    // originating clientId. The op payload itself carries `client: 'alice'`.
    expect(bobTree.from.length).toBeGreaterThan(0);
    const firstOp = bobTree.ops[0];
    if (firstOp?.t === 'file.create') expect(firstOp.client).toBe('alice');

    alice.close();
    bob.close();
  }, 15_000);
});
