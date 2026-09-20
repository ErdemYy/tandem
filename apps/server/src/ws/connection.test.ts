import { Doc } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from '@tandem/protocol';
import { beforeEach, describe, expect, it } from 'vitest';

import { DocRoom } from '../docs/room.js';
import { Connection, type Socket } from './connection.js';

/**
 * The connection state machine, driven without a socket.
 *
 * Everything the protocol decides happens here, so it is tested here — at the level
 * where a failure names the rule that broke rather than "the websocket closed".
 */

class FakeSocket implements Socket {
  readonly sent: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;

  send(data: string): void {
    const parsed = parseServerMessage(data);
    if (!parsed.ok) throw new Error(`server sent something invalid: ${parsed.message}`);
    this.sent.push(parsed.value);
  }

  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
  }

  last(): ServerMessage | undefined {
    return this.sent[this.sent.length - 1];
  }

  ofType<T extends ServerMessage['t']>(type: T): Extract<ServerMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === type);
  }
}

let rooms: Map<string, DocRoom>;

function harness(): { socket: FakeSocket; connection: Connection } {
  const socket = new FakeSocket();
  const connection = new Connection(socket, {
    openRoom: (docId) => {
      const existing = rooms.get(docId);
      if (existing !== undefined) return existing;
      const room = new DocRoom(docId, 'test');
      rooms.set(docId, room);
      return room;
    },
  });
  return { socket, connection };
}

function send(connection: Connection, message: ClientMessage): void {
  connection.handleMessage(encodeClientMessage(message));
}

function join(connection: Connection, clientId: string, docId = 'doc'): void {
  send(connection, { t: 'join', v: PROTOCOL_VERSION, docId, clientId, sv: {} });
}

beforeEach(() => {
  rooms = new Map();
});

describe('handshake', () => {
  it('answers join with a sync carrying the document and the server version vector', () => {
    const { socket, connection } = harness();
    join(connection, 'alice');

    const sync = socket.ofType('sync')[0];
    expect(sync).toBeDefined();
    expect(sync?.v).toBe(PROTOCOL_VERSION);
    expect(sync?.role).toBe('editor');
    expect(sync?.sv).toEqual({});
  });

  it('sends a joining client everything it is missing', () => {
    const alice = harness();
    join(alice.connection, 'alice');
    const doc = new Doc('alice');
    send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hello') });

    const bob = harness();
    join(bob.connection, 'bob');

    const sync = bob.socket.ofType('sync')[0];
    expect(sync).toBeDefined();
    const replica = new Doc('bob');
    replica.applyUpdate(sync?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('hello');
  });

  it('refuses a protocol version it does not speak', () => {
    const { socket, connection } = harness();
    send(connection, { t: 'join', v: 99, docId: 'doc', clientId: 'alice', sv: {} });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.unsupportedVersion });
    expect(socket.closed).not.toBeNull();
  });

  it('refuses a second join on the same connection', () => {
    const { socket, connection } = harness();
    join(connection, 'alice');
    join(connection, 'alice');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badHandshake });
  });

  it('refuses an update before join', () => {
    const { socket, connection } = harness();
    send(connection, { t: 'update', mid: 0, update: { inserts: [], deletes: [] } });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badHandshake });
    expect(socket.closed?.code).toBe(CLOSE_CODES.badMessage);
  });
});

