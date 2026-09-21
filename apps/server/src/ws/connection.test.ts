import { Doc, type Update } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseClientMessage,
  parseServerMessage,
  type ClientMessage,
  type Role,
  type ServerMessage,
} from '@tandem/protocol';
import { beforeEach, describe, expect, it } from 'vitest';

import { DocRoom } from '../docs/room.js';
import type { DocumentStore } from '../docs/store.js';
import { Connection, type Authorisation, type ConnectionDeps, type Socket } from './connection.js';

/**
 * The connection state machine, driven without a socket or a database.
 *
 * Everything the protocol decides happens here, so it is tested here — at the level
 * where a failure names the rule that broke rather than "the websocket closed".
 * `server.integration.test.ts` covers the same rules end to end, against Postgres.
 */

/** A store that keeps nothing. The room's persistence is tested against real Postgres. */
const nullStore = {
  persist: () => Promise.resolve({ lastGlobalSeq: 0, opsWritten: 0 }),
  load: (_documentId: string, replicaId: string) =>
    Promise.resolve({
      doc: new Doc(replicaId),
      lastGlobalSeq: 0,
      fromSnapshot: false,
      opsReplayed: 0,
    }),
  operationsSince: () =>
    Promise.resolve({ update: { inserts: [], deletes: [] }, lastGlobalSeq: 0 }),
  writeSnapshot: () => Promise.resolve(false),
  latestSnapshotSeq: () => Promise.resolve(0),
} as unknown as DocumentStore;

class FakeSocket implements Socket {
  readonly sent: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;

  send = (data: string): void => {
    const parsed = parseServerMessage(data);
    if (!parsed.ok) throw new Error(`server sent something invalid: ${parsed.message}`);
    this.sent.push(parsed.value);
  };

  close = (code: number, reason: string): void => {
    this.closed ??= { code, reason };
  };

  last(): ServerMessage | undefined {
    return this.sent[this.sent.length - 1];
  }

  ofType<T extends ServerMessage['t']>(type: T): Extract<ServerMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === type);
  }
}

let rooms: Map<string, DocRoom>;
/** Which tickets are valid, and what they authorise. */
let tickets: Map<string, Authorisation>;
/** Replica ids already claimed, so the "someone else's clientId" rule can be exercised. */
let replicaOwners: Map<string, string>;

function harness(overrides: Partial<ConnectionDeps> = {}): {
  socket: FakeSocket;
  connection: Connection;
} {
  const socket = new FakeSocket();
  const connection = new Connection(socket, {
    authorise: (join) => {
      const ticket = tickets.get(join.ticket);
      // An undefined ticket fails this comparison too, which is the answer we want.
      if (ticket?.documentId !== join.docId) return Promise.resolve(null);
      const owner = replicaOwners.get(`${join.docId}:${join.clientId}`);
      if (owner !== undefined && owner !== ticket.userId) return Promise.resolve(null);
      replicaOwners.set(`${join.docId}:${join.clientId}`, ticket.userId);
      tickets.delete(join.ticket);
      return Promise.resolve(ticket);
    },
    openRoom: async (documentId) => {
      const existing = rooms.get(documentId);
      if (existing !== undefined) return existing;
      // A zero-length flush window keeps the tests synchronous in spirit: one await and
      // the batch has been written.
      const room = await DocRoom.load(documentId, 'server', nullStore, { flushMs: 0 });
      rooms.set(documentId, room);
      return room;
    },
    ...overrides,
  });
  return { socket, connection };
}

/**
 * Tickets are 256 bits of randomness in production, and the schema enforces a minimum
 * length. Test labels are padded so they stay readable without failing validation.
 */
function tok(label: string): string {
  return label.padEnd(20, 'x');
}

function issue(token: string, userId: string, documentId: string, role: Role): void {
  tickets.set(tok(token), { userId, documentId, role });
}

async function send(connection: Connection, message: ClientMessage): Promise<void> {
  await connection.handleMessage(encodeClientMessage(message));
}

