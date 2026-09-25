import { randomUUID } from 'node:crypto';

import { Doc, SequenceDoc, type Update } from '@tandem/crdt';
import type { AwarenessStateV2, FileTreeOp } from '@tandem/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users } from '../db/schema.js';
import { WorkspaceFileStore } from './file-store.js';
import { WorkspaceRepository } from './repository.js';
import { WorkspaceRoom, WorkspaceRoomError, type WorkspaceRoomMember } from './room.js';

/**
 * The workspace room, end to end against a real Postgres.
 *
 * The tree/CRDT layers are unit-tested elsewhere; this suite exercises what the
 * room does *with* them — membership, broadcast fanout, per-file batching, the
 * open/close bookkeeping and the tree write path. A real database is required
 * because the room delegates persistence to the repository and the store, and
 * the correctness argument for those depends on transactions and row locks (see
 * ADR-0005 and the two suites in `workspaces/`).
 */

let pg: TestDb;
let repo: WorkspaceRepository;
let store: WorkspaceFileStore;
let owner: string;

class FakeMember implements WorkspaceRoomMember {
  readonly clientId: string;
  readonly sent: {
    fileUpdate: { fileId: string; from: string; update: Update }[];
    treeUpdate: { from: string; ops: FileTreeOp[] }[];
    fileSnapshot: { fileId: string; snapshot: Uint8Array }[];
    fileAck: { fileId: string; mid: number }[];
    treeAck: number[];
    awareness: { from: string; state: AwarenessStateV2 }[];
    awarenessGone: string[];
    failures: string[];
  } = {
    fileUpdate: [],
    treeUpdate: [],
    fileSnapshot: [],
    fileAck: [],
    treeAck: [],
    awareness: [],
    awarenessGone: [],
    failures: [],
  };

  constructor(clientId: string) {
    this.clientId = clientId;
  }

  sendFileUpdate(fileId: string, from: string, update: Update): void {
    this.sent.fileUpdate.push({ fileId, from, update });
  }
  sendTreeUpdate(from: string, ops: readonly FileTreeOp[]): void {
    this.sent.treeUpdate.push({ from, ops: [...ops] });
  }
  sendFileSnapshot(fileId: string, snapshot: Uint8Array): void {
    this.sent.fileSnapshot.push({ fileId, snapshot });
  }
  sendFileAck(fileId: string, mid: number): void {
    this.sent.fileAck.push({ fileId, mid });
  }
  sendTreeAck(mid: number): void {
    this.sent.treeAck.push(mid);
  }
  sendAwareness(from: string, state: AwarenessStateV2): void {
    this.sent.awareness.push({ from, state });
  }
  sendAwarenessGone(from: string): void {
    this.sent.awarenessGone.push(from);
  }
  fail(message: string): void {
    this.sent.failures.push(message);
  }
}

function makeAwareness(fileId: string | null, name = 'A'): AwarenessStateV2 {
  return {
    user: { name, color: '#ff0000' },
    fileId,
    cursor: null,
  };
}

async function newWorkspace(title = 'ws'): Promise<string> {
  const created = await repo.create(owner, title);
  return created.id;
}

async function newRoom(
  workspaceId: string,
  overrides?: Partial<Parameters<typeof WorkspaceRoom.load>[3]>,
): Promise<WorkspaceRoom> {
  return WorkspaceRoom.load(
    workspaceId,
    `server:test`,
    { repository: repo, store },
    { flushMs: 5, ...overrides },
  );
}

async function seedFile(
  room: WorkspaceRoom,
  workspaceId: string,
  clientId: string,
  path: string,
  language: string | null = null,
): Promise<string> {
  const fid = randomUUID();
  const op: FileTreeOp = {
    t: 'file.create',
    id: fid,
    path,
    language,
    lamport: 1,
    client: clientId,
  };
  // Persist through the repo so the derived state row exists and file.open works.
  await repo.applyTreeOps(workspaceId, clientId, [op]);
  // Integrate into the room's in-memory tree so `openFile` sees it.
  room.applyRemoteTreeOps([op], 1);
  // The apply above uses the "remote" path, which fans out; drain those artefacts
  // from any pre-existing members. Tests that seed before joining are unaffected.
  return fid;
}

