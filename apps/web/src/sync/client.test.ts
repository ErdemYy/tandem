import { Doc, type Patch } from '@tandem/crdt';
import {
  PROTOCOL_VERSION,
  encodeServerMessage,
  parseClientMessage,
  type ClientMessage,
  type ServerMessage,
} from '@tandem/protocol';
import { describe, expect, it } from 'vitest';

import { SyncClient, type ConnectionStatus, type SocketLike, type TimerHandle } from './client.js';

/**
 * The sync client, driven through a fake socket.
 *
 * The handshake is the part worth testing in isolation: it is what makes reconnecting
 * and catching up after being offline the same code path, and a bug in it looks like
 * "sometimes an edit is missing" rather than like a crash.
 */

class FakeSocket implements SocketLike {
  readonly sent: ClientMessage[] = [];
  closeCalls = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send = (data: string): void => {
    const parsed = parseClientMessage(data);
    if (!parsed.ok) throw new Error(`client sent something invalid: ${parsed.message}`);
    this.sent.push(parsed.value);
  };

  close = (): void => {
    this.closeCalls += 1;
    this.onclose?.(null);
  };

  open(): void {
    this.onopen?.(null);
  }

  deliver(message: ServerMessage): void {
    this.onmessage?.({ data: encodeServerMessage(message) });
  }

  ofType<T extends ClientMessage['t']>(type: T): Extract<ClientMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ClientMessage, { t: T }> => m.t === type);
  }
}

interface Harness {
  readonly doc: Doc;
  readonly client: SyncClient;
  readonly sockets: FakeSocket[];
  readonly patches: Patch[];
  readonly statuses: ConnectionStatus[];
  readonly timers: (() => void)[];
  socket(): FakeSocket;
}

function harness(clientId = 'alice'): Harness {
  const doc = new Doc(clientId);
  const sockets: FakeSocket[] = [];
  const patches: Patch[] = [];
  const statuses: ConnectionStatus[] = [];
  const timers: (() => void)[] = [];

  const client = new SyncClient({
    url: 'ws://test/ws',
    docId: 'doc-1',
    doc,
    onPatches: (batch) => patches.push(...batch),
    onStatus: (status) => statuses.push(status),
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimer: (fn): TimerHandle => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {
      /* nothing to cancel in the fake */
    },
  });

  return {
    doc,
    client,
    sockets,
    patches,
    statuses,
    timers,
    socket: () => {
      const last = sockets[sockets.length - 1];
      if (last === undefined) throw new Error('no socket has been opened');
      return last;
    },
  };
}

describe('handshake', () => {
  it('sends join with its own version vector when the socket opens', () => {
    const h = harness();
    h.doc.insert(0, 'local work');
    h.client.connect();
    h.socket().open();

    const join = h.socket().ofType('join')[0];
    expect(join).toMatchObject({ v: PROTOCOL_VERSION, docId: 'doc-1', clientId: 'alice' });
    // Telling the server what we already have is what makes the reply small.
    expect(join?.sv).toEqual({ alice: 10 });
  });

  it('applies the sync payload and reports the patches to the editor', () => {
    const h = harness();
    h.client.connect();
    h.socket().open();

    const server = new Doc('server');
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: server.insert(0, 'from the server'),
      sv: server.versionVector(),
    });

    expect(h.doc.toString()).toBe('from the server');
    expect(h.patches).toEqual([{ type: 'insert', index: 0, text: 'from the server' }]);
    expect(h.client.status).toBe('synced');
  });

  it('sends the server whatever it is missing, as part of the same handshake', () => {
    // This is the offline story: work done while disconnected goes back up here, with
    // no separate code path to get wrong.
    const h = harness();
    h.doc.insert(0, 'written while offline');
    h.client.connect();
    h.socket().open();

    const server = new Doc('server');
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: server.versionVector(),
    });

    const update = h.socket().ofType('update')[0];
    expect(update).toBeDefined();
    const replica = new Doc('server');
    replica.applyUpdate(update?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('written while offline');
  });

  it('does not send edits before it has synced', () => {
    // Sending before the handshake would race the server's view of what we have.
    const h = harness();
    h.client.connect();
    h.socket().open();

    h.client.send(h.doc.insert(0, 'too early'));
    expect(h.socket().ofType('update')).toHaveLength(0);
  });
});

describe('editing', () => {
  function synced(): Harness {
    const h = harness();
    h.client.connect();
    h.socket().open();
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: {},
    });
    return h;
  }

  it('sends local updates with increasing message numbers', () => {
    const h = synced();
    h.client.send(h.doc.insert(0, 'a'));
    h.client.send(h.doc.insert(1, 'b'));

    expect(
      h
        .socket()
        .ofType('update')
        .map((m) => m.mid),
    ).toEqual([0, 1]);
  });

  it('counts unacknowledged messages and clears them on ack', () => {
    const h = synced();
    h.client.send(h.doc.insert(0, 'a'));
    expect(h.client.unacknowledged).toBe(1);

    h.socket().deliver({ t: 'ack', mid: 0 });
    expect(h.client.unacknowledged).toBe(0);
  });

  it('ignores an update that carries nothing', () => {
    const h = synced();
    h.client.send({ inserts: [], deletes: [] });
    expect(h.socket().ofType('update')).toHaveLength(0);
  });

  it('applies a remote update and reports it as patches', () => {
    const h = synced();
    const peer = new Doc('bob');
    h.socket().deliver({ t: 'update', update: peer.insert(0, 'hi') });

    expect(h.doc.toString()).toBe('hi');
    expect(h.patches).toEqual([{ type: 'insert', index: 0, text: 'hi' }]);
  });
});

describe('reconnection', () => {
  it('goes offline and schedules a retry when the socket closes', () => {
    const h = harness();
    h.client.connect();
    h.socket().open();
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: {},
    });

    h.socket().close();
    expect(h.client.status).toBe('offline');
    expect(h.timers).toHaveLength(1);

    h.timers[0]?.();
    expect(h.sockets).toHaveLength(2);
    expect(h.client.status).toBe('connecting');
  });

  it('catches up through the handshake rather than replaying a queue', () => {
    const h = harness();
    h.client.connect();
    h.socket().open();
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: {},
    });
    h.client.send(h.doc.insert(0, 'before the drop'));
    h.socket().close();

    // While offline the user keeps typing; nothing can be sent.
    h.doc.insert(15, ' and after');
    h.timers[0]?.();
    h.socket().open();
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: {},
    });

    // The server asked for everything, so everything goes — including the edit that
    // was made while the connection was down.
    const update = h.socket().ofType('update')[0];
    const replica = new Doc('server');
    replica.applyUpdate(update?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('before the drop and after');
  });

  it('stops retrying once it has been closed deliberately', () => {
    const h = harness();
    h.client.connect();
    h.socket().open();
    h.client.close();

    expect(h.client.status).toBe('offline');
    h.client.connect();
    expect(h.sockets).toHaveLength(1);
  });
});
