import { Doc, SequenceDoc, type FileTreeOp, type Update, type VersionVector } from '@tandem/crdt';
import {
  ERROR_CODES,
  PROTOCOL_VERSION_V2,
  encodeServerMessageV2,
  parseClientMessageV2,
  type AwarenessStateV2,
  type ClientMessageV2,
  type ServerMessageV2,
} from '@tandem/protocol';
import { describe, expect, it } from 'vitest';

import {
  WorkspaceClient,
  type ConnectionStatus,
  type SocketLike,
  type TimerHandle,
} from './client.js';

/**
 * The v2 workspace client, driven through a fake socket.
 *
 * The handshake is the interesting part — the same message shape drives a
 * first connect, a reconnect after being offline, and a catch-up after a
 * partition. Every one of them goes through `workspace.join`, so if that
 * frame drifts everything else is quietly wrong.
 */

class FakeSocket implements SocketLike {
  readonly sent: ClientMessageV2[] = [];
  closeCalls = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send = (data: string): void => {
    const parsed = parseClientMessageV2(data);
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

  deliver(message: ServerMessageV2): void {
    this.onmessage?.({ data: encodeServerMessageV2(message) });
  }

  ofType<T extends ClientMessageV2['t']>(type: T): Extract<ClientMessageV2, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ClientMessageV2, { t: T }> => m.t === type);
  }
}

interface Harness {
  readonly client: WorkspaceClient;
  readonly sockets: FakeSocket[];
  readonly snapshots: { fileId: string; snapshot: Uint8Array }[];
  readonly fileUpdates: { fileId: string; from: string; update: Update }[];
  readonly treeUpdates: { from: string; ops: readonly FileTreeOp[] }[];
  readonly peers: { from: string; state: AwarenessStateV2 }[];
  readonly gone: string[];
  readonly statuses: ConnectionStatus[];
  readonly errors: { code: string; message: string }[];
  readonly ticketRequests: number[];
  readonly pendingCounts: number[];
  readonly intervals: (() => void)[];
  readonly timers: (() => void)[];
  openFileIds: string[];
  sv: VersionVector;
  socket(): FakeSocket;
  connect(): Promise<FakeSocket>;
  tick(): Promise<void>;
}

interface HarnessOverrides {
  readonly clientId?: string;
  readonly getTicket?: () => Promise<string>;
  readonly onStale?: () => void;
}

