import { Doc } from '@tandem/crdt';
import {
  PROTOCOL_VERSION_V2,
  encodeClientMessageV2,
  parseServerMessageV2,
  type ServerMessageV2,
} from '@tandem/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { buildApp, type App } from './app.js';
import { createTestDb, type TestDb } from './db/pg.testkit.js';
import type { WorkspaceVersionSnapshot } from './db/schema.js';

/**
 * The v2 workspace path through `buildApp`.
 *
 * The individual pieces — repository, room, connection, gateway, HTTP routes —
 * already have their own suites. This test proves that when `buildApp` wires
 * them together with the docs code they coexist correctly: the workspace HTTP
 * surface answers on the same Fastify instance, the socket handshake works on
 * `/ws2` alongside `/ws`, and the version-taker reads live text from the room
 * the socket is holding rather than falling back to an empty snapshot.
 */

const ORIGIN = 'http://localhost:5173';

let pg: TestDb;
const apps: App[] = [];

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
    roomIdleMs: 100,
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
  ): Promise<{ status: number; json: unknown }> {
    const response = await this.app.fastify.inject({
      method,
      url,
      ...(body === undefined ? {} : { payload: body as object }),
      headers: {
        origin: ORIGIN,
        ...(this.#cookie === '' ? {} : { cookie: this.#cookie }),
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

  async createWorkspace(title = 'ws'): Promise<string> {
    const result = await this.call('POST', '/workspaces', { title });
    return (result.json as { id: string }).id;
  }

  async ticketFor(workspaceId: string): Promise<string> {
    const result = await this.call('POST', '/ws-ticket-workspace', { workspaceId });
    const ticket = (result.json as { ticket?: string }).ticket;
    if (ticket === undefined) throw new Error(`no ticket: ${JSON.stringify(result.json)}`);
    return ticket;
  }
}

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
    this.#ws.on('error', () => {
      /* server-side close surfaces here; `closed` carries the verdict */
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
}

let counter = 0;
function freshEmail(): string {
  counter += 1;
  return `ws-user-${String(counter)}@example.com`;
}

beforeAll(async () => {
  pg = await createTestDb('server-workspaces');
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

afterEach(async () => {
  while (apps.length > 0) {
    const app = apps.pop();
    if (app !== undefined) await app.close();
  }
});

describe('buildApp — v2 workspace surface', () => {
  it('exposes /workspaces alongside /docs on the same instance', async () => {
    const app = await startServer();
    const alice = new Client(app, freshEmail());
    await alice.register('Alice');

    // v1 still answers.
    const doc = await alice.call('POST', '/docs', { title: 'legacy' });
    expect(doc.status).toBe(201);

    // v2 answers too.
    const ws = await alice.call('POST', '/workspaces', { title: 'modern' });
    expect(ws.status).toBe(201);
    expect((ws.json as { role: string }).role).toBe('owner');
  });

  it('joins /ws2, sends an update, then a POST /versions captures the live text', async () => {
    // This is the version-taker's promise end-to-end: what the client typed
    // becomes what the saved snapshot holds, because the closure reads from
    // the room the socket is holding.
    const app = await startServer();
    const alice = new Client(app, freshEmail());
    await alice.register('Alice');
    const workspaceId = await alice.createWorkspace('editable');
    const ticket = await alice.ticketFor(workspaceId);

    // Create one file through the repository so the WS handshake has something
    // to load. The room replays the tree op log on load.
    const fileId = 'file-hello';
    await app.workspaceRepository.applyTreeOps(workspaceId, 'seed', [
      {
        t: 'file.create',
        id: fileId,
        path: '/hello.ts',
        language: 'typescript',
        lamport: 1,
        client: 'seed',
      },
    ]);

    const ws = new WsClient(portOf(app));
    await ws.ready();
    ws.send({
      t: 'workspace.join',
      v: PROTOCOL_VERSION_V2,
      workspaceId,
      clientId: 'alice-tab',
      sv: {},
      openFileIds: [fileId],
      ticket,
    });
    await ws.waitFor('workspace.sync');
    await ws.waitFor('file.snapshot');

    // Type "hello" into the file.
    const doc = new Doc('alice-tab');
    const update = doc.insert(0, 'hello');
    ws.send({ t: 'file.update', fileId, mid: 1, update });
    await ws.waitFor('file.ack');

    // Give the room a moment to flush the batch to the store before we take
    // the version — the closure reads from the room, so it does not have to
    // wait for the write to land, but the assertion is stronger if we let
    // the flush finish so the fallback path could work too.
    await new Promise((r) => setTimeout(r, 20));

    // Now save a version. The route calls `currentFiles`, which reads from the
    // loaded room — no ops go through the file store.
    const saved = await alice.call('POST', `/workspaces/${workspaceId}/versions`, {
      label: 'first',
    });
    expect(saved.status).toBe(201);
    const versionId = (saved.json as { id: string }).id;

    const got = await alice.call('GET', `/workspaces/${workspaceId}/versions/${versionId}`);
    expect(got.status).toBe(200);
    const snapshot = (got.json as { snapshot: WorkspaceVersionSnapshot }).snapshot;
    const captured = snapshot.files.find((f) => f.fileId === fileId);
    expect(captured?.text).toBe('hello');
    // The version vector came from the server's replica, which saw one insert
    // for `alice-tab`, so the entry must be there.
    expect(captured?.versionVector['alice-tab']).toBeGreaterThan(0);

    ws.close();
  });

  it('falls back to the file store when nobody has the file open', async () => {
    // Same closure, but the file is not in an open room — the version reads
    // from `WorkspaceFileStore.load` instead. An empty file gives an empty
    // string, which is the boring correct answer.
    const app = await startServer();
    const alice = new Client(app, freshEmail());
    await alice.register('Alice');
    const workspaceId = await alice.createWorkspace('cold');
    const fileId = 'cold-file';
    await app.workspaceRepository.applyTreeOps(workspaceId, 'seed', [
      {
        t: 'file.create',
        id: fileId,
        path: '/cold.ts',
        language: null,
        lamport: 1,
        client: 'seed',
      },
    ]);

    const saved = await alice.call('POST', `/workspaces/${workspaceId}/versions`, {
      label: 'cold-v1',
    });
    expect(saved.status).toBe(201);
    const versionId = (saved.json as { id: string }).id;
    const got = await alice.call('GET', `/workspaces/${workspaceId}/versions/${versionId}`);
    const snapshot = (got.json as { snapshot: WorkspaceVersionSnapshot }).snapshot;
    expect(snapshot.files.map((f) => f.fileId)).toEqual([fileId]);
    expect(snapshot.files[0]?.text).toBe('');
  });

  it('close() shuts both gateways down cleanly', async () => {
    // Regression guard: if `close()` forgot the workspace gateway or its bus
    // the process would hang on shutdown, and a "test finished but never
    // exited" hang is the kind of thing that goes unnoticed in CI until it
    // bites production.
    const app = await startServer();
    await app.close();
    // Remove it from `apps` so the afterEach does not try to close a second time.
    apps.pop();
  });
});
