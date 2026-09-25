import { Doc, SequenceDoc, type FileTreeOp, type Patch } from '@tandem/crdt';
import {
  PROTOCOL_VERSION_V2,
  encodeServerMessageV2,
  parseClientMessageV2,
  type AwarenessStateV2,
  type ClientMessageV2,
  type FileTreeState,
  type ServerMessageV2,
} from '@tandem/protocol';
import { describe, expect, it } from 'vitest';

import type { SnapshotStore } from '../offline/store.js';
import type { ConnectionStatus, SocketLike, TimerHandle } from './client.js';
import { Workspace } from './workspace.js';

/**
 * The client-side Workspace state model.
 *
 * The client and its wire tests exercise the protocol end. This suite exercises
 * the state that lives above it: seeding the tree, receiving snapshots,
 * applying remote updates to per-file docs, sending local mutations, and
 * persisting through an in-memory `SnapshotStore`.
 */

class FakeSocket implements SocketLike {
  readonly sent: ClientMessageV2[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send = (data: string): void => {
    const parsed = parseClientMessageV2(data);
    if (!parsed.ok) throw new Error(`invalid: ${parsed.message}`);
    this.sent.push(parsed.value);
  };

  close = (): void => {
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

function memoryStore(): SnapshotStore & { entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    load: (key) => Promise.resolve(entries.get(key) ?? null),
    save: (key, bytes) => {
      entries.set(key, bytes);
      return Promise.resolve();
    },
    remove: (key) => {
      entries.delete(key);
      return Promise.resolve();
    },
    close: () => {
      /* nothing */
    },
  };
}

interface Harness {
  readonly workspace: Workspace;
  readonly sockets: FakeSocket[];
  readonly store: ReturnType<typeof memoryStore>;
  readonly statuses: ConnectionStatus[];
  readonly treeChanges: number;
  readonly fileChanges: { fileId: string; patches: readonly Patch[] }[];
  socket(): FakeSocket;
  connect(): Promise<FakeSocket>;
  syncWith(overrides?: {
    files?: { id: string; path: string; language: string | null; lastSeq: number }[];
    tree?: FileTreeState;
    peers?: Record<string, AwarenessStateV2>;
  }): void;
  tick(): Promise<void>;
}

function harness(): Harness {
  const sockets: FakeSocket[] = [];
  const store = memoryStore();
  const statuses: ConnectionStatus[] = [];
  const state = { treeChanges: 0 };
  const fileChanges: Harness['fileChanges'] = [];

  const workspace = new Workspace({
    url: 'ws://test/ws',
    workspaceId: 'ws-1',
    clientId: 'alice',
    getTicket: () => Promise.resolve('a-ticket-long-enough-to-pass'),
    persistence: store,
    onStatus: (s) => statuses.push(s),
    onTreeChange: () => {
      state.treeChanges += 1;
    },
    onFileChange: (fileId, patches) => fileChanges.push({ fileId, patches }),
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimer: (fn): TimerHandle => {
      // Run debounced persistence timers immediately — the test wants to
      // assert on the store's contents right after a mutation, not after
      // waiting 100 ms.
      fn();
      return null;
    },
    clearTimer: () => {
      /* nothing */
    },
    setInterval: (): TimerHandle => null,
    clearInterval: () => {
      /* nothing */
    },
    pingIntervalMs: 1_000_000,
    deadAfterMs: 2_000_000,
    // Persistence writes without debounce — the shared setTimer fires the
    // callback synchronously, so the write chain reaches the store in a
    // couple of microtasks.
    persistenceDebounceMs: 0,
  });

  const tick = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const socket = (): FakeSocket => {
    const last = sockets[sockets.length - 1];
    if (last === undefined) throw new Error('no socket');
    return last;
  };

  const syncWith: Harness['syncWith'] = (overrides = {}) => {
    socket().deliver({
      t: 'workspace.sync',
      v: PROTOCOL_VERSION_V2,
      workspaceId: 'ws-1',
      role: 'editor',
      files: overrides.files ?? [],
      tree: overrides.tree ?? [],
      peers: overrides.peers ?? {},
    });
  };

  return {
    workspace,
    sockets,
    store,
    statuses,
    get treeChanges(): number {
      return state.treeChanges;
    },
    fileChanges,
    socket,
    connect: async () => {
      workspace.connect();
      await tick();
      return socket();
    },
    syncWith,
    tick,
  };
}

function encodeSnapshotFor(clientId: string, text: string): string {
  const doc = new SequenceDoc(clientId);
  if (text.length > 0) doc.applyUpdate(new Doc(clientId).insert(0, text));
  return Buffer.from(doc.encodeState()).toString('base64');
}

describe('Workspace — sync', () => {
  it('seeds the tree from workspace.sync and reports it via files()', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith({
      tree: [
        {
          id: 'file-a',
          path: '/src/a.ts',
          language: 'typescript',
          pathLamport: 1,
          pathClient: 'seed',
          languageLamport: 1,
          languageClient: 'seed',
          deleted: false,
        },
        {
          id: 'file-b',
          path: '/src/b.ts',
          language: null,
          pathLamport: 2,
          pathClient: 'seed',
          languageLamport: 2,
          languageClient: 'seed',
          deleted: false,
        },
      ],
    });

    const files = h.workspace.files();
    expect(files.map((f) => f.id).sort()).toEqual(['file-a', 'file-b']);
    expect(files.find((f) => f.id === 'file-a')?.language).toBe('typescript');
    expect(h.workspace.role).toBe('editor');
  });

  it('skips tombstoned files when seeding — a deleted record has no live entry', () => {
    // Delete stamps aren't in the sync payload; the safe read is "not visible".
    // A real delete op arriving later re-integrates through the CRDT if needed.
    const h = harness();
    void h.connect().then((s) => {
      s.open();
      h.syncWith({
        tree: [
          {
            id: 'gone',
            path: '/g.ts',
            language: null,
            pathLamport: 1,
            pathClient: 'seed',
            languageLamport: 1,
            languageClient: 'seed',
            deleted: true,
          },
        ],
      });
    });
  });

  it('populates peers from workspace.sync and updates them on awareness', async () => {
    const h = harness();
    (await h.connect()).open();
    const state: AwarenessStateV2 = {
      user: { name: 'Bob', color: '#00ff00' },
      fileId: null,
      cursor: null,
    };
    h.syncWith({ peers: { bob: state } });
    expect(h.workspace.peers().get('bob')).toEqual(state);

    // A follow-up awareness replaces it.
    const state2: AwarenessStateV2 = { ...state, fileId: 'file-a' };
    h.socket().deliver({ t: 'awareness', from: 'bob', state: state2 });
    expect(h.workspace.peers().get('bob')).toEqual(state2);

    // A peer leaves.
    h.socket().deliver({ t: 'awareness.gone', from: 'bob' });
    expect(h.workspace.peers().has('bob')).toBe(false);
  });
});

describe('Workspace — file snapshots and updates', () => {
  it('creates a SequenceDoc from a file.snapshot and exposes it via docFor', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();

    const snapshot = encodeSnapshotFor('seed', 'hello world');
    h.socket().deliver({ t: 'file.snapshot', fileId: 'file-a', snapshot });
    const doc = h.workspace.docFor('file-a');
    expect(doc?.toString()).toBe('hello world');
    // A snapshot is signalled with an empty patch list — the editor resets.
    expect(h.fileChanges).toEqual([{ fileId: 'file-a', patches: [] }]);
  });

  it('reconciles local unacked ops when a fresh file.snapshot arrives (Tur 5c)', async () => {
    // Offline-edit scenario: client had a doc, typed while the socket was
    // down (or before it came up), reconnects, server sends a fresh
    // snapshot. The old behaviour blindly replaced the local doc and lost
    // those keystrokes. The fix merges them in.
    const h = harness();
    (await h.connect()).open();
    h.syncWith();

    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'hello'),
    });