beforeAll(async () => {
  pg = await createTestDb('workspace-room');
  repo = new WorkspaceRepository(pg.db);
  store = new WorkspaceFileStore(pg.db);
  const [created] = await pg.db
    .insert(users)
    .values({ email: 'owner@example.com', passwordHash: 'x', displayName: 'Owner' })
    .returning();
  if (created === undefined) throw new Error('could not create owner');
  owner = created.id;
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

const roomsCreated: WorkspaceRoom[] = [];
afterEach(async () => {
  await Promise.all(roomsCreated.map((room) => room.flushAll().catch(() => undefined)));
  roomsCreated.length = 0;
});

async function room(workspaceId: string): Promise<WorkspaceRoom> {
  const r = await newRoom(workspaceId);
  roomsCreated.push(r);
  return r;
}

// ------------------------------------------------------------------- membership

describe('WorkspaceRoom — membership', () => {
  it('loads an empty workspace and tracks members', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    expect(r.memberCount).toBe(0);
    expect(r.syncSnapshot().files).toEqual([]);

    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);
    expect(r.memberCount).toBe(2);

    r.leave(alice);
    expect(r.memberCount).toBe(1);
  });

  it('rebuilds the in-memory tree from the op log on load', async () => {
    const w = await newWorkspace();
    const clientId = 'A';
    const fid = randomUUID();
    await repo.applyTreeOps(w, clientId, [
      {
        t: 'file.create',
        id: fid,
        path: '/app.ts',
        language: 'typescript',
        lamport: 1,
        client: clientId,
      },
    ]);

    // A fresh room, loaded after the tree op landed in Postgres.
    const r = await room(w);
    const snapshot = r.syncSnapshot();
    expect(snapshot.files).toHaveLength(1);
    expect(snapshot.files[0]).toMatchObject({ id: fid, path: '/app.ts', language: 'typescript' });
    expect(snapshot.tree).toHaveLength(1);
  });
});

// ------------------------------------------------------------------- tree ops

describe('WorkspaceRoom — tree ops', () => {
  it('acks the sender, integrates the op and fans out to other members', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);

    const fid = randomUUID();
    const op: FileTreeOp = {
      t: 'file.create',
      id: fid,
      path: '/x.ts',
      language: null,
      lamport: 1,
      client: alice.clientId,
    };
    await r.submitTreeOps(alice, [op], 42);

    expect(alice.sent.treeAck).toEqual([42]);
    expect(alice.sent.treeUpdate).toHaveLength(0);
    expect(bob.sent.treeUpdate).toEqual([{ from: alice.clientId, ops: [op] }]);
    expect(r.syncSnapshot().files.map((f) => f.id)).toEqual([fid]);
  });

  it('acks an empty tree batch without touching the log', async () => {
    // The gateway can end up with an empty batch after schema filtering; the
    // room still owes an ack because the client is waiting on the mid.
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    await r.submitTreeOps(alice, [], 7);
    expect(alice.sent.treeAck).toEqual([7]);
    expect(r.syncSnapshot().files).toHaveLength(0);
  });
});

// ------------------------------------------------------------------- file open/close

describe('WorkspaceRoom — file open/close', () => {
  it('opens a file and returns its snapshot bytes', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = await seedFile(r, w, alice.clientId, '/index.ts');

    const snapshot = await r.openFile(alice, fid);
    // Non-empty, valid snapshot: decoding it must not throw.
    expect(snapshot.byteLength).toBeGreaterThan(0);
    const decoded = SequenceDoc.decodeState(snapshot, 'reader');
    expect(decoded.toString()).toBe('');
    expect(r.hasFileLoaded(fid)).toBe(true);
  });

  it('refuses to open an unknown file', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);

    await expect(r.openFile(alice, randomUUID())).rejects.toBeInstanceOf(WorkspaceRoomError);
  });

  it('refuses to open a deleted file', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = await seedFile(r, w, alice.clientId, '/gone.ts');
    // Delete via the room so it goes through the same path a client would use.
    await r.submitTreeOps(
      alice,
      [{ t: 'file.delete', id: fid, lamport: 2, client: alice.clientId }],
      1,
    );

    await expect(r.openFile(alice, fid)).rejects.toBeInstanceOf(WorkspaceRoomError);
  });
});

// ------------------------------------------------------------------- content ops