async function join(
  connection: Connection,
  clientId: string,
  ticket: string,
  docId = 'doc',
): Promise<void> {
  await send(connection, {
    t: 'join',
    v: PROTOCOL_VERSION,
    docId,
    clientId,
    sv: {},
    ticket: tok(ticket),
  });
}

/** Lets the room's flush (and its awaits) run to completion. */
async function settle(): Promise<void> {
  for (const room of rooms.values()) await room.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  rooms = new Map();
  tickets = new Map();
  replicaOwners = new Map();
});

describe('handshake', () => {
  it('answers a valid join with a sync carrying the role and version vector', async () => {
    issue('ticket-alice', 'user-1', 'doc', 'editor');
    const { socket, connection } = harness();
    await join(connection, 'alice', 'ticket-alice');

    const sync = socket.ofType('sync')[0];
    expect(sync).toMatchObject({ v: PROTOCOL_VERSION, role: 'editor' });
    expect(sync?.sv).toEqual({});
  });

  it('reports the role the ticket carries, not one the client asked for', async () => {
    issue('t', 'user-1', 'doc', 'viewer');
    const { socket, connection } = harness();
    await join(connection, 'alice', 't');

    expect(socket.ofType('sync')[0]?.role).toBe('viewer');
  });

  it('refuses a join with no valid ticket', async () => {
    const { socket, connection } = harness();
    await join(connection, 'alice', 'not-a-real-ticket');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
  });

  it('refuses a ticket issued for a different document', async () => {
    // Otherwise a ticket for any document the user can read would open every document.
    issue('t', 'user-1', 'doc-a', 'editor');
    const { socket, connection } = harness();
    await join(connection, 'alice', 't', 'doc-b');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
  });

  it('refuses a replica id that belongs to another user', async () => {
    // Without this, a client could forge operations under someone else's identity and
    // corrupt that replica's seq sequence.
    issue('t1', 'user-1', 'doc', 'editor');
    const first = harness();
    await join(first.connection, 'shared-replica', 't1');
    expect(first.socket.ofType('sync')).toHaveLength(1);

    issue('t2', 'user-2', 'doc', 'editor');
    const second = harness();
    await join(second.connection, 'shared-replica', 't2');

    expect(second.socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
    expect(second.socket.closed?.code).toBe(CLOSE_CODES.forbidden);
  });

  it('lets the same user reuse their own replica id', async () => {
    issue('t1', 'user-1', 'doc', 'editor');
    const first = harness();
    await join(first.connection, 'my-replica', 't1');
    first.connection.handleClose();

    issue('t2', 'user-1', 'doc', 'editor');
    const second = harness();
    await join(second.connection, 'my-replica', 't2');

    expect(second.socket.ofType('sync')).toHaveLength(1);
  });

  it('refuses a protocol version it does not speak', async () => {
    const { socket, connection } = harness();
    await send(connection, {
      t: 'join',
      v: 99,
      docId: 'doc',
      clientId: 'alice',
      sv: {},
      ticket: 'whatever-token-that-is-long-enough',
    });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.unsupportedVersion });
  });

  it('refuses a second join on the same connection', async () => {
    issue('t1', 'user-1', 'doc', 'editor');
    issue('t2', 'user-1', 'doc', 'editor');
    const { socket, connection } = harness();
    await join(connection, 'alice', 't1');
    await join(connection, 'alice', 't2');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badHandshake });
  });

  it('refuses an update before join', async () => {
    const { socket, connection } = harness();
    await send(connection, { t: 'update', mid: 0, update: { inserts: [], deletes: [] } });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badHandshake });
  });
});