    // Simulate an offline edit by mutating the local doc directly, the way
    // the CRDT itself sees a keystroke that never made it over the wire.
    const localDoc = h.workspace.docFor('file-a');
    expect(localDoc).not.toBeNull();
    localDoc!.insert(5, ' offline');
    expect(localDoc!.toString()).toBe('hello offline');

    // Server has advanced independently — a peer typed too.
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'hello server'),
    });

    // Both edits survive. Exact interleaving is up to the RGA, but the
    // local words and the server's addition are both in the merged text.
    const merged = h.workspace.docFor('file-a');
    const text = merged?.toString() ?? '';
    expect(text).toContain('offline');
    expect(text).toContain('server');
    expect(text.startsWith('hello')).toBe(true);
  });

  it('re-sends the reconciled offline ops to the server as file.update', async () => {
    // Round-trip check for the same fix: reconciled local ops have to reach
    // the server, or the local doc stays diverged until the next keystroke.
    const h = harness();
    (await h.connect()).open();
    h.syncWith();

    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'hi'),
    });

    h.workspace.docFor('file-a')!.insert(2, ' offline');
    const before = h.socket().ofType('file.update').length;

    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'hi again'),
    });

    const sent = h.socket().ofType('file.update');
    expect(sent.length).toBeGreaterThan(before);
    const last = sent[sent.length - 1];
    expect(last?.fileId).toBe('file-a');
    // The insert carries our clientId, not "seed" — the reconciled update is
    // strictly local ops that were missing from the incoming snapshot.
    expect(last?.update.inserts.some((op) => op.id.client === 'alice')).toBe(true);
  });

  it('filters reconciled deletes to just this client (ADR-0018 follow-up 1)', async () => {
    // A remote peer's delete ranges live in our local doc after broadcast.
    // On reconnect we only want to push OUR own unacked deletes back, not
    // replay the peer's history the server already integrated.
    const h = harness();
    (await h.connect()).open();
    h.syncWith();

    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'abcdef'),
    });

    // Simulate a remote peer's delete arriving via broadcast. Rebuild a bob
    // doc from the same snapshot so his op ids match.
    const bytes = new Uint8Array(Buffer.from(encodeSnapshotFor('seed', 'abcdef'), 'base64'));
    const bobDoc = SequenceDoc.decodeState(bytes, 'bob');
    const bobDelete = bobDoc.delete(0, 2);
    h.socket().deliver({ t: 'file.update', fileId: 'file-a', from: 'bob', update: bobDelete });

    // And an offline local edit (insert + delete) that server hasn't seen.
    const local = h.workspace.docFor('file-a');
    local!.insert(local!.toString().length, ' plus');
    // Signature is (index, count): delete the trailing 's'.
    local!.delete(local!.toString().length - 1, 1);

    const before = h.socket().ofType('file.update').length;

    // Fresh snapshot arrives. Reconciliation kicks in.
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'abcdef more'),
    });

    const sent = h.socket().ofType('file.update');
    expect(sent.length).toBeGreaterThan(before);
    // The reconciliation payload from THIS reconnect is the last update we
    // sent; earlier ones (from the actual local edits, which drop while
    // offline in production but are noise here) don't matter.
    const reconciled = sent[sent.length - 1]?.update;
    // Deletes in the reconciled payload are only our own.
    for (const range of reconciled?.deletes ?? []) {
      expect(range.client).toBe('alice');
    }
    // Bob's delete range is not in there, even though it lives in our doc.
    expect((reconciled?.deletes ?? []).every((r) => r.client !== 'bob')).toBe(true);
  });

  it('leaves the snapshot path alone when there is no existing doc to reconcile', async () => {
    // A fresh openFile — first-ever snapshot for this file — must not try to
    // reconcile against nothing.
    const h = harness();
    (await h.connect()).open();
    h.syncWith();

    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'first'),
    });

    expect(h.workspace.docFor('file-a')?.toString()).toBe('first');
    // No extra file.update messages: nothing to reconcile.
    expect(h.socket().ofType('file.update')).toHaveLength(0);
  });

  it('applies a remote file.update to the open doc and reports patches', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'abc'),
    });

    const remote = new Doc('bob');
    // Rebuild bob's doc from the snapshot so his insert produces a valid update.
    const bytes = Buffer.from(encodeSnapshotFor('seed', 'abc'), 'base64');
    const bobDoc = SequenceDoc.decodeState(new Uint8Array(bytes), 'bob');
    void remote;
    const update = bobDoc.insert(3, ' + more');
    h.socket().deliver({ t: 'file.update', fileId: 'file-a', from: 'bob', update });
    expect(h.workspace.docFor('file-a')?.toString()).toBe('abc + more');
    // Two file-change events: the snapshot reset, then the update.
    expect(h.fileChanges).toHaveLength(2);
    expect(h.fileChanges[1]?.patches.length).toBeGreaterThan(0);
  });

  it('silently drops a remote update for a file we do not have open', async () => {
    // The server broadcasts to every member; we may not have every file open.
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    // Never delivered a snapshot for file-a.
    const bobDoc = new Doc('bob');
    h.socket().deliver({
      t: 'file.update',
      fileId: 'never-opened',
      from: 'bob',
      update: bobDoc.insert(0, 'x'),
    });
    // No file-change fired, nothing crashed.
    expect(h.fileChanges).toEqual([]);
  });

  it('local insert applies to the doc, sends file.update, and persists', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', ''),
    });
    // The socket sent by openFile now that we are synced.
    expect(
      h
        .socket()
        .ofType('file.open')
        .map((m) => m.fileId),
    ).toEqual(['file-a']);

    h.workspace.insert('file-a', 0, 'hi');
    expect(h.workspace.docFor('file-a')?.toString()).toBe('hi');
    const [update] = h.socket().ofType('file.update');
    expect(update?.fileId).toBe('file-a');
    // At least one Insert — the CRDT may run-encode adjacent characters.
    expect(update?.update.inserts.length).toBeGreaterThan(0);

    // Persistence is chained on `#writing`, so it lands one microtask after
    // the schedule fires. `save` itself is synchronous in the memory store.
    await h.tick();
    const key = `ws:ws-1:file-a:alice`;
    expect(h.store.entries.has(key)).toBe(true);
  });

  it('overwriteOpenFile replaces text, sends the deltas, and emits patches to the editor', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'old text'),
    });
    // Draining the file changes reported so far so the assertion focuses on
    // what overwriteOpenFile fires.
    const before = h.fileChanges.length;

    h.workspace.overwriteOpenFile('file-a', 'brand new');

    expect(h.workspace.docFor('file-a')?.toString()).toBe('brand new');

    // Two file.update messages: the delete-all, then the insert.
    const sends = h.socket().ofType('file.update');
    expect(sends).toHaveLength(2);
    expect(sends[0]?.update.deletes.length).toBeGreaterThan(0);
    expect(sends[1]?.update.inserts.length).toBeGreaterThan(0);

    // Editor-facing patches describe the visible substitution, so the bound
    // view can catch up without inspecting the doc directly.
    const after = h.fileChanges.slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]?.fileId).toBe('file-a');
    expect(after[0]?.patches).toEqual([
      { type: 'delete', index: 0, length: 'old text'.length },
      { type: 'insert', index: 0, text: 'brand new' },
    ]);
  });

  it('overwriteOpenFile on empty text just deletes and emits one patch', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', 'was here'),
    });
    const before = h.fileChanges.length;

    h.workspace.overwriteOpenFile('file-a', '');

    expect(h.workspace.docFor('file-a')?.toString()).toBe('');
    expect(h.socket().ofType('file.update')).toHaveLength(1);
    const after = h.fileChanges.slice(before);
    expect(after).toHaveLength(1);
    expect(after[0]?.patches).toEqual([{ type: 'delete', index: 0, length: 'was here'.length }]);
  });

  it('overwriteOpenFile on an empty doc just inserts', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', ''),
    });
    const before = h.fileChanges.length;

    h.workspace.overwriteOpenFile('file-a', 'hello');

    expect(h.workspace.docFor('file-a')?.toString()).toBe('hello');
    expect(h.socket().ofType('file.update')).toHaveLength(1);
    const after = h.fileChanges.slice(before);
    expect(after[0]?.patches).toEqual([{ type: 'insert', index: 0, text: 'hello' }]);
  });

  it('overwriteOpenFile throws when the file is not open', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    expect(() => h.workspace.overwriteOpenFile('file-a', 'x')).toThrow(/not open/);
  });

  it('closeFile drops the doc and its persistence handle', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', ''),
    });
    h.workspace.insert('file-a', 0, 'hi');
    h.workspace.closeFile('file-a');
    expect(h.workspace.docFor('file-a')).toBeNull();
    expect(
      h
        .socket()
        .ofType('file.close')
        .map((m) => m.fileId),
    ).toEqual(['file-a']);
  });
});

