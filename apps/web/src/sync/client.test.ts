import { SequenceDoc, type Patch } from '@tandem/crdt';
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
  readonly doc: SequenceDoc;
  readonly client: SyncClient;
  readonly sockets: FakeSocket[];
  readonly patches: Patch[];
  readonly statuses: ConnectionStatus[];
  readonly timers: (() => void)[];
  readonly ticketRequests: number[];
  readonly pendingCounts: number[];
  readonly intervals: (() => void)[];
  socket(): FakeSocket;
  /** Connects and waits for the ticket fetch, which is a promise even in the fake. */
  connect(): Promise<FakeSocket>;
  /** Lets a pending ticket fetch settle — a retry opens its socket asynchronously. */
  tick(): Promise<void>;
}

function harness(clientId = 'alice'): Harness {
  const doc = new SequenceDoc(clientId);
  const sockets: FakeSocket[] = [];
  const patches: Patch[] = [];
  const statuses: ConnectionStatus[] = [];
  const timers: (() => void)[] = [];
  const ticketRequests: number[] = [];
  const pendingCounts: number[] = [];
  const intervals: (() => void)[] = [];

  const client = new SyncClient({
    url: 'ws://test/ws',
    docId: 'doc-1',
    doc,
    getTicket: () => {
      ticketRequests.push(Date.now());
      return Promise.resolve('a-ticket-long-enough-to-pass');
    },
    onPatches: (batch) => patches.push(...batch),
    onStatus: (status) => statuses.push(status),
    onPending: (count) => pendingCounts.push(count),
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
    setInterval: (fn): TimerHandle => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {
      intervals.length = 0;
    },
    pingIntervalMs: 1,
    deadAfterMs: 10,
  });

  // The ticket is fetched before the socket opens, so a connection attempt needs a
  // couple of microtask turns before the socket exists.
  const tick = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const socket = (): FakeSocket => {
    const last = sockets[sockets.length - 1];
    if (last === undefined) throw new Error('no socket has been opened');
    return last;
  };

  return {
    doc,
    client,
    sockets,
    patches,
    statuses,
    timers,
    ticketRequests,
    pendingCounts,
    intervals,
    socket,
    connect: async () => {
      client.connect();
      await tick();
      return socket();
    },
    tick,
  };
}

/** A harness that has completed the handshake and is ready to send. */
async function synced(): Promise<Harness> {
  const h = harness();
  (await h.connect()).open();
  h.socket().deliver({
    t: 'sync',
    v: PROTOCOL_VERSION,
    role: 'editor',
    update: { inserts: [], deletes: [] },
    sv: {},
  });
  return h;
}