describe('editing', () => {
  async function editor(clientId: string, token: string): Promise<ReturnType<typeof harness>> {
    issue(token, `user-${clientId}`, 'doc', 'editor');
    const h = harness();
    await join(h.connection, clientId, token);
    return h;
  }

  it('acknowledges an update and broadcasts it to the other members', async () => {
    const alice = await editor('alice', 'ta');
    const bob = await editor('bob', 'tb');

    const doc = new Doc('alice');
    await send(alice.connection, { t: 'update', mid: 42, update: doc.insert(0, 'hi') });
    await settle();

    expect(alice.socket.ofType('ack')[0]?.mid).toBe(42);
    const forwarded = bob.socket.ofType('update');
    expect(forwarded).toHaveLength(1);

    const replica = new Doc('bob');
    replica.applyUpdate(forwarded[0]?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('hi');
  });

  it('does not echo an update back to its sender', async () => {
    // This is what makes an editor apply its own keystrokes twice.
    const alice = await editor('alice', 'ta');
    const doc = new Doc('alice');
    await send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hi') });
    await settle();

    expect(alice.socket.ofType('update')).toHaveLength(0);
  });

  it('acknowledges only after the batch has been written', async () => {
    // An ack sent before the write would promise durability the server cannot deliver.
    let release = (): void => {
      throw new Error('the blocking promise never handed back its resolver');
    };
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowStore = {
      ...nullStore,
      persist: async () => {
        await blocked;
        return { lastGlobalSeq: 1, opsWritten: 1 };
      },
    } as unknown as DocumentStore;

    const room = await DocRoom.load('slow', 'server', slowStore, { flushMs: 0 });
    rooms.set('slow', room);
    issue('t', 'user-1', 'slow', 'editor');
    const { socket, connection } = harness();
    await join(connection, 'alice', 't', 'slow');

    const doc = new Doc('alice');
    await send(connection, { t: 'update', mid: 7, update: doc.insert(0, 'x') });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(socket.ofType('ack')).toHaveLength(0);

    release();
    await room.flush();
    expect(socket.ofType('ack')[0]?.mid).toBe(7);
  });

  it('does not broadcast an update that changes nothing', async () => {
    const alice = await editor('alice', 'ta');
    const bob = await editor('bob', 'tb');

    const doc = new Doc('alice');
    const update = doc.insert(0, 'hi');
    await send(alice.connection, { t: 'update', mid: 0, update });
    await settle();
    await send(alice.connection, { t: 'update', mid: 1, update }); // a retransmission
    await settle();

    expect(bob.socket.ofType('update')).toHaveLength(1);
    // The retransmission is still acknowledged — the client is waiting for that ack.
    expect(alice.socket.ofType('ack').map((a) => a.mid)).toEqual([0, 1]);
  });

  it('rejects an update from a viewer and leaves the document untouched', async () => {
    // Hiding the editor in the browser is a convenience; this is the enforcement.
    issue('t', 'user-9', 'doc', 'viewer');
    const { socket, connection } = harness();
    await join(connection, 'reader', 't');

    const doc = new Doc('reader');
    await send(connection, { t: 'update', mid: 0, update: doc.insert(0, 'not allowed') });
    await settle();

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
    expect(rooms.get('doc')?.doc.toString()).toBe('');
  });

  it('rejects an insert carrying another replica’s client id', async () => {
    const { socket, connection } = await editor('alice', 'ta');
    const impostor = new Doc('bob');

    await send(connection, { t: 'update', mid: 0, update: impostor.insert(0, 'forged') });
    await settle();

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
    expect(rooms.get('doc')?.doc.toString()).toBe('');
  });

  it('keeps two clients converged through the server', async () => {
    const alice = await editor('alice', 'ta');
    const bob = await editor('bob', 'tb');

    const aliceDoc = new Doc('alice');
    const bobDoc = new Doc('bob');
    await send(alice.connection, { t: 'update', mid: 0, update: aliceDoc.insert(0, 'aaa') });
    await send(bob.connection, { t: 'update', mid: 0, update: bobDoc.insert(0, 'bbb') });
    await settle();

    // Each socket carries what the *other* client sent.
    for (const update of alice.socket.ofType('update')) aliceDoc.applyUpdate(update.update);
    for (const update of bob.socket.ofType('update')) bobDoc.applyUpdate(update.update);

    expect(aliceDoc.toString()).toBe(bobDoc.toString());
    expect(rooms.get('doc')?.doc.toString()).toBe(aliceDoc.toString());
  });
});

describe('presence', () => {
  async function member(clientId: string, token: string, role: Role = 'editor') {
    issue(token, `user-${clientId}`, 'doc', role);
    const h = harness();
    await join(h.connection, clientId, token);
    return h;
  }

  const cursor = (name: string, color: string) => ({
    user: { name, color },
    cursor: { anchor: { id: null, assoc: -1 as const }, head: { id: null, assoc: -1 as const } },
  });

  it('tells a joiner who is already in the room', async () => {
    const alice = await member('alice', 'ta');
    await send(alice.connection, { t: 'awareness', state: cursor('Alice', '#ff0000') });

    const bob = await member('bob', 'tb');

    const peers = bob.socket.ofType('awareness').at(-1)?.peers;
    expect(Object.keys(peers ?? {})).toEqual(['alice']);
  });

  it('relays a cursor to the others but not back to its owner', async () => {
    const alice = await member('alice', 'ta');
    const bob = await member('bob', 'tb');
    const before = alice.socket.ofType('awareness').length;

    await send(alice.connection, { t: 'awareness', state: cursor('Alice', '#ff0000') });

    expect(bob.socket.ofType('awareness').at(-1)?.peers).toHaveProperty('alice');
    // A client knows where its own cursor is; echoing it back would fight the caret.
    expect(alice.socket.ofType('awareness')).toHaveLength(before);
  });

  it('removes a cursor when the client clears it', async () => {
    const alice = await member('alice', 'ta');
    const bob = await member('bob', 'tb');
    await send(alice.connection, { t: 'awareness', state: cursor('Alice', '#ff0000') });
    expect(bob.socket.ofType('awareness').at(-1)?.peers).toHaveProperty('alice');

    // What a client sends when the editor loses focus. Not the same as disconnecting.
    await send(alice.connection, { t: 'awareness', state: null });
    expect(bob.socket.ofType('awareness').at(-1)?.peers).toEqual({});
  });

  it('removes a cursor when its owner disconnects', async () => {
    const alice = await member('alice', 'ta');
    const bob = await member('bob', 'tb');
    await send(alice.connection, { t: 'awareness', state: cursor('Alice', '#ff0000') });

    alice.connection.handleClose();

    expect(bob.socket.ofType('awareness').at(-1)?.peers).toEqual({});
  });

  it('expires a cursor whose owner stopped sending heartbeats', async () => {
    // A laptop lid closing does not send a close frame. Without expiry the ghost cursor
    // would sit there until the room was evicted.
    const alice = await member('alice', 'ta');
    const bob = await member('bob', 'tb');
    const room = rooms.get('doc');
    expect(room).toBeDefined();

    await send(alice.connection, { t: 'awareness', state: cursor('Alice', '#ff0000') });
    expect(room?.presenceCount).toBe(1);

    expect(room?.sweepPresence(Date.now() + 60_000)).toBe(1);
    expect(room?.presenceCount).toBe(0);
    expect(bob.socket.ofType('awareness').at(-1)?.peers).toEqual({});
  });

  it('lets a viewer broadcast presence', async () => {
    // Watching is not editing, and seeing where a reviewer is looking is the point of
    // having them in the room.
    const reader = await member('reader', 'tr', 'viewer');
    const editor = await member('editor', 'te');

    await send(reader.connection, { t: 'awareness', state: cursor('Reader', '#00ff00') });

    expect(editor.socket.ofType('awareness').at(-1)?.peers).toHaveProperty('reader');
    expect(reader.socket.closed).toBeNull();
  });

  it('refuses awareness before join', async () => {
    const { socket, connection } = harness();
    await send(connection, { t: 'awareness', state: cursor('Nobody', '#000000') });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badHandshake });
  });
});