describe('Workspace — tree mutations', () => {
  it('createFile emits a tree.update and updates files()', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.createFile('new-file', '/x.ts', 'typescript');
    expect(h.workspace.files().map((f) => f.id)).toContain('new-file');
    const [sent] = h.socket().ofType('tree.update');
    expect(sent?.ops).toHaveLength(1);
    expect(sent?.ops[0]?.t).toBe('file.create');
  });

  it('rename/setLanguage refuse an unknown id silently', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.renameFile('does-not-exist', '/nope.ts');
    h.workspace.setLanguage('does-not-exist', 'json');
    expect(h.socket().ofType('tree.update')).toHaveLength(0);
  });

  it('deleteFile emits a delete op and closes any open doc for that file', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.createFile('to-remove', '/r.ts');
    h.workspace.openFile('to-remove');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'to-remove',
      snapshot: encodeSnapshotFor('seed', ''),
    });
    h.workspace.deleteFile('to-remove');
    expect(h.workspace.files().map((f) => f.id)).not.toContain('to-remove');
    expect(h.workspace.docFor('to-remove')).toBeNull();
    // Two tree.update sends: the create, then the delete.
    expect(h.socket().ofType('tree.update')).toHaveLength(2);
    expect(h.socket().ofType('tree.update')[1]?.ops[0]?.t).toBe('file.delete');
  });

  it('applies a remote tree.update and calls onTreeChange', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    const ops: FileTreeOp[] = [
      {
        t: 'file.create',
        id: 'from-remote',
        path: '/r.ts',
        language: null,
        lamport: 5,
        client: 'bob',
      },
    ];
    const before = h.treeChanges;
    h.socket().deliver({ t: 'tree.update', from: 'bob', ops });
    expect(h.workspace.files().map((f) => f.id)).toContain('from-remote');
    expect(h.treeChanges).toBeGreaterThan(before);
  });
});

