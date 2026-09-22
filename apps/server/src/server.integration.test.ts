import { Doc, SequenceDoc } from '@tandem/crdt';
import {
  CLOSE_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from '@tandem/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { buildApp, type App } from './app.js';
import { createTestDb, type TestDb } from './db/pg.testkit.js';

/**
 * The whole server, against a real PostgreSQL and real sockets.
 *
 * This is where the Phase 3 Definition of Done is proved: a restart does not lose a
 * document, a viewer cannot edit, and nobody can speak as another user's replica. Each
 * of those is a claim about the system rather than about a function, so each is tested
 * against the system.
 */

const ORIGIN = 'http://localhost:5173';

let pg: TestDb;
let apps: App[] = [];

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

async function startServer(): Promise<App> {
  const app = buildApp({
    instanceId: `test-${String(apps.length)}`,
    db: pg.db,
    allowedOrigins: [ORIGIN],
    secureCookies: false,
    roomIdleMs: 50,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  apps.push(app);
  return app;
}

function portOf(app: App): number {
  const address = app.fastify.server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

/** A logged-in client: carries its cookie and knows how to call the API. */
class Client {
  readonly app: App;
  readonly email: string;
  #cookie = '';

  constructor(app: App, email: string) {
    this.app = app;
    this.email = email;
  }

  async call(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown }> {
    const response = await this.app.fastify.inject({
      method,
      url,
      ...(body === undefined ? {} : { payload: body as object }),
      headers: {
        origin: ORIGIN,
        ...(this.#cookie === '' ? {} : { cookie: this.#cookie }),
        ...headers,
      },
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

  async register(displayName: string): Promise<void> {
    const result = await this.call('POST', '/auth/register', {
      email: this.email,
      password: 'a-long-enough-password',
      displayName,
    });
    if (result.status !== 201) throw new Error(`register failed: ${JSON.stringify(result.json)}`);
  }

  async createDocument(title = 'Notes'): Promise<string> {
    const created = await this.call('POST', '/docs', { title });
    return (created.json as { id: string }).id;
  }

  async ticketFor(docId: string): Promise<string> {
    const result = await this.call('POST', '/ws-ticket', { docId });
    const ticket = (result.json as { ticket?: string }).ticket;
    if (ticket === undefined) throw new Error(`no ticket: ${JSON.stringify(result.json)}`);
    return ticket;
  }
}

/** Retries an assertion until it holds, for state that settles asynchronously. */
async function expectEventually(check: () => void, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error: unknown) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** A WebSocket client that records what the server sent and why it closed. */
class Socket {
  readonly received: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly #ws: WebSocket;

  constructor(port: number) {
    this.#ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    this.#ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessage(textOf(data));
      if (parsed.ok) this.received.push(parsed.value);
    });
    this.#ws.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    this.#ws.on('error', () => {
      /* a server-side close surfaces here; `closed` carries the verdict */
    });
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

  /** Bypasses the schema, so a frame the protocol could never produce can be sent. */
  sendRaw(payload: string): void {
    this.#ws.send(payload);
  }

  join(clientId: string, docId: string, ticket: string): void {
    this.send({ t: 'join', v: PROTOCOL_VERSION, docId, clientId, sv: {}, ticket });
  }

  async waitFor<T extends ServerMessage['t']>(
    type: T,
    timeoutMs = 4000,
  ): Promise<Extract<ServerMessage, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((m): m is Extract<ServerMessage, { t: T }> => m.t === type);
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for "${type}"; got ${JSON.stringify(this.received)}`);
  }

  async waitForClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.closed !== null) return this.closed;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for the connection to close');
  }

  close(): void {
    this.#ws.close();
  }
}

let counter = 0;
function freshEmail(): string {
  counter += 1;
  return `user${String(counter)}@example.com`;
}

beforeAll(async () => {
  pg = await createTestDb('server');
}, 60_000);

afterEach(async () => {
  for (const app of apps) await app.close();
  apps = [];
});

afterAll(async () => {
  await pg.drop();
});

describe('accounts', () => {
  it('registers, identifies and logs out', async () => {
    const app = await startServer();
    const client = new Client(app, freshEmail());
    await client.register('Alice');

    const me = await client.call('GET', '/me');
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ displayName: 'Alice' });

    await client.call('POST', '/auth/logout');
    expect((await client.call('GET', '/me')).status).toBe(401);
  });

  it('logs back in with the right password and refuses the wrong one', async () => {
    const app = await startServer();
    const email = freshEmail();
    const client = new Client(app, email);
    await client.register('Alice');
    await client.call('POST', '/auth/logout');

    const wrong = await client.call('POST', '/auth/login', { email, password: 'not-the-password' });
    expect(wrong.status).toBe(401);

    const right = await client.call('POST', '/auth/login', {
      email,
      password: 'a-long-enough-password',
    });
    expect(right.status).toBe(200);
    expect((await client.call('GET', '/me')).status).toBe(200);
  });

  it('gives the same answer for a wrong password and an unknown account', async () => {
    // Different answers here are a free account-enumeration oracle.
    const app = await startServer();
    const client = new Client(app, freshEmail());
    await client.register('Alice');

    const unknown = await client.call('POST', '/auth/login', {
      email: 'nobody@example.com',
      password: 'a-long-enough-password',
    });
    const wrong = await client.call('POST', '/auth/login', {
      email: client.email,
      password: 'wrong-password-here',
    });

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.json).toEqual(wrong.json);
  });

  it('refuses a duplicate registration', async () => {
    const app = await startServer();
    const email = freshEmail();
    await new Client(app, email).register('Alice');

    const second = new Client(app, email);
    const result = await second.call('POST', '/auth/register', {
      email,
      password: 'a-long-enough-password',
      displayName: 'Impostor',
    });
    expect(result.status).toBe(409);
  });

  it('treats email addresses case-insensitively', async () => {
    const app = await startServer();
    const email = freshEmail();
    await new Client(app, email).register('Alice');

    const shouting = new Client(app, email.toUpperCase());
    const result = await shouting.call('POST', '/auth/register', {
      email: email.toUpperCase(),
      password: 'a-long-enough-password',
      displayName: 'Also Alice',
    });
    expect(result.status).toBe(409);
  });

  it('rejects a state-changing request from another origin', async () => {
    const app = await startServer();
    const client = new Client(app, freshEmail());
    const result = await client.call(
      'POST',
      '/auth/register',
      { email: client.email, password: 'a-long-enough-password', displayName: 'A' },
      { origin: 'https://evil.example' },
    );
    expect(result.status).toBe(403);
  });
});

describe('documents and roles', () => {
  async function owner(app: App): Promise<{ client: Client; docId: string }> {
    const client = new Client(app, freshEmail());
    await client.register('Owner');
    const created = await client.call('POST', '/docs', { title: 'Notes' });
    return { client, docId: (created.json as { id: string }).id };
  }

  it('creates a document and lists it for its owner', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);

    const list = await client.call('GET', '/docs');
    expect(list.json).toMatchObject([{ id: docId, title: 'Notes', role: 'owner' }]);
  });

  it('hides a document from someone with no access', async () => {
    const app = await startServer();
    const { docId } = await owner(app);
    const stranger = new Client(app, freshEmail());
    await stranger.register('Stranger');

    // 404 rather than 403: confirming the id exists is the only thing a guesser wants.
    expect((await stranger.call('GET', `/docs/${docId}`)).status).toBe(404);
    expect((await stranger.call('POST', '/ws-ticket', { docId })).status).toBe(404);
  });

  it('shares by email and honours the granted role', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);
    const reader = new Client(app, freshEmail());
    await reader.register('Reader');

    await client.call('POST', `/docs/${docId}/members`, { email: reader.email, role: 'viewer' });

    const seen = await reader.call('GET', `/docs/${docId}`);
    expect(seen.json).toMatchObject({ role: 'viewer' });
    // A viewer may not rename, and the server says so rather than relying on the UI.
    expect((await reader.call('PATCH', `/docs/${docId}`, { title: 'Hijacked' })).status).toBe(403);
  });

  it('grants access through a share link', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);
    const guest = new Client(app, freshEmail());
    await guest.register('Guest');

    const link = await client.call('POST', `/docs/${docId}/share-links`, { role: 'editor' });
    const token = (link.json as { token: string }).token;

    const accepted = await guest.call('POST', `/share/${token}/accept`);
    expect(accepted.json).toMatchObject({ documentId: docId, role: 'editor' });
    expect((await guest.call('GET', `/docs/${docId}`)).json).toMatchObject({ role: 'editor' });
  });

  it('never downgrades an existing role through a share link', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);

    const link = await client.call('POST', `/docs/${docId}/share-links`, { role: 'viewer' });
    const token = (link.json as { token: string }).token;
    // The owner following their own viewer link must not demote themselves.
    const accepted = await client.call('POST', `/share/${token}/accept`);
    expect(accepted.json).toMatchObject({ role: 'owner' });
  });

  it('refuses an expired share link', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);
    const guest = new Client(app, freshEmail());
    await guest.register('Guest');

    const link = await client.call('POST', `/docs/${docId}/share-links`, {
      role: 'editor',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const token = (link.json as { token: string }).token;
    expect((await guest.call('POST', `/share/${token}/accept`)).status).toBe(404);
  });

  it('lets only the owner delete', async () => {
    const app = await startServer();
    const { client, docId } = await owner(app);
    const editor = new Client(app, freshEmail());
    await editor.register('Editor');
    await client.call('POST', `/docs/${docId}/members`, { email: editor.email, role: 'editor' });

    expect((await editor.call('DELETE', `/docs/${docId}`)).status).toBe(403);
    expect((await client.call('DELETE', `/docs/${docId}`)).status).toBe(204);
    // A deleted document disappears from everyone's list, including the owner's.
    expect((await client.call('GET', '/docs')).json).toEqual([]);
  });

  it('requires authentication for every document route', async () => {
    const app = await startServer();
    const anonymous = new Client(app, 'nobody@example.com');
    expect((await anonymous.call('GET', '/docs')).status).toBe(401);
    expect((await anonymous.call('POST', '/docs', { title: 'x' })).status).toBe(401);
    expect(
      (await anonymous.call('POST', '/ws-ticket', { docId: crypto.randomUUID() })).status,
    ).toBe(401);
  });
});

describe('editing over a socket', () => {
  async function ownerWithDoc(app: App): Promise<{ client: Client; docId: string }> {
    const client = new Client(app, freshEmail());
    await client.register('Owner');
    const created = await client.call('POST', '/docs', {});
    return { client, docId: (created.json as { id: string }).id };
  }

  it('refuses a join without a valid ticket', async () => {
    const app = await startServer();
    const { docId } = await ownerWithDoc(app);
    const socket = await new Socket(portOf(app)).open();

    socket.join('alice', docId, 'a-forged-ticket-value');
    expect((await socket.waitForClose()).code).toBe(CLOSE_CODES.forbidden);
  });

  it('spends a ticket on first use', async () => {
    const app = await startServer();
    const { client, docId } = await ownerWithDoc(app);
    const ticket = await client.ticketFor(docId);

    const first = await new Socket(portOf(app)).open();
    first.join('alice', docId, ticket);
    await first.waitFor('sync');

    const second = await new Socket(portOf(app)).open();
    second.join('alice-2', docId, ticket);
    expect((await second.waitForClose()).code).toBe(CLOSE_CODES.forbidden);
    first.close();
  });

  it('rejects a viewer’s update and leaves the document unchanged', async () => {
    const app = await startServer();
    const { client, docId } = await ownerWithDoc(app);
    const reader = new Client(app, freshEmail());
    await reader.register('Reader');
    await client.call('POST', `/docs/${docId}/members`, { email: reader.email, role: 'viewer' });

    const socket = await new Socket(portOf(app)).open();
    socket.join('reader-replica', docId, await reader.ticketFor(docId));
    expect((await socket.waitFor('sync')).role).toBe('viewer');

    const doc = new Doc('reader-replica');
    socket.send({ t: 'update', mid: 0, update: doc.insert(0, 'not allowed') });

    expect((await socket.waitForClose()).code).toBe(CLOSE_CODES.forbidden);
    expect(app.gateway.room(docId)?.doc.toString()).toBe('');
  });

  it('rejects a join using another user’s replica id', async () => {
    const app = await startServer();
    const { client, docId } = await ownerWithDoc(app);
    const other = new Client(app, freshEmail());
    await other.register('Other');
    await client.call('POST', `/docs/${docId}/members`, { email: other.email, role: 'editor' });

    const first = await new Socket(portOf(app)).open();
    first.join('contested-replica', docId, await client.ticketFor(docId));
    await first.waitFor('sync');

    const impostor = await new Socket(portOf(app)).open();
    impostor.join('contested-replica', docId, await other.ticketFor(docId));

    expect((await impostor.waitForClose()).code).toBe(CLOSE_CODES.forbidden);
    first.close();
  });

  it('relays edits between two editors', async () => {
    const app = await startServer();
    const { client, docId } = await ownerWithDoc(app);
    const editor = new Client(app, freshEmail());
    await editor.register('Editor');
    await client.call('POST', `/docs/${docId}/members`, { email: editor.email, role: 'editor' });

    const alice = await new Socket(portOf(app)).open();
    const bob = await new Socket(portOf(app)).open();
    alice.join('alice', docId, await client.ticketFor(docId));
    bob.join('bob', docId, await editor.ticketFor(docId));
    await alice.waitFor('sync');
    await bob.waitFor('sync');

    const doc = new Doc('alice');
    alice.send({ t: 'update', mid: 0, update: doc.insert(0, 'over the wire') });

    const forwarded = await bob.waitFor('update');
    const replica = new Doc('bob');
    replica.applyUpdate(forwarded.update);
    expect(replica.toString()).toBe('over the wire');
    await alice.waitFor('ack');

    alice.close();
    bob.close();
  });
});

describe('abuse limits, over a real socket', () => {
  it('closes a connection that sends a frame larger than the limit', async () => {
    // The `ws` server refuses this before a byte reaches application code, which is the
    // whole point — an oversized frame must never be buffered into a string just so it
    // can be rejected. Tested here rather than against the connection state machine,
    // because the connection never sees it.
    const app = await startServer();
    const socket = await new Socket(portOf(app)).open();

    socket.sendRaw('x'.repeat(LIMITS.maxMessageBytes + 1));

    const closed = await socket.waitForClose();
    expect(closed.code).toBe(1009); // RFC 6455: message too big
  });
});

describe('comments', () => {
  const anchor = (seq: number) => ({
    start: { id: { client: 'alice', seq }, assoc: -1 as const },
    end: { id: { client: 'alice', seq: seq + 4 }, assoc: -1 as const },
  });

  async function shared(app: App) {
    const owner = new Client(app, freshEmail());
    await owner.register('Owner');
    const docId = await owner.createDocument();

    const guest = new Client(app, freshEmail());
    await guest.register('Guest');
    return { owner, guest, docId };
  }

  it('stores a comment against a range and reads it back with its author', async () => {
    const app = await startServer();
    const { owner, docId } = await shared(app);

    const created = await owner.call('POST', `/docs/${docId}/comments`, {
      body: 'this sentence is doing too much',
      anchor: anchor(10),
      quoted: 'doing too much',
    });
    expect(created.status).toBe(201);

    const listed = await owner.call('GET', `/docs/${docId}/comments`);
    expect(listed.json).toMatchObject([
      {
        body: 'this sentence is doing too much',
        quoted: 'doing too much',
        resolved: false,
        authorName: 'Owner',
        anchor: anchor(10),
      },
    ]);
  });

  it('lets a viewer comment, because commenting is not editing', async () => {
    const app = await startServer();
    const { owner, guest, docId } = await shared(app);
    await owner.call('POST', `/docs/${docId}/members`, { email: guest.email, role: 'viewer' });

    const created = await guest.call('POST', `/docs/${docId}/comments`, {
      body: 'a reader has thoughts',
      anchor: anchor(0),
      quoted: 'hello',
    });

    expect(created.status).toBe(201);
    expect((await owner.call('GET', `/docs/${docId}/comments`)).json).toMatchObject([
      { authorName: 'Guest' },
    ]);
  });

  it('hides comments from someone with no access to the document', async () => {
    const app = await startServer();
    const { owner, guest, docId } = await shared(app);
    await owner.call('POST', `/docs/${docId}/comments`, {
      body: 'private',
      anchor: anchor(0),
      quoted: 'x',
    });

    // 404 rather than 403: telling them it exists would confirm the id.
    expect((await guest.call('GET', `/docs/${docId}/comments`)).status).toBe(404);
    expect(
      (
        await guest.call('POST', `/docs/${docId}/comments`, {
          body: 'nope',
          anchor: anchor(0),
          quoted: 'x',
        })
      ).status,
    ).toBe(404);
  });

  it('resolves and unresolves without deleting anything', async () => {
    const app = await startServer();
    const { owner, guest, docId } = await shared(app);
    await owner.call('POST', `/docs/${docId}/members`, { email: guest.email, role: 'editor' });

    const created = await owner.call('POST', `/docs/${docId}/comments`, {
      body: 'thoughts',
      anchor: anchor(0),
      quoted: 'x',
    });
    const commentId = (created.json as { id: string }).id;

    expect(
      (await guest.call('PATCH', `/docs/${docId}/comments/${commentId}`, { resolved: true }))
        .status,
    ).toBe(200);
    expect((await owner.call('GET', `/docs/${docId}/comments`)).json).toMatchObject([
      { resolved: true, body: 'thoughts' },
    ]);

    await guest.call('PATCH', `/docs/${docId}/comments/${commentId}`, { resolved: false });
    expect((await owner.call('GET', `/docs/${docId}/comments`)).json).toMatchObject([
      { resolved: false },
    ]);
  });

  it('lets only the author or the owner delete a comment', async () => {
    const app = await startServer();
    const { owner, guest, docId } = await shared(app);
    await owner.call('POST', `/docs/${docId}/members`, { email: guest.email, role: 'editor' });

    const third = new Client(app, freshEmail());
    await third.register('Third');
    await owner.call('POST', `/docs/${docId}/members`, { email: third.email, role: 'editor' });

    const created = await guest.call('POST', `/docs/${docId}/comments`, {
      body: "the guest's words",
      anchor: anchor(0),
      quoted: 'x',
    });
    const commentId = (created.json as { id: string }).id;

    // Another editor may edit the text all day and still not remove somebody's comment.
    expect((await third.call('DELETE', `/docs/${docId}/comments/${commentId}`)).status).toBe(404);
    expect((await owner.call('GET', `/docs/${docId}/comments`)).json).toHaveLength(1);

    expect((await guest.call('DELETE', `/docs/${docId}/comments/${commentId}`)).status).toBe(200);
    expect((await owner.call('GET', `/docs/${docId}/comments`)).json).toHaveLength(0);
  });

  it('refuses a comment with no body or an anchor it cannot parse', async () => {
    const app = await startServer();
    const { owner, docId } = await shared(app);

    for (const payload of [
      { body: '', anchor: anchor(0), quoted: 'x' },
      { body: 'fine', anchor: { start: { id: 'wrong' }, end: anchor(0).end }, quoted: 'x' },
      { body: 'fine', quoted: 'x' },
    ]) {
      expect((await owner.call('POST', `/docs/${docId}/comments`, payload)).status).toBe(400);
    }
  });
});

describe('tombstone collection', () => {
  it('frees deleted characters once every replica has them, and keeps the text', async () => {
    const app = await startServer();
    const client = new Client(app, freshEmail());
    await client.register('Alice');
    const docId = await client.createDocument();

    const socket = await new Socket(portOf(app)).open();
    socket.join('alice', docId, await client.ticketFor(docId));
    await socket.waitFor('sync');

    const doc = new SequenceDoc('alice');
    socket.send({ t: 'update', mid: 1, update: doc.insert(0, 'hello cruel world') });
    socket.send({ t: 'update', mid: 2, update: doc.delete(5, 6) });

    // Waited for by watching the room rather than by counting acks: `waitFor` returns
    // the first message of a kind it has already seen, so a second `waitFor('ack')`
    // answers with the first one and proves nothing.
    const room = app.gateway.room(docId)!;
    await expectEventually(() => {
      expect(room.doc.toString()).toBe('hello world');
    });
    expect(room.doc.deletedCount).toBe(6);

    // The frontier comes from what replicas report, so nothing is collectable until this
    // one says what it holds. That is the whole safety condition, and it is why the ping
    // carries a version vector at all.
    socket.send({ t: 'ping', sv: doc.versionVector() });
    await socket.waitFor('pong');

    const freed = await app.gateway.collectAll();

    expect(freed).toBe(6);
    expect(room.doc.deletedCount).toBe(0);
    expect(room.doc.toString()).toBe('hello world');
    socket.close();
  });

  it('collects nothing while a replica has not said what it holds', async () => {
    // A second replica exists and has reported nothing, so the minimum is zero and every
    // character is still somebody's business.
    const app = await startServer();
    const client = new Client(app, freshEmail());
    await client.register('Alice');
    const docId = await client.createDocument();

    const first = await new Socket(portOf(app)).open();
    first.join('alice', docId, await client.ticketFor(docId));
    await first.waitFor('sync');

    const doc = new SequenceDoc('alice');
    first.send({ t: 'update', mid: 1, update: doc.insert(0, 'abcdef') });
    first.send({ t: 'update', mid: 2, update: doc.delete(0, 6) });
    await expectEventually(() => {
      expect(app.gateway.room(docId)?.doc.deletedCount).toBe(6);
    });
    first.send({ t: 'ping', sv: doc.versionVector() });
    await first.waitFor('pong');

    // A second tab, which claims its replica id but reports an empty vector.
    const second = await new Socket(portOf(app)).open();
    second.join('bob-tab', docId, await client.ticketFor(docId));
    await second.waitFor('sync');

    const freed = await app.gateway.collectAll();

    expect(freed).toBe(0);
    expect(app.gateway.room(docId)!.doc.deletedCount).toBe(6);
    first.close();
    second.close();
  });
});

describe('versions', () => {
  async function documentWithText(app: App, text: string) {
    const client = new Client(app, freshEmail());
    await client.register('Owner');
    const created = await client.call('POST', '/docs', {});
    const docId = (created.json as { id: string }).id;

    const socket = await new Socket(portOf(app)).open();
    socket.join('alice', docId, await client.ticketFor(docId));
    await socket.waitFor('sync');
    const doc = new Doc('alice');
    socket.send({ t: 'update', mid: 0, update: doc.insert(0, text) });
    await socket.waitFor('ack');
    return { client, docId, socket, doc };
  }

  it('saves a labelled version of the server’s own text', async () => {
    // Taken from the server's replica, not from text the client posts. Otherwise a
    // client could save a "version" of something that was never in the document.
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'the saved text');

    const saved = await client.call('POST', `/docs/${docId}/versions`, { label: 'v1' });
    expect(saved.status).toBe(201);
    expect(saved.json).toMatchObject({ created: true });

    const list = (await client.call('GET', `/docs/${docId}/versions`)).json as {
      id: string;
      label: string | null;
    }[];
    expect(list).toHaveLength(1);
    expect(list[0]?.label).toBe('v1');

    const version = await client.call('GET', `/docs/${docId}/versions/${list[0]!.id}`);
    expect(version.json).toMatchObject({ text: 'the saved text', label: 'v1' });
    socket.close();
  });

  it('declines an automatic version taken too soon after the last one', async () => {
    // Every client asks; only the first one after the interval should succeed. The
    // check is on the server because the client that happens to ask is arbitrary.
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'text');

    expect((await client.call('POST', `/docs/${docId}/versions`, {})).json).toMatchObject({
      created: true,
    });
    expect((await client.call('POST', `/docs/${docId}/versions`, {})).json).toMatchObject({
      created: false,
    });
    socket.close();
  });

  it('always saves a labelled version, however recent the last one', async () => {
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'text');

    await client.call('POST', `/docs/${docId}/versions`, { label: 'first' });
    const second = await client.call('POST', `/docs/${docId}/versions`, { label: 'second' });

    expect(second.json).toMatchObject({ created: true });
    expect((await client.call('GET', `/docs/${docId}/versions`)).json).toHaveLength(2);
    socket.close();
  });

  it('refuses a version from a viewer, and shows one to them', async () => {
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'read only');
    const reader = new Client(app, freshEmail());
    await reader.register('Reader');
    await client.call('POST', `/docs/${docId}/members`, { email: reader.email, role: 'viewer' });
    await client.call('POST', `/docs/${docId}/versions`, { label: 'v1' });

    expect((await reader.call('POST', `/docs/${docId}/versions`, { label: 'no' })).status).toBe(
      403,
    );
    expect((await reader.call('GET', `/docs/${docId}/versions`)).json).toHaveLength(1);
    socket.close();
  });

  it('hides versions from someone with no access to the document', async () => {
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'private');
    await client.call('POST', `/docs/${docId}/versions`, { label: 'v1' });

    const stranger = new Client(app, freshEmail());
    await stranger.register('Stranger');
    expect((await stranger.call('GET', `/docs/${docId}/versions`)).status).toBe(404);
    socket.close();
  });

  it('reads the text from storage when the document is not open', async () => {
    const app = await startServer();
    const { client, docId, socket } = await documentWithText(app, 'closed but stored');
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await app.gateway.sweepIdleRooms(Date.now() + 60_000);
    expect(app.gateway.room(docId)).toBeUndefined();

    const saved = await client.call('POST', `/docs/${docId}/versions`, { label: 'from disk' });
    expect(saved.status).toBe(201);

    const list = (await client.call('GET', `/docs/${docId}/versions`)).json as { id: string }[];
    const version = await client.call('GET', `/docs/${docId}/versions/${list[0]!.id}`);
    expect(version.json).toMatchObject({ text: 'closed but stored' });
  });
});

describe('durability', () => {
  it('still has the document after the server restarts', async () => {
    // The Phase 3 Definition of Done. Everything else in this phase exists to make this
    // sentence true.
    const first = await startServer();
    const client = new Client(first, freshEmail());
    await client.register('Owner');
    const created = await client.call('POST', '/docs', { title: 'Survivor' });
    const docId = (created.json as { id: string }).id;

    const socket = await new Socket(portOf(first)).open();
    socket.join('alice', docId, await client.ticketFor(docId));
    await socket.waitFor('sync');

    const doc = new Doc('alice');
    socket.send({ t: 'update', mid: 0, update: doc.insert(0, 'written before the restart') });
    // The ack is the promise that it is durable, so waiting for it is the whole point.
    await socket.waitFor('ack');
    socket.close();

    for (const app of apps) await app.close();
    apps = [];

    const second = await startServer();
    const reconnected = new Client(second, client.email);
    await reconnected.call('POST', '/auth/login', {
      email: client.email,
      password: 'a-long-enough-password',
    });
    const resumed = await new Socket(portOf(second)).open();
    resumed.join('alice', docId, await reconnected.ticketFor(docId));

    const sync = await resumed.waitFor('sync');
    const replica = new Doc('reader');
    replica.applyUpdate(sync.update);
    expect(replica.toString()).toBe('written before the restart');
    resumed.close();
  });

  it('keeps a deletion across a restart', async () => {
    const first = await startServer();
    const client = new Client(first, freshEmail());
    await client.register('Owner');
    const created = await client.call('POST', '/docs', {});
    const docId = (created.json as { id: string }).id;

    const socket = await new Socket(portOf(first)).open();
    socket.join('alice', docId, await client.ticketFor(docId));
    await socket.waitFor('sync');

    const doc = new Doc('alice');
    socket.send({ t: 'update', mid: 0, update: doc.insert(0, 'hello world') });
    await socket.waitFor('ack');
    socket.send({ t: 'update', mid: 1, update: doc.delete(5, 6) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    socket.close();

    for (const app of apps) await app.close();
    apps = [];

    const second = await startServer();
    const again = new Client(second, client.email);
    await again.call('POST', '/auth/login', {
      email: client.email,
      password: 'a-long-enough-password',
    });
    const resumed = await new Socket(portOf(second)).open();
    resumed.join('alice-2', docId, await again.ticketFor(docId));

    const sync = await resumed.waitFor('sync');
    const replica = new Doc('reader');
    replica.applyUpdate(sync.update);
    // A tombstone that did not survive would resurrect the deleted text.
    expect(replica.toString()).toBe('hello');
    resumed.close();
  });
});