describe('rejection', () => {
  it('closes the connection on a malformed frame', async () => {
    const { socket, connection } = harness();
    await connection.handleMessage('{not json');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badMessage });
    expect(socket.closed?.code).toBe(CLOSE_CODES.badMessage);
  });

  it('closes the connection on a message that fails validation', async () => {
    const { socket, connection } = harness();
    await connection.handleMessage(
      JSON.stringify({ t: 'update', mid: -1, update: { inserts: [], deletes: [] } }),
    );

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badMessage });
  });

  it('stops processing once it has closed', async () => {
    const { socket, connection } = harness();
    await connection.handleMessage('{not json');
    const after = socket.sent.length;

    await join(connection, 'alice', 'anything-at-all');
    expect(socket.sent).toHaveLength(after);
  });

  it('rate limits a client that floods it', async () => {
    const { socket, connection } = harness();
    for (let i = 0; i < 200; i += 1) await send(connection, { t: 'ping' });

    expect(socket.ofType('error')[0]?.code).toBe(ERROR_CODES.rateLimited);
    expect(socket.closed?.code).toBe(CLOSE_CODES.rateLimited);
    // The bucket has a real capacity — it must not cut off a normal burst of typing.
    expect(socket.ofType('pong').length).toBeGreaterThan(100);
  });

  it('answers ping with pong', async () => {
    const { socket, connection } = harness();
    await send(connection, { t: 'ping' });
    expect(socket.last()).toEqual({ t: 'pong' });
  });
});