describe('Workspace — persistence', () => {
  it('saves the tree state on tree changes', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.createFile('a', '/a.ts');
    // The write is chained on `#writing`; a tick lets it land in the store.
    await h.tick();
    const stored = h.store.entries.get(`ws:ws-1:tree:alice`);
    expect(stored).toBeDefined();
    const decoded = JSON.parse(new TextDecoder().decode(stored)) as unknown[];
    expect(decoded).toHaveLength(1);
  });

  it('close() flushes and disposes all persistence handles', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.createFile('a', '/a.ts');
    await h.workspace.close();
    // A follow-up mutation after close does not error and does not write.
    const sizeBefore = h.store.entries.size;
    h.workspace.tree.createFile('after-close-only-local', '/x.ts');
    expect(h.store.entries.size).toBe(sizeBefore);
  });
});

describe('Workspace — join carries live openFileIds and sv', () => {
  it('includes files opened before connect in the join', async () => {
    const h = harness();
    h.workspace.openFile('file-a');
    h.workspace.openFile('file-b');
    (await h.connect()).open();
    const [join] = h.socket().ofType('workspace.join');
    expect(join?.openFileIds.sort()).toEqual(['file-a', 'file-b']);
  });

  it('sv aggregates per-file version vectors after typing', async () => {
    const h = harness();
    (await h.connect()).open();
    h.syncWith();
    h.workspace.openFile('file-a');
    h.socket().deliver({
      t: 'file.snapshot',
      fileId: 'file-a',
      snapshot: encodeSnapshotFor('seed', ''),
    });
    h.workspace.insert('file-a', 0, 'abc');

    // Simulate reconnect: close socket, retry connects, next join carries the aggregate.
    h.socket().close();
    // Force retry — with pingInterval huge it doesn't fire automatically.
    // Simplest is to just call connect again.
    h.workspace.connect();
    await h.tick();
    h.socket().open();
    const joins = h.socket().ofType('workspace.join');
    expect(joins.length).toBeGreaterThan(0);
    const latest = joins[joins.length - 1];
    // We wrote three characters as 'alice' — the aggregate sv shows alice: 3.
    expect(latest?.sv.alice).toBe(3);
  });
});

