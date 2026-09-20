import { Doc } from '@tandem/crdt';
import {
  CLOSE_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from '@tandem/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';

import { buildApp, type App } from '../app.js';

/**
 * The gateway over a real socket.
 *
 * `connection.test.ts` covers what messages mean; this covers what only a real socket
 * can show — frame size limits, binary frames, and the close codes a client actually
 * sees. Those are enforced by `ws` before our code runs, so a fake socket could never
 * prove they work.
 */

let app: App;
let port: number;

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/** A test client that records what the server sends and why it closed. */
class TestClient {
  readonly received: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly #socket: WebSocket;

  constructor(url: string) {
    this.#socket = new WebSocket(url);
    this.#socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessage(textOf(data));
      if (parsed.ok) this.received.push(parsed.value);
    });
    this.#socket.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
    });
    this.#socket.on('error', () => {
      // A server-side close during the handshake surfaces here; `closed` is what the
      // assertions look at.
    });
  }

  async open(): Promise<void> {
    if (this.#socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.#socket.once('open', resolve);
      this.#socket.once('error', reject);
    });
  }

  send(message: ClientMessage): void {
    this.#socket.send(encodeClientMessage(message));
  }

  sendRaw(data: string | Buffer): void {
    this.#socket.send(data);
  }

  join(clientId: string, docId: string): void {
    this.send({ t: 'join', v: PROTOCOL_VERSION, docId, clientId, sv: {} });
  }

  /** Waits for a message of a given type, or fails the test by timing out. */
  async waitFor<T extends ServerMessage['t']>(
    type: T,
    timeoutMs = 3000,
  ): Promise<Extract<ServerMessage, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((m): m is Extract<ServerMessage, { t: T }> => m.t === type);
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for a "${type}" message`);
  }

  async waitForClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.closed !== null) return this.closed;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for the connection to close');
  }

  close(): void {
    this.#socket.close();
  }
}

async function connect(): Promise<TestClient> {
  const client = new TestClient(`ws://127.0.0.1:${String(port)}/ws`);
  await client.open();
  return client;
}

beforeEach(async () => {
  app = buildApp({ instanceId: 'test', roomIdleMs: 50 });
  // Port 0 asks the OS for a free port, so tests never collide with a dev server.
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.fastify.server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  port = address.port;
});

afterEach(async () => {
  await app.close();
});

describe('gateway over a real socket', () => {
  it('completes the handshake and relays an edit between two clients', async () => {
    const alice = await connect();
    const bob = await connect();
    alice.join('alice', 'doc');
    bob.join('bob', 'doc');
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

  it('closes the connection on an oversized frame', async () => {
    // `ws` enforces maxPayload itself, before a single byte reaches our code. That is
    // the point: an oversize frame must never be buffered into a string just so we can
    // decide to reject it.
    const client = await connect();
    client.join('alice', 'doc');
    await client.waitFor('sync');

    client.sendRaw('x'.repeat(LIMITS.maxMessageBytes + 1024));

    const closed = await client.waitForClose();
    expect(closed.code).toBe(1009); // "message too big", from the ws layer
  });

  it('closes the connection on a binary frame', async () => {
    const client = await connect();
    client.sendRaw(Buffer.from([0x00, 0x01, 0x02]));

    const closed = await client.waitForClose();
    expect(closed.code).toBe(CLOSE_CODES.badMessage);
  });

  it('closes the connection on a malformed frame', async () => {
    const client = await connect();
    client.sendRaw('{not json');

    const closed = await client.waitForClose();
    expect(closed.code).toBe(CLOSE_CODES.badMessage);
  });

  it('keeps an empty room until it has been idle, then collects it', async () => {
    const client = await connect();
    client.join('alice', 'doc');
    await client.waitFor('sync');
    expect(app.gateway.roomCount).toBe(1);

    client.close();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Still there immediately after the last member leaves: a reconnect must not have
    // to reload the whole document.
    expect(app.gateway.roomCount).toBe(1);
    expect(app.gateway.sweepIdleRooms(Date.now() + 10_000)).toBe(1);
    expect(app.gateway.roomCount).toBe(0);
  });

  it('does not collect a room that still has members', async () => {
    const client = await connect();
    client.join('alice', 'doc');
    await client.waitFor('sync');

    expect(app.gateway.sweepIdleRooms(Date.now() + 10_000)).toBe(0);
    expect(app.gateway.roomCount).toBe(1);
    client.close();
  });

  it('keeps separate documents separate', async () => {
    const alice = await connect();
    const bob = await connect();
    alice.join('alice', 'doc-a');
    bob.join('bob', 'doc-b');
    await alice.waitFor('sync');
    await bob.waitFor('sync');

    const doc = new Doc('alice');
    alice.send({ t: 'update', mid: 0, update: doc.insert(0, 'only for a') });
    await alice.waitFor('ack');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(bob.received.filter((m) => m.t === 'update')).toHaveLength(0);
    expect(app.gateway.room('doc-b')?.doc.toString()).toBe('');
    alice.close();
    bob.close();
  });
});