describe('room lifecycle', () => {
  it('drops a member from the room when the connection closes', async () => {
    issue('t', 'user-1', 'doc', 'editor');
    const { connection } = harness();
    await join(connection, 'alice', 't');
    expect(rooms.get('doc')?.memberCount).toBe(1);

    connection.handleClose();
    expect(rooms.get('doc')?.memberCount).toBe(0);
  });

  it('stops broadcasting to a closed connection', async () => {
    issue('ta', 'user-a', 'doc', 'editor');
    issue('tb', 'user-b', 'doc', 'editor');
    const alice = harness();
    const bob = harness();
    await join(alice.connection, 'alice', 'ta');
    await join(bob.connection, 'bob', 'tb');
    bob.connection.handleClose();

    const doc = new Doc('alice');
    await send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hi') });
    await settle();

    expect(bob.socket.ofType('update')).toHaveLength(0);
  });

  it('still writes operations from a member who disconnected before the flush', async () => {
    const written: Update[] = [];
    const recordingStore = {
      ...nullStore,
      persist: (_documentId: string, update: Update) => {
        written.push(update);
        return Promise.resolve({
          lastGlobalSeq: update.inserts.length,
          opsWritten: update.inserts.length,
        });
      },
    } as unknown as DocumentStore;

    const room = await DocRoom.load('doc', 'server', recordingStore, { flushMs: 50 });
    rooms.set('doc', room);
    issue('t', 'user-1', 'doc', 'editor');
    const { connection } = harness();
    await join(connection, 'alice', 't');

    const doc = new Doc('alice');
    await send(connection, { t: 'update', mid: 0, update: doc.insert(0, 'kept') });
    connection.handleClose();
    await room.flush();

    // The ack is lost with the connection, but the edit is not: the client still holds
    // it and will resend, and dropping it here would lose work that was accepted.
    expect(written).toHaveLength(1);
    expect(written[0]?.inserts[0]?.value).toBe('kept');
  });

  /**
   * The abuse limits from section 11 of the plan.
   *
   * Every one of these is a number written down in `LIMITS` and enforced somewhere else,
   * which is exactly the arrangement where a limit quietly stops being enforced. These
   * tests exist so that deleting the check fails the build rather than the deployment.
   */
  describe('abuse limits', () => {
    it('refuses an update that would take the document over its size limit', async () => {
      // A small ceiling, injected. The real one is half a million elements, and filling
      // a document to it would make this test slower than the rest of the suite.
      issue('t', 'user-1', 'doc', 'editor');
      const { socket, connection } = harness({ maxDocumentElements: 20 });
      await join(connection, 'alice', 't');

      const room = rooms.get('doc')!;
      const filler = new Doc('filler');
      room.applyRemote(filler.insert(0, 'x'.repeat(15)), 0);
      const before = room.doc.toString();

      const doc = new Doc('alice');
      await send(connection, { t: 'update', mid: 0, update: doc.insert(0, 'y'.repeat(10)) });

      expect(socket.ofType('error')[0]?.code).toBe(ERROR_CODES.tooLarge);
      expect(socket.closed?.code).toBe(CLOSE_CODES.tooLarge);
      // Refused before it was applied: the replica must be untouched.
      expect(room.doc.toString()).toBe(before);
    });

    it('accepts an update that fits exactly', async () => {
      issue('t', 'user-1', 'doc', 'editor');
      const { socket, connection } = harness({ maxDocumentElements: 20 });
      await join(connection, 'alice', 't');

      const room = rooms.get('doc')!;
      const filler = new Doc('filler');
      room.applyRemote(filler.insert(0, 'x'.repeat(15)), 0);

      const doc = new Doc('alice');
      await send(connection, { t: 'update', mid: 0, update: doc.insert(0, 'yyyyy') });
      await settle();

      expect(socket.ofType('error')).toHaveLength(0);
      expect(room.elementCount).toBe(20);
    });

    it('counts tombstones towards the size limit', async () => {
      // Deleted characters cost the same memory as live ones. A limit that ignored them
      // would not bound what it exists to bound.
      issue('t', 'user-1', 'doc', 'editor');
      const { connection } = harness();
      await join(connection, 'alice', 't');

      const room = rooms.get('doc')!;
      const filler = new Doc('filler');
      room.applyRemote(filler.insert(0, 'x'.repeat(1000)), 0);
      const withText = room.elementCount;

      room.applyRemote(filler.delete(0, 1000), 0);

      expect(room.doc.length).toBe(0);
      expect(room.elementCount).toBe(withText);
    });

    it('refuses a replica id longer than the limit', () => {
      const encoded = JSON.stringify({
        t: 'join',
        v: PROTOCOL_VERSION,
        docId: 'doc',
        clientId: 'c'.repeat(LIMITS.maxClientIdLength + 1),
        sv: {},
        ticket: tok('t'),
      });

      expect(parseClientMessage(encoded).ok).toBe(false);
    });

    it('refuses a display name longer than the limit', () => {
      const encoded = JSON.stringify({
        t: 'awareness',
        state: {
          user: { name: 'n'.repeat(LIMITS.maxUserNameLength + 1), color: '#abcdef' },
          cursor: null,
        },
      });

      expect(parseClientMessage(encoded).ok).toBe(false);
    });

    it('closes a connection whose pending buffer will not drain', async () => {
      issue('t', 'user-1', 'doc', 'editor');
      const { socket, connection } = harness();
      await join(connection, 'alice', 't');

      // Operations whose origin never arrives. They are causally blocked for ever, so
      // the buffer only grows — which is the state the ceiling exists to end.
      let mid = 0;
      while (socket.closed === null && mid < 200) {
        const inserts = Array.from({ length: 256 }, (_, k) => ({
          id: { client: 'alice', seq: 100_000 + mid * 256 + k },
          lamport: 100_000 + mid * 256 + k,
          origin: { client: 'ghost', seq: 999_999 },
          value: 'x',
        }));
        await send(connection, { t: 'update', mid, update: { inserts, deletes: [] } });
        mid += 1;
      }

      expect(socket.closed?.code).toBe(CLOSE_CODES.tooLarge);
      expect(socket.ofType('error').at(-1)?.code).toBe(ERROR_CODES.tooLarge);
    });
  });
});