describe('WorkspaceRoom — content ops', () => {
  it('persists an update, acks the sender and fans out to other openers only', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    const carol = new FakeMember('C');
    r.join(alice);
    r.join(bob);
    r.join(carol);

    const fid = await seedFile(r, w, alice.clientId, '/x.ts');
    await r.openFile(alice, fid);
    await r.openFile(bob, fid);
    // Carol has *not* opened the file. She must not receive content for it.

    const authorDoc = new Doc(alice.clientId);
    const update = authorDoc.insert(0, 'hello');
    await r.submitFileUpdate(alice, fid, update, 1);
    await r.flushAll();

    expect(alice.sent.fileAck).toEqual([{ fileId: fid, mid: 1 }]);
    expect(bob.sent.fileUpdate).toHaveLength(1);
    expect(bob.sent.fileUpdate[0]?.fileId).toBe(fid);
    expect(carol.sent.fileUpdate).toHaveLength(0);

    // And it is durable: a fresh load from the store equals the sender's text.
    const loaded = await store.load(fid, 'reader');
    expect(loaded.doc.toString()).toBe('hello');
  });

  it('numbers ops per file, not per workspace', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const a = await seedFile(r, w, alice.clientId, '/a.ts');
    const b = await seedFile(r, w, alice.clientId, '/b.ts');
    await r.openFile(alice, a);
    await r.openFile(alice, b);

    await r.submitFileUpdate(alice, a, new Doc(alice.clientId).insert(0, 'a'), 1);
    await r.submitFileUpdate(alice, b, new Doc(alice.clientId).insert(0, 'b'), 2);
    await r.flushAll();

    // Both files started fresh, so both are at op_counter 1.
    const loadedA = await store.load(a, 'reader');
    const loadedB = await store.load(b, 'reader');
    expect(loadedA.lastOpCounter).toBe(1);
    expect(loadedB.lastOpCounter).toBe(1);
  });

  it('refuses a content update for a file the sender never opened', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = await seedFile(r, w, alice.clientId, '/x.ts');
    // Never opened.
    await expect(
      r.submitFileUpdate(alice, fid, new Doc(alice.clientId).insert(0, 'x'), 1),
    ).rejects.toBeInstanceOf(WorkspaceRoomError);
  });
});

// ------------------------------------------------------------------- presence

describe('WorkspaceRoom — presence', () => {
  it('fans awareness to other peers with a fileId in the state', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);
    const fid = await seedFile(r, w, alice.clientId, '/x.ts');

    r.setPresence(alice, makeAwareness(fid));
    expect(bob.sent.awareness).toHaveLength(1);
    expect(bob.sent.awareness[0]?.from).toBe(alice.clientId);
    expect(bob.sent.awareness[0]?.state.fileId).toBe(fid);
    // The sender does not receive their own cursor back.
    expect(alice.sent.awareness).toHaveLength(0);
  });

  it('emits awareness.gone when a member leaves with presence set', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);
    r.setPresence(alice, makeAwareness(null));
    // Clear anything before the leave.
    bob.sent.awareness.length = 0;
    bob.sent.awarenessGone.length = 0;

    r.leave(alice);
    expect(bob.sent.awarenessGone).toEqual([alice.clientId]);
  });

  it('sweep drops expired presence and notifies remaining peers', async () => {
    const w = await newWorkspace();
    const r = await WorkspaceRoom.load(
      w,
      'server:test',
      { repository: repo, store },
      { presenceTtlMs: 10 },
    );
    roomsCreated.push(r);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);
    r.setPresence(alice, makeAwareness(null), 0);
    bob.sent.awarenessGone.length = 0;

    const removed = r.sweepPresence(1000);
    expect(removed).toBe(1);
    expect(bob.sent.awarenessGone).toEqual([alice.clientId]);
  });
});

// ------------------------------------------------------------------- remote replay

describe('WorkspaceRoom — remote broadcasts', () => {
  it('applies a remote tree op and fans it out to every member', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = randomUUID();
    const op: FileTreeOp = {
      t: 'file.create',
      id: fid,
      path: '/remote.ts',
      language: null,
      lamport: 5,
      client: 'other',
    };
    r.applyBroadcast({
      kind: 'tree.ops',
      instanceId: 'not-us',
      ops: [op],
      lastTreeCounter: 5,
    });
    expect(alice.sent.treeUpdate).toHaveLength(1);
    expect(r.syncSnapshot().files.map((f) => f.id)).toEqual([fid]);
  });

  it('ignores broadcasts it published itself', async () => {
    const w = await newWorkspace();
    const r = await WorkspaceRoom.load(
      w,
      'server:test',
      { repository: repo, store },
      {
        instanceId: 'us',
      },
    );
    roomsCreated.push(r);
    const alice = new FakeMember('A');
    r.join(alice);
    r.applyBroadcast({
      kind: 'tree.ops',
      instanceId: 'us',
      ops: [
        {
          t: 'file.create',
          id: randomUUID(),
          path: '/x.ts',
          language: null,
          lamport: 1,
          client: 'A',
        },
      ],
      lastTreeCounter: 1,
    });
    expect(alice.sent.treeUpdate).toHaveLength(0);
    expect(r.syncSnapshot().files).toHaveLength(0);
  });

  it('applies a remote file.ops only to members who have the file open', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    const bob = new FakeMember('B');
    r.join(alice);
    r.join(bob);
    const fid = await seedFile(r, w, alice.clientId, '/x.ts');
    await r.openFile(alice, fid);
    // Bob does not open the file.

    // A real remote update — must actually integrate. Build via a Doc so ids
    // and Lamports are shaped like the CRDT expects.
    const authorDoc = new Doc('remote-author');
    const update = authorDoc.insert(0, 'from-elsewhere');
    r.applyBroadcast({
      kind: 'file.ops',
      instanceId: 'other',
      fileId: fid,
      update,
      lastOpCounter: 1,
    });

    expect(alice.sent.fileUpdate).toHaveLength(1);
    expect(bob.sent.fileUpdate).toHaveLength(0);
  });

  it('drops a remote file.ops for a file this room has not loaded', async () => {
    // The catch-up on the next `openFile` will hydrate the file; there is no
    // reason to load a file just so this instance can integrate an op nobody
    // here is looking at.
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = await seedFile(r, w, alice.clientId, '/quiet.ts');

    const authorDoc = new Doc('remote-author');
    r.applyBroadcast({
      kind: 'file.ops',
      instanceId: 'other',
      fileId: fid,
      update: authorDoc.insert(0, 'x'),
      lastOpCounter: 1,
    });
    expect(r.hasFileLoaded(fid)).toBe(false);
    expect(alice.sent.fileUpdate).toHaveLength(0);
  });
});

