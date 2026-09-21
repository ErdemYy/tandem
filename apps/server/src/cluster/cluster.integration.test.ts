import { Doc } from '@tandem/crdt';
import {
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from '@tandem/protocol';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { buildApp, type App } from '../app.js';
import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { createLogger } from '../observability/logger.js';
import { RedisTicketStore } from '../ws/tickets.js';
import { redisBus, type ClusterBus, type DocumentBroadcast } from './bus.js';

/**
 * Several server instances, one document.
 *
 * There is no sticky routing, so two people editing together routinely land on
 * different servers. Everything here is about what happens then — and about what
 * happens when the channel between those servers stops working, which Redis pub/sub
 * makes a normal event rather than an exotic one.
 *
 * Real Postgres and real Redis. The interesting failures are in how those two behave,
 * and a stand-in for either would agree with whatever we implemented.
 */

const REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://localhost:6379/9';
const ORIGIN = 'http://localhost:5173';
const silent = createLogger('test', 'silent');

let pg: TestDb;
let apps: App[] = [];
let buses: ClusterBus[] = [];
let redisClients: Redis[] = [];
let counter = 0;

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function freshEmail(): string {
  counter += 1;
  return `cluster${String(counter)}@example.com`;
}

/**
 * A bus that can be cut.
 *
 * Wraps a real Redis bus and stops delivering while `cut` is true — which is exactly
 * what an instance experiences during a Redis outage or a partition: messages are
 * published, nothing arrives, and nothing is ever told that anything was lost.
 * `deploy/chaos.sh` does the same thing by stopping the container.
 */
function cuttableBus(inner: ClusterBus): ClusterBus & { cut: (value: boolean) => void } {
  let cut = false;
  return {
    cut: (value) => {
      cut = value;
    },
    publish: async (documentId, message) => {
      if (cut) return;
      await inner.publish(documentId, message);
    },
    subscribe: (handler) =>
      inner.subscribe((documentId, message: DocumentBroadcast) => {
        if (cut) return;
        handler(documentId, message);
      }),
    onReconnect: (handler) => inner.onReconnect(handler),
    connected: () => !cut && inner.connected(),
    close: () => inner.close(),
  };
}

interface Instance {
  readonly app: App;
  readonly port: number;
  readonly bus: ReturnType<typeof cuttableBus>;
}

async function startInstance(instanceId: string, repairIntervalMs = 300): Promise<Instance> {
  const inner = redisBus({ url: REDIS_URL });
  const bus = cuttableBus(inner);
  buses.push(bus);

  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  redisClients.push(redis);

  const app = buildApp({
    instanceId,
    db: pg.db,
    allowedOrigins: [ORIGIN],
    secureCookies: false,
    roomIdleMs: 60_000,
    repairIntervalMs,
    bus,
    tickets: new RedisTicketStore(redis),
    logger: silent,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  apps.push(app);

  const address = app.fastify.server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return { app, port: address.port, bus };
}

/** A logged-in client that can talk to any instance. */
class Client {
  readonly app: App;
  readonly email = freshEmail();
  #cookie = '';

  constructor(app: App) {
    this.app = app;
  }

  async call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<unknown> {
    const response = await this.app.fastify.inject({
      method,
      url,
      ...(body === undefined ? {} : { payload: body as object }),
      headers: { origin: ORIGIN, ...(this.#cookie === '' ? {} : { cookie: this.#cookie }) },
    });
    const setCookie = response.headers['set-cookie'];
    if (setCookie !== undefined) {
      const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      if (typeof first === 'string') this.#cookie = first.split(';')[0] ?? '';
    }
    return response.body === '' ? null : JSON.parse(response.body);
  }

  async register(): Promise<void> {
    await this.call('POST', '/auth/register', {
      email: this.email,
      password: 'a-long-enough-password',
      displayName: 'Cluster user',
    });
  }

  async ticketFor(docId: string): Promise<string> {
    const result = (await this.call('POST', '/ws-ticket', { docId })) as { ticket?: string };
    if (result.ticket === undefined) throw new Error('no ticket issued');
    return result.ticket;
  }
}

class Socket {
  readonly received: ServerMessage[] = [];
  readonly socketRef: WebSocket;
  readonly #ws: WebSocket;

  constructor(port: number) {
    this.#ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    this.socketRef = this.#ws;
    this.#ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessage(textOf(data));
      if (parsed.ok) this.received.push(parsed.value);
    });
    this.#ws.on('error', () => undefined);
  }

  async open(): Promise<this> {
    if (this.#ws.readyState !== WebSocket.OPEN) {
      await new Promise<void>((resolve, reject) => {
        this.#ws.once('open', resolve);
        this.#ws.once('error', reject);
      });
    }
    return this;
  }

  send(message: ClientMessage): void {
    this.#ws.send(encodeClientMessage(message));
  }

  join(clientId: string, docId: string, ticket: string): void {
    this.send({ t: 'join', v: PROTOCOL_VERSION, docId, clientId, sv: {}, ticket });
  }

  async waitFor<T extends ServerMessage['t']>(
    type: T,
    timeoutMs = 5000,
  ): Promise<Extract<ServerMessage, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((m): m is Extract<ServerMessage, { t: T }> => m.t === type);
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for "${type}"`);
  }

  close(): void {
    this.#ws.close();
  }
}

/** A replica driven by a socket: sends what it types, applies what arrives. */
class Peer {
  readonly socket: Socket;
  readonly doc: Doc;
  #mid = 0;
  #applied = 0;

  constructor(socket: Socket, clientId: string) {
    this.socket = socket;
    this.doc = new Doc(clientId);
  }

  type(at: number, text: string): void {
    this.socket.send({ t: 'update', mid: this.#mid, update: this.doc.insert(at, text) });
    this.#mid += 1;
  }

  /** Applies everything that has arrived since the last call. */
  drain(): void {
    for (const message of this.socket.received.slice(this.#applied)) {
      if (message.t === 'update' || message.t === 'sync') this.doc.applyUpdate(message.update);
    }
    this.#applied = this.socket.received.length;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition was never met');
}

beforeAll(async () => {
  pg = await createTestDb('cluster');
  // Fail early and clearly rather than having every test time out.
  const probe = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  try {
    await probe.connect();
    await probe.ping();
  } catch (error) {
    throw new Error(
      `could not reach Redis at ${REDIS_URL}. Start it with: docker compose up -d redis`,
      { cause: error },
    );
  } finally {
    await probe.quit().catch(() => undefined);
  }
}, 60_000);

afterEach(async () => {
  for (const app of apps) await app.close();
  for (const redis of redisClients) await redis.quit().catch(() => undefined);
  apps = [];
  buses = [];
  redisClients = [];
});

afterAll(async () => {
  await pg.drop();
});

describe('two instances, one document', () => {
  async function sharedDocument(): Promise<{
    alpha: Instance;
    beta: Instance;
    owner: Client;
    guest: Client;
    docId: string;
  }> {
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };

    const guest = new Client(beta.app);
    await guest.register();
    await owner.call('POST', `/docs/${created.id}/members`, {
      email: guest.email,
      role: 'editor',
    });

    return { alpha, beta, owner, guest, docId: created.id };
  }

  it('relays an edit from one instance to a client on another', async () => {
    const { alpha, beta, owner, guest, docId } = await sharedDocument();

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    const b = new Peer(await new Socket(beta.port).open(), 'bob');
    a.socket.join('alice', docId, await owner.ticketFor(docId));
    b.socket.join('bob', docId, await guest.ticketFor(docId));
    await a.socket.waitFor('sync');
    await b.socket.waitFor('sync');

    a.type(0, 'from alpha');

    await b.socket.waitFor('update');
    b.drain();
    expect(b.doc.toString()).toBe('from alpha');

    a.socket.close();
    b.socket.close();
  });

  it('does not deliver an instance its own broadcast twice', async () => {
    // Filtering on instance id is what stops that: the room has already applied,
    // written and fanned the update out before it reaches the bus.
    const { alpha, owner, docId } = await sharedDocument();

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    const watcher = new Peer(await new Socket(alpha.port).open(), 'watcher');
    a.socket.join('alice', docId, await owner.ticketFor(docId));
    watcher.socket.join('watcher', docId, await owner.ticketFor(docId));
    await a.socket.waitFor('sync');
    await watcher.socket.waitFor('sync');

    a.type(0, 'once');
    await watcher.socket.waitFor('update');
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(watcher.socket.received.filter((m) => m.t === 'update')).toHaveLength(1);
    watcher.drain();
    expect(watcher.doc.toString()).toBe('once');

    a.socket.close();
    watcher.socket.close();
  });

  it('converges when both sides edit at once', async () => {
    const { alpha, beta, owner, guest, docId } = await sharedDocument();

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    const b = new Peer(await new Socket(beta.port).open(), 'bob');
    a.socket.join('alice', docId, await owner.ticketFor(docId));
    b.socket.join('bob', docId, await guest.ticketFor(docId));
    await a.socket.waitFor('sync');
    await b.socket.waitFor('sync');

    for (let i = 0; i < 5; i += 1) {
      a.type(a.doc.length, `A${String(i)}`);
      b.type(0, `B${String(i)}`);
    }

    await waitUntil(() => {
      a.drain();
      b.drain();
      return a.doc.toString() === b.doc.toString() && a.doc.length === 20;
    });

    // And the two servers agree with the clients.
    const alphaRoom = alpha.app.gateway.room(docId);
    const betaRoom = beta.app.gateway.room(docId);
    expect(alphaRoom?.doc.toString()).toBe(a.doc.toString());
    expect(betaRoom?.doc.toString()).toBe(a.doc.toString());

    a.socket.close();
    b.socket.close();
  });

  it('writes each operation to the database exactly once', async () => {
    // Only the instance that took the edit from its client writes it. The other applies
    // it to memory, because writing it again would spend the document's counter on
    // operations that already have numbers.
    const { alpha, beta, owner, guest, docId } = await sharedDocument();

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    const b = new Peer(await new Socket(beta.port).open(), 'bob');
    a.socket.join('alice', docId, await owner.ticketFor(docId));
    b.socket.join('bob', docId, await guest.ticketFor(docId));
    await a.socket.waitFor('sync');
    await b.socket.waitFor('sync');

    a.type(0, 'hello');
    await b.socket.waitFor('update');
    await new Promise((resolve) => setTimeout(resolve, 400));

    const reloaded = await alpha.app.store.load(docId, 'auditor');
    expect(reloaded.doc.toString()).toBe('hello');
    // Five characters, one insert operation. A duplicate write would show up here.
    expect(reloaded.opsReplayed).toBe(1);

    a.socket.close();
    b.socket.close();
  });
});

describe('when the bus stops delivering', () => {
  it('recovers through anti-entropy and converges', async () => {
    // The Phase 5 Definition of Done. Redis pub/sub is at-most-once: a message
    // published during an outage is gone, and nothing will ever resend it. The only
    // thing that can repair the gap is re-reading the log — and that read is only sound
    // because counter order is commit order (ADR-0005).
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const guest = new Client(beta.app);
    await guest.register();
    await owner.call('POST', `/docs/${created.id}/members`, {
      email: guest.email,
      role: 'editor',
    });
    const docId = created.id;

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    const b = new Peer(await new Socket(beta.port).open(), 'bob');
    a.socket.join('alice', docId, await owner.ticketFor(docId));
    b.socket.join('bob', docId, await guest.ticketFor(docId));
    await a.socket.waitFor('sync');
    await b.socket.waitFor('sync');

    a.type(0, 'before the outage. ');
    await b.socket.waitFor('update');

    // The bus goes away. Both sides keep editing and hear nothing from each other.
    alpha.bus.cut(true);
    beta.bus.cut(true);
    a.type(a.doc.length, 'alpha kept typing. ');
    b.type(0, 'beta too. ');

    const alphaRoom = alpha.app.gateway.room(docId);
    const betaRoom = beta.app.gateway.room(docId);
    expect(alphaRoom).toBeDefined();
    expect(betaRoom).toBeDefined();

    // Each server ends up with the other's work *while the bus is still cut*. Reading
    // the log is the only path left, so this is anti-entropy and nothing else.
    await waitUntil(
      () =>
        (alphaRoom?.doc.toString().includes('beta too.') ?? false) &&
        (betaRoom?.doc.toString().includes('alpha kept typing.') ?? false),
      15_000,
    );
    expect(alphaRoom?.repairCount ?? 0).toBeGreaterThan(0);
    expect(betaRoom?.repairCount ?? 0).toBeGreaterThan(0);

    alpha.bus.cut(false);
    beta.bus.cut(false);

    await waitUntil(() => {
      a.drain();
      b.drain();
      return a.doc.toString() === b.doc.toString();
    }, 15_000);

    const merged = a.doc.toString();
    expect(merged).toContain('before the outage.');
    expect(merged).toContain('alpha kept typing.');
    expect(merged).toContain('beta too.');
    expect(alpha.app.gateway.room(docId)?.doc.toString()).toBe(merged);
    expect(beta.app.gateway.room(docId)?.doc.toString()).toBe(merged);

    a.socket.close();
    b.socket.close();
  }, 60_000);

  it('reports the bus as disconnected while it is down', async () => {
    const alpha = await startInstance('alpha');
    // The subscriber connects asynchronously, so "connected" is a state to wait for
    // rather than something true the instant the instance exists.
    await waitUntil(() => alpha.bus.connected());

    alpha.bus.cut(true);
    expect(alpha.bus.connected()).toBe(false);

    alpha.bus.cut(false);
    expect(alpha.bus.connected()).toBe(true);
  });
});

describe('presence across instances', () => {
  it('shows a cursor from somebody on another server', async () => {
    // Without this, two people on different instances see each other's edits but not
    // each other's carets — which looks like the feature is simply broken.
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const guest = new Client(beta.app);
    await guest.register();
    await owner.call('POST', `/docs/${created.id}/members`, {
      email: guest.email,
      role: 'editor',
    });

    const a = await new Socket(alpha.port).open();
    const b = await new Socket(beta.port).open();
    a.join('alice', created.id, await owner.ticketFor(created.id));
    b.join('bob', created.id, await guest.ticketFor(created.id));
    await a.waitFor('sync');
    await b.waitFor('sync');

    b.send({
      t: 'awareness',
      state: {
        user: { name: 'Bob', color: '#00aaff' },
        cursor: { anchor: { id: null, assoc: -1 }, head: { id: null, assoc: -1 } },
      },
    });

    await waitUntil(() =>
      a.received.some((m) => m.t === 'awareness' && Object.keys(m.peers).includes('bob')),
    );

    a.close();
    b.close();
  });

  it('removes a remote cursor when its owner disconnects', async () => {
    // Found by running the browser suite against the deployed cluster: the room dropped
    // the cursor locally and told nobody else, so a caret belonging to a closed tab sat
    // on everyone else's screen until the presence TTL expired half a minute later.
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const guest = new Client(beta.app);
    await guest.register();
    await owner.call('POST', `/docs/${created.id}/members`, {
      email: guest.email,
      role: 'editor',
    });

    const a = await new Socket(alpha.port).open();
    const b = await new Socket(beta.port).open();
    a.join('alice', created.id, await owner.ticketFor(created.id));
    b.join('bob', created.id, await guest.ticketFor(created.id));
    await a.waitFor('sync');
    await b.waitFor('sync');

    b.send({
      t: 'awareness',
      state: {
        user: { name: 'Bob', color: '#00aaff' },
        cursor: { anchor: { id: null, assoc: -1 }, head: { id: null, assoc: -1 } },
      },
    });
    await waitUntil(() =>
      a.received.some((m) => m.t === 'awareness' && Object.keys(m.peers).includes('bob')),
    );

    b.close();

    await waitUntil(() => {
      const last = [...a.received].reverse().find((m) => m.t === 'awareness');
      return last !== undefined && !Object.keys(last.peers).includes('bob');
    });

    a.close();
  });

  it('removes a remote cursor when its owner clears it', async () => {
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const guest = new Client(beta.app);
    await guest.register();
    await owner.call('POST', `/docs/${created.id}/members`, {
      email: guest.email,
      role: 'editor',
    });

    const a = await new Socket(alpha.port).open();
    const b = await new Socket(beta.port).open();
    a.join('alice', created.id, await owner.ticketFor(created.id));
    b.join('bob', created.id, await guest.ticketFor(created.id));
    await a.waitFor('sync');
    await b.waitFor('sync');

    const cursor = {
      user: { name: 'Bob', color: '#00aaff' },
      cursor: { anchor: { id: null, assoc: -1 as const }, head: { id: null, assoc: -1 as const } },
    };
    b.send({ t: 'awareness', state: cursor });
    await waitUntil(() =>
      a.received.some((m) => m.t === 'awareness' && Object.keys(m.peers).includes('bob')),
    );

    b.send({ t: 'awareness', state: null });
    await waitUntil(() => {
      const last = [...a.received].reverse().find((m) => m.t === 'awareness');
      return last !== undefined && Object.keys(last.peers).length === 0;
    });

    a.close();
    b.close();
  });
});

describe('tickets across instances', () => {
  it('redeems a ticket issued by another instance', async () => {
    // Without a shared ticket store this is the normal case behind a load balancer, and
    // it fails: the socket lands on a different instance from the one that issued the
    // ticket, and every such connection is refused.
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const ticket = await owner.ticketFor(created.id);

    const socket = await new Socket(beta.port).open();
    socket.join('alice', created.id, ticket);

    await expect(socket.waitFor('sync')).resolves.toMatchObject({ role: 'owner' });
    socket.close();
  });

  it('still spends a ticket exactly once across instances', async () => {
    const alpha = await startInstance('alpha');
    const beta = await startInstance('beta');

    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };
    const ticket = await owner.ticketFor(created.id);

    const first = await new Socket(alpha.port).open();
    first.join('alice', created.id, ticket);
    await first.waitFor('sync');

    const second = await new Socket(beta.port).open();
    second.join('alice-2', created.id, ticket);
    await expect(second.waitFor('error')).resolves.toMatchObject({ code: 'forbidden' });

    first.close();
    second.close();
  });
});

describe('graceful shutdown', () => {
  it('tells clients why it is closing, and keeps their edits', async () => {
    const alpha = await startInstance('alpha');
    const owner = new Client(alpha.app);
    await owner.register();
    const created = (await owner.call('POST', '/docs', {})) as { id: string };

    const a = new Peer(await new Socket(alpha.port).open(), 'alice');
    a.socket.join('alice', created.id, await owner.ticketFor(created.id));
    await a.socket.waitFor('sync');

    let closeCode = 0;
    a.socket.socketRef.on('close', (code) => {
      closeCode = code;
    });

    // Typed and immediately shut down: the edit is inside the flush window.
    a.type(0, 'accepted a millisecond before SIGTERM');
    await alpha.app.close();
    apps = apps.filter((app) => app !== alpha.app);

    await waitUntil(() => closeCode !== 0);
    // 4503, not 1006: the client can tell a deliberate shutdown from a broken pipe and
    // reconnect with backoff instead of treating it as an error.
    expect(closeCode).toBe(4503);

    const reloaded = await alpha.app.store.load(created.id, 'auditor');
    expect(reloaded.doc.toString()).toBe('accepted a millisecond before SIGTERM');
  });
});