describe('editing', () => {
  it('acknowledges an update and broadcasts it to the other members', () => {
    const alice = harness();
    const bob = harness();
    join(alice.connection, 'alice');
    join(bob.connection, 'bob');

    const doc = new Doc('alice');
    send(alice.connection, { t: 'update', mid: 42, update: doc.insert(0, 'hi') });

    expect(alice.socket.ofType('ack')[0]?.mid).toBe(42);
    const forwarded = bob.socket.ofType('update');
    expect(forwarded).toHaveLength(1);

    const replica = new Doc('bob');
    replica.applyUpdate(forwarded[0]?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('hi');
  });

  it('does not echo an update back to its sender', () => {
    // This is what makes an editor apply its own keystrokes twice.
    const alice = harness();
    join(alice.connection, 'alice');
    const doc = new Doc('alice');
    send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hi') });

    expect(alice.socket.ofType('update')).toHaveLength(0);
  });

  it('does not broadcast an update that changes nothing', () => {
    const alice = harness();
    const bob = harness();
    join(alice.connection, 'alice');
    join(bob.connection, 'bob');

    const doc = new Doc('alice');
    const update = doc.insert(0, 'hi');
    send(alice.connection, { t: 'update', mid: 0, update });
    send(alice.connection, { t: 'update', mid: 1, update }); // a retransmission

    expect(bob.socket.ofType('update')).toHaveLength(1);
    // The retransmission is still acknowledged — the client is waiting for that ack.
    expect(alice.socket.ofType('ack').map((a) => a.mid)).toEqual([0, 1]);
  });

  it('does not broadcast a delete whose targets are already tombstones', () => {
    const alice = harness();
    const bob = harness();
    join(alice.connection, 'alice');
    join(bob.connection, 'bob');

    const doc = new Doc('alice');
    send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hello') });
    const remove = doc.delete(0, 5);
    send(alice.connection, { t: 'update', mid: 1, update: remove });
    send(alice.connection, { t: 'update', mid: 2, update: remove });

    expect(bob.socket.ofType('update')).toHaveLength(2); // the insert and one delete
  });

  it('rejects an insert carrying another replica’s client id', () => {
    // Without this a client could forge operations under someone else's identity and
    // corrupt that replica's seq sequence. Phase 3 binds the identity to an account.
    const { socket, connection } = harness();
    join(connection, 'alice');
    const impostor = new Doc('bob');

    send(connection, { t: 'update', mid: 0, update: impostor.insert(0, 'forged') });

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.forbidden });
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
    expect(rooms.get('doc')?.doc.toString()).toBe('');
  });

  it('keeps two clients converged through the server', () => {
    const alice = harness();
    const bob = harness();
    join(alice.connection, 'alice');
    join(bob.connection, 'bob');

    const aliceDoc = new Doc('alice');
    const bobDoc = new Doc('bob');
    send(alice.connection, { t: 'update', mid: 0, update: aliceDoc.insert(0, 'aaa') });
    send(bob.connection, { t: 'update', mid: 0, update: bobDoc.insert(0, 'bbb') });

    // Each socket carries what the *other* client sent, because the server never echoes
    // an update back to its sender.
    for (const update of alice.socket.ofType('update')) aliceDoc.applyUpdate(update.update);
    for (const update of bob.socket.ofType('update')) bobDoc.applyUpdate(update.update);

    expect(aliceDoc.toString()).toBe(bobDoc.toString());
    expect(rooms.get('doc')?.doc.toString()).toBe(aliceDoc.toString());
  });
});

describe('rejection', () => {
  it('closes the connection on a malformed frame', () => {
    const { socket, connection } = harness();
    connection.handleMessage('{not json');

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badMessage });
    expect(socket.closed?.code).toBe(CLOSE_CODES.badMessage);
  });

  it('closes the connection on a message that fails validation', () => {
    const { socket, connection } = harness();
    connection.handleMessage(
      JSON.stringify({ t: 'update', mid: -1, update: { inserts: [], deletes: [] } }),
    );

    expect(socket.last()).toMatchObject({ t: 'error', code: ERROR_CODES.badMessage });
  });

  it('stops processing once it has closed', () => {
    const { socket, connection } = harness();
    connection.handleMessage('{not json');
    const after = socket.sent.length;

    join(connection, 'alice');
    expect(socket.sent).toHaveLength(after);
  });

  it('rate limits a client that floods it', () => {
    const { socket, connection } = harness();
    join(connection, 'alice');

    for (let i = 0; i < 200; i += 1) send(connection, { t: 'ping' });

    expect(socket.ofType('error')[0]?.code).toBe(ERROR_CODES.rateLimited);
    expect(socket.closed?.code).toBe(CLOSE_CODES.rateLimited);
    // The bucket has a real capacity — it must not cut off a normal burst of typing.
    expect(socket.ofType('pong').length).toBeGreaterThan(100);
  });

  it('answers ping with pong', () => {
    const { socket, connection } = harness();
    send(connection, { t: 'ping' });
    expect(socket.last()).toEqual({ t: 'pong' });
  });
});

describe('room lifecycle', () => {
  it('drops a member from the room when the connection closes', () => {
    const { connection } = harness();
    join(connection, 'alice');
    expect(rooms.get('doc')?.memberCount).toBe(1);

    connection.handleClose();
    expect(rooms.get('doc')?.memberCount).toBe(0);
  });

  it('stops broadcasting to a closed connection', () => {
    const alice = harness();
    const bob = harness();
    join(alice.connection, 'alice');
    join(bob.connection, 'bob');
    bob.connection.handleClose();

    const doc = new Doc('alice');
    send(alice.connection, { t: 'update', mid: 0, update: doc.insert(0, 'hi') });

    expect(bob.socket.ofType('update')).toHaveLength(0);
  });
});