// ------------------------------------------------------------------- snapshot

describe('WorkspaceRoom — snapshotAll', () => {
  it('writes a snapshot per loaded file that has advanced', async () => {
    const w = await newWorkspace();
    const r = await room(w);
    const alice = new FakeMember('A');
    r.join(alice);
    const fid = await seedFile(r, w, alice.clientId, '/x.ts');
    await r.openFile(alice, fid);
    await r.submitFileUpdate(alice, fid, new Doc(alice.clientId).insert(0, 'x'), 1);
    await r.flushAll();

    const written = await r.snapshotAll();
    expect(written).toBe(1);

    // A fresh load hits the snapshot rather than replaying the log.
    const loaded = await store.load(fid, 'reader');
    expect(loaded.fromSnapshot).toBe(true);
    expect(loaded.opsReplayed).toBe(0);
    expect(loaded.doc.toString()).toBe('x');
  });
});

// ------------------------------------------------------------------- repair

describe('WorkspaceRoom — repair (anti-entropy)', () => {
  it('catches tree ops the bus never delivered and fans them out', async () => {
    // Simulate two instances sharing a workspace. Rig-b's room misses the
    // broadcast for a tree op that rig-a persisted (Redis was down); repair
    // must pull it from Postgres.
    const w = await newWorkspace();
    const rigB = await room(w);
    const bob = new FakeMember('B');
    rigB.join(bob);

    // Rig-a's write goes straight through the repository — no bus involved.
    const fid = randomUUID();
    await repo.applyTreeOps(w, 'alice', [
      {
        t: 'file.create',
        id: fid,
        path: '/missed.ts',
        language: null,
        lamport: 1,
        client: 'alice',
      },
    ]);

    expect(rigB.syncSnapshot().files).toHaveLength(0);
    expect(bob.sent.treeUpdate).toHaveLength(0);

    const repaired = await rigB.repair();
    expect(repaired.tree).toBe(1);
    expect(rigB.syncSnapshot().files.map((f) => f.id)).toEqual([fid]);
    expect(bob.sent.treeUpdate).toHaveLength(1);
    expect(bob.sent.treeUpdate[0]?.ops[0]?.t).toBe('file.create');
  });

  it('catches file ops for loaded files and fans them out to openers only', async () => {
    const w = await newWorkspace();
    const rigB = await room(w);
    const bob = new FakeMember('B');
    const carol = new FakeMember('C');
    rigB.join(bob);
    rigB.join(carol);
    const fid = await seedFile(rigB, w, 'alice', '/hot.ts');
    await rigB.openFile(bob, fid);
    // Carol never opens the file.

    // Rig-a persisted an op directly. Bus dropped it. Repair must pull it in.
    const authorDoc = new Doc('alice');
    await store.persist(w, fid, authorDoc.insert(0, 'hello'));

    // Drain any incidental fanout from opening.
    const bobBefore = bob.sent.fileUpdate.length;
    const carolBefore = carol.sent.fileUpdate.length;

    const repaired = await rigB.repair();
    expect(repaired.file).toBeGreaterThan(0);
    expect(bob.sent.fileUpdate.length - bobBefore).toBeGreaterThan(0);
    expect(carol.sent.fileUpdate.length - carolBefore).toBe(0);
    expect(rigB.docFor(fid)?.toString()).toBe('hello');
  });

  it('is idempotent: a repeat repair does nothing when nothing was missed', async () => {
    const w = await newWorkspace();
    const rigB = await room(w);
    const bob = new FakeMember('B');
    rigB.join(bob);
    await seedFile(rigB, w, 'alice', '/quiet.ts');

    const first = await rigB.repair();
    expect(first.tree).toBe(0); // seedFile already advanced this room's cursor.
    const treeBefore = bob.sent.treeUpdate.length;
    const second = await rigB.repair();
    expect(second.tree).toBe(0);
    expect(second.file).toBe(0);
    expect(bob.sent.treeUpdate.length).toBe(treeBefore);
  });
});