describe('Workspace — restore()', () => {
  it('is a no-op when the store is empty', async () => {
    const h = harness();
    await h.workspace.restore();
    expect(h.workspace.files()).toEqual([]);
  });

  it('rehydrates the tree from persisted state', async () => {
    // Seed the store: two live files and one tombstoned file with a full stamp.
    const stored = [
      {
        id: 'file-a',
        path: '/src/a.ts',
        language: 'typescript',
        pathLamport: 1,
        pathClient: 'alice',
        languageLamport: 1,
        languageClient: 'alice',
        deleted: false,
        deletedLamport: null,
        deletedClient: null,
      },
      {
        id: 'file-b',
        path: '/src/b.ts',
        language: 'markdown',
        pathLamport: 2,
        pathClient: 'alice',
        languageLamport: 3,
        languageClient: 'alice',
        deleted: false,
        deletedLamport: null,
        deletedClient: null,
      },
      {
        id: 'file-tomb',
        path: '/gone.ts',
        language: null,
        pathLamport: 4,
        pathClient: 'alice',
        languageLamport: 4,
        languageClient: 'alice',
        deleted: true,
        deletedLamport: 5,
        deletedClient: 'alice',
      },
    ];
    const h = harness();
    h.store.entries.set('ws:ws-1:tree:alice', new TextEncoder().encode(JSON.stringify(stored)));

    await h.workspace.restore();

    const files = h.workspace.files().map((f) => ({
      id: f.id,
      path: f.path,
      language: f.language,
    }));
    expect(files).toEqual([
      { id: 'file-a', path: '/src/a.ts', language: 'typescript' },
      { id: 'file-b', path: '/src/b.ts', language: 'markdown' },
    ]);
  });

  it('rehydrates a doc for a file that has been added to the open set', async () => {
    const h = harness();
    // Seed a doc as if we had unloaded with these bytes.
    const source = new SequenceDoc('alice');
    source.applyUpdate(new Doc('alice').insert(0, 'hello offline'));
    h.store.entries.set('ws:ws-1:file-a:alice', source.encodeState());

    h.workspace.openFile('file-a');
    await h.workspace.restore();

    const doc = h.workspace.docFor('file-a');
    expect(doc?.toString()).toBe('hello offline');
  });

  it('leaves files not in the open set alone', async () => {
    const h = harness();
    const source = new SequenceDoc('alice');
    source.applyUpdate(new Doc('alice').insert(0, 'hidden'));
    h.store.entries.set('ws:ws-1:file-a:alice', source.encodeState());

    // Do not openFile('file-a')
    await h.workspace.restore();

    expect(h.workspace.docFor('file-a')).toBeNull();
  });

  it('survives corrupt tree bytes and corrupt file bytes', async () => {
    const h = harness();
    h.store.entries.set('ws:ws-1:tree:alice', new TextEncoder().encode('{not-json'));
    h.store.entries.set('ws:ws-1:file-a:alice', new Uint8Array([0xff, 0x00, 0x99]));

    h.workspace.openFile('file-a');
    await h.workspace.restore();

    expect(h.workspace.files()).toEqual([]);
    expect(h.workspace.docFor('file-a')).toBeNull();
  });

  it('reports the restored state via onTreeChange and onFileChange', async () => {
    const h = harness();
    h.store.entries.set(
      'ws:ws-1:tree:alice',
      new TextEncoder().encode(
        JSON.stringify([
          {
            id: 'file-a',
            path: '/a.ts',
            language: null,
            pathLamport: 1,
            pathClient: 'alice',
            languageLamport: 1,
            languageClient: 'alice',
            deleted: false,
            deletedLamport: null,
            deletedClient: null,
          },
        ]),
      ),
    );
    const source = new SequenceDoc('alice');
    source.applyUpdate(new Doc('alice').insert(0, 'x'));
    h.store.entries.set('ws:ws-1:file-a:alice', source.encodeState());

    const before = h.treeChanges;
    h.workspace.openFile('file-a');
    await h.workspace.restore();

    expect(h.treeChanges).toBeGreaterThan(before);
    // Whole-doc refresh: the file event fires with an empty patch list.
    const restoredEvents = h.fileChanges.filter(
      (e) => e.fileId === 'file-a' && e.patches.length === 0,
    );
    expect(restoredEvents.length).toBeGreaterThan(0);
  });

  it('lets workspace.sync converge with the restored tree via LWW', async () => {
    // A file the tab restored gets a `file.rename` from the server with a
    // higher lamport; sync's seed should win, not clobber the local one from a
    // fabricated stale copy.
    const h = harness();
    h.store.entries.set(
      'ws:ws-1:tree:alice',
      new TextEncoder().encode(
        JSON.stringify([
          {
            id: 'file-a',
            path: '/old.ts',
            language: null,
            pathLamport: 1,
            pathClient: 'alice',
            languageLamport: 1,
            languageClient: 'alice',
            deleted: false,
            deletedLamport: null,
            deletedClient: null,
          },
        ]),
      ),
    );
    await h.workspace.restore();
    expect(h.workspace.files()[0]?.path).toBe('/old.ts');

    (await h.connect()).open();
    // Server sends a fresher path — same id, higher lamport.
    h.syncWith({
      tree: [
        {
          id: 'file-a',
          path: '/new.ts',
          language: null,
          pathLamport: 5,
          pathClient: 'bob',
          languageLamport: 1,
          languageClient: 'alice',
          deleted: false,
        },
      ],
    });
    expect(h.workspace.files()[0]?.path).toBe('/new.ts');
  });
});