function harness(overrides: HarnessOverrides = {}): Harness {
  const sockets: FakeSocket[] = [];
  const snapshots: Harness['snapshots'] = [];
  const fileUpdates: Harness['fileUpdates'] = [];
  const treeUpdates: Harness['treeUpdates'] = [];
  const peers: Harness['peers'] = [];
  const gone: string[] = [];
  const statuses: ConnectionStatus[] = [];
  const errors: Harness['errors'] = [];
  const ticketRequests: number[] = [];
  const pendingCounts: number[] = [];
  const intervals: (() => void)[] = [];
  const timers: (() => void)[] = [];
  const state = {
    openFileIds: [] as string[],
    sv: {} as VersionVector,
  };

  const client = new WorkspaceClient({
    url: 'ws://test/ws2',
    workspaceId: 'ws-1',
    clientId: overrides.clientId ?? 'alice',
    getTicket:
      overrides.getTicket ??
      (() => {
        ticketRequests.push(Date.now());
        return Promise.resolve('a-ticket-long-enough-to-pass');
      }),
    openFileIds: () => state.openFileIds,
    getVersionVector: () => state.sv,
    onSync: () => {
      /* nothing to record here — sync arrival is observed via status */
    },
    onFileSnapshot: (fileId, snapshot) => snapshots.push({ fileId, snapshot }),
    onFileUpdate: (fileId, from, update) => fileUpdates.push({ fileId, from, update }),
    onTreeUpdate: (from, ops) => treeUpdates.push({ from, ops }),
    onPeerAwareness: (from, s) => peers.push({ from, state: s }),
    onPeerGone: (from) => gone.push(from),
    onStatus: (s) => statuses.push(s),
    onError: (code, message) => errors.push({ code, message }),
    onPending: (count) => pendingCounts.push(count),
    ...(overrides.onStale === undefined ? {} : { onStale: overrides.onStale }),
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
    client,
    sockets,
    snapshots,
    fileUpdates,
    treeUpdates,
    peers,
    gone,
    statuses,
    errors,
    ticketRequests,
    pendingCounts,
    intervals,
    timers,
    get openFileIds(): string[] {
      return state.openFileIds;
    },
    set openFileIds(next: string[]) {
      state.openFileIds = next;
    },
    get sv(): VersionVector {
      return state.sv;
    },
    set sv(next: VersionVector) {
      state.sv = next;
    },
    socket,
    connect: async () => {
      client.connect();
      await tick();
      return socket();
    },
    tick,
  };
}

/** A harness that has finished the workspace.sync handshake. */
function syncMessage(overrides: Partial<Parameters<typeof buildSync>[0]> = {}): ServerMessageV2 {
  return buildSync(overrides);
}

function buildSync(
  overrides: {
    workspaceId?: string;
    role?: 'owner' | 'editor' | 'viewer';
    files?: { id: string; path: string; language: string | null; lastSeq: number }[];
  } = {},
): ServerMessageV2 {
  return {
    t: 'workspace.sync',
    v: PROTOCOL_VERSION_V2,
    workspaceId: overrides.workspaceId ?? 'ws-1',
    role: overrides.role ?? 'editor',
    files: overrides.files ?? [],
    tree: [],
    peers: {},
  };
}

async function synced(overrides: HarnessOverrides = {}): Promise<Harness> {
  const h = harness(overrides);
  (await h.connect()).open();
  h.socket().deliver(syncMessage());
  return h;
}

describe('WorkspaceClient — handshake', () => {
  it('sends workspace.join with its clientId, sv and openFileIds when the socket opens', async () => {
    const h = harness();
    h.sv = { alice: 3, bob: 5 };
    h.openFileIds = ['file-a', 'file-b'];
    (await h.connect()).open();

    const [join] = h.socket().ofType('workspace.join');
    expect(join).toMatchObject({
      v: PROTOCOL_VERSION_V2,
      workspaceId: 'ws-1',
      clientId: 'alice',
      ticket: 'a-ticket-long-enough-to-pass',
    });
    expect(join?.sv).toEqual({ alice: 3, bob: 5 });
    expect(join?.openFileIds).toEqual(['file-a', 'file-b']);
  });

  it('reads openFileIds at handshake time, not at construction', async () => {
    // The tab may have opened a new file between construction and connect;
    // the join must reflect the current set, not a stale snapshot.
    const h = harness();
    h.openFileIds = ['file-a'];
    (await h.connect()).open();
    expect(h.socket().ofType('workspace.join')[0]?.openFileIds).toEqual(['file-a']);
  });

  it('reports connecting then synced through the status callback', async () => {
    const h = harness();
    (await h.connect()).open();
    h.socket().deliver(syncMessage());
    expect(h.statuses).toEqual(['connecting', 'synced']);
  });

  it('decodes base64 file.snapshot bytes and hands them to onFileSnapshot', async () => {
    // Server encodes SequenceDoc state as base64; the client turns it back to
    // bytes before the caller sees it.
    const h = await synced();
    const doc = new SequenceDoc('alice');
    doc.applyUpdate(new Doc('alice').insert(0, 'hello world'));
    const bytes = doc.encodeState();
    const base64 = Buffer.from(bytes).toString('base64');
    h.socket().deliver({ t: 'file.snapshot', fileId: 'file-a', snapshot: base64 });
    expect(h.snapshots).toHaveLength(1);
    expect(h.snapshots[0]?.fileId).toBe('file-a');
    // Round-trip: what the caller receives decodes back to the same doc state.
    const restored = SequenceDoc.decodeState(h.snapshots[0]!.snapshot, 'bob');
    expect(restored.toString()).toBe('hello world');
  });
});

describe('WorkspaceClient — file ops', () => {
  it('acks a file.update by decrementing the pending counter', async () => {
    const h = await synced();
    const doc = new Doc('alice');
    const update = doc.insert(0, 'hi');
    h.client.sendFileUpdate('file-a', update);
    expect(h.pendingCounts).toEqual([1]);
    h.socket().deliver({ t: 'file.ack', fileId: 'file-a', mid: 0 });
    expect(h.pendingCounts).toEqual([1, 0]);
  });

  it('drops a file.update while offline; the doc still holds it for the next handshake', () => {
    const h = harness();
    // Offline: never opened.
    h.client.sendFileUpdate('file-a', new Doc('alice').insert(0, 'x'));
    expect(h.sockets).toHaveLength(0);
    expect(h.pendingCounts).toEqual([]);
  });

  it('forwards a remote file.update to onFileUpdate with fileId and from', async () => {
    const h = await synced();
    const remote = new Doc('bob');
    const update = remote.insert(0, 'ok');
    h.socket().deliver({ t: 'file.update', fileId: 'file-a', from: 'bob', update });
    expect(h.fileUpdates).toHaveLength(1);
    expect(h.fileUpdates[0]?.from).toBe('bob');
    expect(h.fileUpdates[0]?.fileId).toBe('file-a');
    expect(h.fileUpdates[0]?.update.inserts).toHaveLength(1);
  });

  it('sends file.open when synced, buffers before that and replays on sync', async () => {
    const h = harness();
    // Ask to open before we have a socket. Should buffer.
    h.client.openFile('file-a');
    (await h.connect()).open();
    // Not yet synced; only join has been sent, no file.open.
    expect(h.socket().ofType('file.open')).toHaveLength(0);
    h.socket().deliver(syncMessage());
    // Now the buffered open has been sent.
    expect(
      h
        .socket()
        .ofType('file.open')
        .map((m) => m.fileId),
    ).toEqual(['file-a']);

    // A further openFile while synced sends immediately.
    h.client.openFile('file-b');
    expect(
      h
        .socket()
        .ofType('file.open')
        .map((m) => m.fileId),
    ).toEqual(['file-a', 'file-b']);
  });

  it('closeFile removes a pending open so a reconnect does not resubscribe', async () => {
    const h = harness();
    h.client.openFile('file-a');
    h.client.closeFile('file-a');
    (await h.connect()).open();
    h.socket().deliver(syncMessage());
    expect(h.socket().ofType('file.open')).toHaveLength(0);
    expect(h.socket().ofType('file.close')).toHaveLength(0);
  });
});

describe('WorkspaceClient — tree ops', () => {
  it('sends a tree.update with a fresh mid and acks it', async () => {
    const h = await synced();
    const ops: FileTreeOp[] = [
      {
        t: 'file.create',
        id: 'file-a',
        path: '/x.ts',
        language: null,
        lamport: 1,
        client: 'alice',
      },
    ];
    h.client.sendTreeUpdate(ops);
    const [sent] = h.socket().ofType('tree.update');
    expect(sent?.ops).toEqual(ops);
    expect(sent?.mid).toBe(0);
    expect(h.pendingCounts).toEqual([1]);
    h.socket().deliver({ t: 'tree.ack', mid: 0 });
    expect(h.pendingCounts).toEqual([1, 0]);
  });

  it('forwards a remote tree.update to onTreeUpdate', async () => {
    const h = await synced();
    const ops: FileTreeOp[] = [
      { t: 'file.rename', id: 'file-a', path: '/y.ts', lamport: 2, client: 'bob' },
    ];
    h.socket().deliver({ t: 'tree.update', from: 'bob', ops });
    expect(h.treeUpdates).toEqual([{ from: 'bob', ops }]);
  });

  it('does not send an empty tree.update', async () => {
    const h = await synced();
    h.client.sendTreeUpdate([]);
    expect(h.socket().ofType('tree.update')).toHaveLength(0);
  });
});

describe('WorkspaceClient — awareness', () => {
  const state: AwarenessStateV2 = {
    user: { name: 'Alice', color: '#ff8800' },
    fileId: 'file-a',
    cursor: null,
  };

  it('sends the current awareness on sync when one has been set', async () => {
    const h = harness();
    h.client.sendAwareness(state);
    (await h.connect()).open();
    // Nothing sent before sync — presence has no meaning without a session on the server.
    expect(h.socket().ofType('awareness')).toHaveLength(0);
    h.socket().deliver(syncMessage());
    expect(
      h
        .socket()
        .ofType('awareness')
        .map((m) => m.state),
    ).toEqual([state]);
  });

  it('forwards remote awareness and awareness.gone', async () => {
    const h = await synced();
    h.socket().deliver({ t: 'awareness', from: 'bob', state });
    h.socket().deliver({ t: 'awareness.gone', from: 'bob' });
    expect(h.peers).toEqual([{ from: 'bob', state }]);
    expect(h.gone).toEqual(['bob']);
  });
});

describe('WorkspaceClient — errors and lifecycle', () => {
  it('reports errors from the server', async () => {
    const h = await synced();
    h.socket().deliver({ t: 'error', code: 'file_not_found', message: 'missing' });
    expect(h.errors).toEqual([{ code: 'file_not_found', message: 'missing' }]);
  });

  it('calls onStale when the server signals stale_replica', async () => {
    let staled = false;
    const h = await synced({
      onStale: () => {
        staled = true;
      },
    });
    h.socket().deliver({
      t: 'error',
      code: ERROR_CODES.staleReplica,
      message: 'too far behind',
    });
    expect(staled).toBe(true);
    // A stale-replica signal does NOT also go through onError — it has its own path.
    expect(h.errors.some((e) => e.code === ERROR_CODES.staleReplica)).toBe(false);
  });

  it('reports offline and schedules a retry after the socket closes', async () => {
    const h = await synced();
    h.socket().close();
    expect(h.statuses).toEqual(['connecting', 'synced', 'offline']);
    expect(h.timers).toHaveLength(1);

    // Firing the retry timer starts a new connection attempt.
    const retry = h.timers[0];
    expect(retry).toBeDefined();
    retry?.();
    await h.tick();
    expect(h.sockets.length).toBeGreaterThan(1);
  });

  it('asks for a fresh ticket on every reconnect', async () => {
    // Otherwise a cached ticket would fail exactly when it is needed —
    // after a long outage, since tickets are single-use and 30s TTL.
    const h = await synced();
    h.socket().close();
    h.timers[0]?.();
    await h.tick();
    expect(h.ticketRequests.length).toBeGreaterThanOrEqual(2);
  });

  it('close() stops the retry loop and does not open more sockets', async () => {
    const h = await synced();
    h.socket().close();
    h.client.close();
    h.timers[0]?.();
    await h.tick();
    // Only the two sockets from the initial connect + the close; no new one from close-then-retry.
    expect(h.sockets).toHaveLength(1);
  });

  it('reports errors from parse failures instead of crashing', async () => {
    const h = await synced();
    // Deliver something the schema will refuse.
    h.socket().onmessage?.({ data: '{not json' });
    expect(h.errors.length).toBeGreaterThan(0);
  });
});
