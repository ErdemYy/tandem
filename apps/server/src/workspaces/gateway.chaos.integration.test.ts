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
import type { WorkspaceBroadcastHandler, WorkspaceBus } from './bus.js';
import { WorkspaceFileStore } from './file-store.js';
import { WorkspaceGateway } from './gateway.js';
import { registerWorkspaceHttpRoutes } from './http.js';
import { WorkspaceRepository } from './repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './tickets.js';

/**
 * Chaos: Redis dies mid-session, and anti-entropy has to close the gap.
 *
 * The cluster suite proves broadcasts cross the wire. This one proves that
 * the wire can go away entirely and Bob still ends up with Alice's edit —
 * pulled from Postgres by the reconnect-time repair (ADR-0019). The
 * `chaosBus` fanouts real messages through a shared registry, drops them
 * silently while `outage` is on, and fires the `onReconnect` handler when
 * it comes back off. Same shape as `redisWorkspaceBus` but hand-cranked so
 * the test can pin the outage to a specific window.
 */

let pg: TestDb;

interface ChaosBus extends WorkspaceBus {
  outage: (on: boolean) => void;
}

const rigs: TestRig[] = [];
const registry = {
  handlers: new Map<string, WorkspaceBroadcastHandler>(),
  outage: false as boolean,
  onReconnect: [] as (() => void)[],
};

function chaosBus(id: string): ChaosBus {
  return {
    publish: (workspaceId, message) => {
      if (registry.outage) return Promise.resolve();
      // Deliver to every subscriber, including our own (the gateway room
      // filters own-instance messages out via `applyBroadcast`).
      for (const handler of registry.handlers.values()) handler(workspaceId, message);
      return Promise.resolve();
    },
    subscribe: (handler) => {
      registry.handlers.set(id, handler);
      return Promise.resolve();
    },
    onReconnect: (next) => {
      registry.onReconnect.push(next);
    },
    connected: () => !registry.outage,
    close: () => {
      registry.handlers.delete(id);
      return Promise.resolve();
    },
    outage: (on) => {
      registry.outage = on;
      if (!on) for (const handler of registry.onReconnect) handler();
    },
  };
}

interface TestRig {
  readonly app: FastifyInstance;
  readonly gateway: WorkspaceGateway;
  readonly repo: WorkspaceRepository;
  readonly port: number;
  readonly instanceId: string;
  close(): Promise<void>;
}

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
    roomIdleMs: 60_000,
    sweepIntervalMs: 30_000,
  });

  const rig: TestRig = {
    app,
    gateway,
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
  pg = await createTestDb('workspace-gateway-chaos');
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

afterEach(async () => {
  await Promise.all(rigs.map((rig) => rig.close()));
  rigs.length = 0;
  registry.handlers.clear();
  registry.onReconnect.length = 0;
  registry.outage = false;
});

describe('WorkspaceGateway — chaos: Redis outage + anti-entropy repair', () => {
  it('an edit published during an outage still reaches the peer after reconnect', async () => {
    const tickets = new MemoryWorkspaceTicketStore();
    const busA = chaosBus('rig-a');
    const busB = chaosBus('rig-b');
    const rigA = await startRig('rig-a', tickets, busA);
    const rigB = await startRig('rig-b', tickets, busB);

    const aliceId = await makeUser('alice-chaos@example.com');
    const bobId = await makeUser('bob-chaos@example.com');
    const workspace = await rigA.repo.create(aliceId, 'chaos');
    await rigA.repo.setMemberRole(workspace.id, bobId, 'editor');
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

    // Redis is down. Alice types. The DB accepts the write (that's the whole
    // point of the "durable before visible" argument); the bus drops the
    // broadcast on the floor.
    busA.outage(true);
    busB.outage(true);
    const aliceDoc = new Doc('alice');
    alice.send({
      t: 'file.update',
      fileId,
      mid: 1,
      update: aliceDoc.insert(0, 'hello'),
    });
    await alice.waitFor('file.ack');

    // Confirm the gap: without repair, Bob would sit here forever. Give it
    // 300ms — enough for any in-flight broadcast that shouldn't be here.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.received.some((m) => m.t === 'file.update')).toBe(false);

    // Redis comes back. The reconnect handler fires anti-entropy repair on
    // every loaded room; rig-b's room pulls the missed op from Postgres and
    // fans it out to Bob.
    busA.outage(false);
    busB.outage(false);

    const forBob = await bob.waitFor('file.update');
    expect(forBob.fileId).toBe(fileId);
    expect(forBob.update.inserts.length).toBeGreaterThan(0);

    alice.close();
    bob.close();
  }, 15_000);

  it('tree ops persisted during an outage catch up on reconnect', async () => {
    const tickets = new MemoryWorkspaceTicketStore();
    const busA = chaosBus('rig-a');
    const busB = chaosBus('rig-b');
    const rigA = await startRig('rig-a', tickets, busA);
    const rigB = await startRig('rig-b', tickets, busB);

    const aliceId = await makeUser('alice-chaos-tree@example.com');
    const bobId = await makeUser('bob-chaos-tree@example.com');
    const workspace = await rigA.repo.create(aliceId, 'chaos-tree');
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

    busA.outage(true);
    busB.outage(true);

    const newFile = randomUUID();
    alice.send({
      t: 'tree.update',
      mid: 1,
      ops: [
        {
          t: 'file.create',
          id: newFile,
          path: '/from-alice-during-outage.ts',
          language: null,
          lamport: 2,
          client: 'alice',
        },
      ],
    });
    await alice.waitFor('tree.ack');

    // Bob should not have seen it — the bus is down.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.received.some((m) => m.t === 'tree.update')).toBe(false);

    busA.outage(false);
    busB.outage(false);

    const bobTree = await bob.waitFor('tree.update');
    expect(bobTree.ops[0]?.t).toBe('file.create');

    alice.close();
    bob.close();
  }, 15_000);
});