describe('handshake', () => {
  it('sends join with its own version vector when the socket opens', async () => {
    const h = harness();
    h.doc.insert(0, 'local work');
    (await h.connect()).open();

    const join = h.socket().ofType('join')[0];
    expect(join).toMatchObject({ v: PROTOCOL_VERSION, docId: 'doc-1', clientId: 'alice' });
    // Telling the server what we already have is what makes the reply small.
    expect(join?.sv).toEqual({ alice: 10 });
  });

  it('applies the sync payload and reports the patches to the editor', async () => {
    const h = harness();
    (await h.connect()).open();

    const server = new SequenceDoc('server');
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

  it('sends the server whatever it is missing, as part of the same handshake', async () => {
    // This is the offline story: work done while disconnected goes back up here, with
    // no separate code path to get wrong.
    const h = harness();
    h.doc.insert(0, 'written while offline');
    (await h.connect()).open();

    const server = new SequenceDoc('server');
    h.socket().deliver({
      t: 'sync',
      v: PROTOCOL_VERSION,
      role: 'editor',
      update: { inserts: [], deletes: [] },
      sv: server.versionVector(),
    });

    const update = h.socket().ofType('update')[0];
    expect(update).toBeDefined();
    const replica = new SequenceDoc('server');
    replica.applyUpdate(update?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('written while offline');
  });

  it('does not send edits before it has synced', async () => {
    // Sending before the handshake would race the server's view of what we have.
    const h = harness();
    (await h.connect()).open();

    h.client.send(h.doc.insert(0, 'too early'));
    expect(h.socket().ofType('update')).toHaveLength(0);
  });
});

describe('editing', () => {
  it('sends local updates with increasing message numbers', async () => {
    const h = await synced();
    h.client.send(h.doc.insert(0, 'a'));
    h.client.send(h.doc.insert(1, 'b'));

    expect(
      h
        .socket()
        .ofType('update')
        .map((m) => m.mid),
    ).toEqual([0, 1]);
  });

  it('counts unacknowledged messages and clears them on ack', async () => {
    const h = await synced();
    h.client.send(h.doc.insert(0, 'a'));
    expect(h.client.unacknowledged).toBe(1);

    h.socket().deliver({ t: 'ack', mid: 0 });
    expect(h.client.unacknowledged).toBe(0);
  });

  it('reports the unacknowledged count as it changes, including on ack', async () => {
    // An ack arrives without anything else happening. A caller that only sampled the
    // count after its own actions would show a "saving…" indicator that never cleared —
    // which is exactly what the end-to-end suite caught.
    const h = await synced();
    h.client.send(h.doc.insert(0, 'a'));
    h.client.send(h.doc.insert(1, 'b'));
    expect(h.pendingCounts).toEqual([1, 2]);

    h.socket().deliver({ t: 'ack', mid: 0 });
    h.socket().deliver({ t: 'ack', mid: 1 });
    expect(h.pendingCounts).toEqual([1, 2, 1, 0]);
  });

  it('clears the count when the socket drops, because nothing is in flight', async () => {
    const h = await synced();
    h.client.send(h.doc.insert(0, 'a'));
    h.socket().close();

    expect(h.pendingCounts.at(-1)).toBe(0);
    // The edit itself is not lost: it is in the document, and the handshake sends it
    // again on reconnection.
    expect(h.doc.toString()).toBe('a');
  });

  it('ignores an update that carries nothing', async () => {
    const h = await synced();
    h.client.send({ inserts: [], deletes: [] });
    expect(h.socket().ofType('update')).toHaveLength(0);
  });

  it('applies a remote update and reports it as patches', async () => {
    const h = await synced();
    const peer = new SequenceDoc('bob');
    h.socket().deliver({ t: 'update', update: peer.insert(0, 'hi') });

    expect(h.doc.toString()).toBe('hi');
    expect(h.patches).toEqual([{ type: 'insert', index: 0, text: 'hi' }]);
  });
});

describe('reconnection', () => {
  it('goes offline and schedules a retry when the socket closes', async () => {
    const h = harness();
    (await h.connect()).open();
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
    await h.tick();
    expect(h.sockets).toHaveLength(2);
    expect(h.client.status).toBe('connecting');
  });

  it('catches up through the handshake rather than replaying a queue', async () => {
    const h = harness();
    (await h.connect()).open();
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
    await h.tick();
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
    const replica = new SequenceDoc('server');
    replica.applyUpdate(update?.update ?? { inserts: [], deletes: [] });
    expect(replica.toString()).toBe('before the drop and after');
  });

  it('gives up on a socket that stops answering', async () => {
    // Losing Wi-Fi does not close a socket. Without this the page would sit on a dead
    // connection reporting "Connected" while nothing got through.
    const h = await synced();
    expect(h.intervals).toHaveLength(1);

    // Silence for longer than the timeout, then the liveness check runs.
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.intervals[0]?.();

    expect(h.client.status).toBe('offline');
    expect(h.socket().closeCalls).toBe(1);
  });

  it('keeps pinging a socket that is answering', async () => {
    const h = await synced();
    h.intervals[0]?.();

    expect(h.socket().ofType('ping')).toHaveLength(1);
    expect(h.client.status).toBe('synced');

    // A pong counts as a sign of life, so the next check is happy too.
    h.socket().deliver({ t: 'pong' });
    h.intervals[0]?.();
    expect(h.client.status).toBe('synced');
  });

  it('stops retrying once it has been closed deliberately', async () => {
    const h = harness();
    (await h.connect()).open();
    h.client.close();

    expect(h.client.status).toBe('offline');
    h.client.connect();
    expect(h.sockets).toHaveLength(1);
  });
});
