import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FileTreeOp } from '@tandem/crdt';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users, workspaceReplicas } from '../db/schema.js';
import { WorkspaceRepository } from './repository.js';

/** Fresh file id per test — the schema PK is global, matching ADR-0016's "128 bits per file". */
const nid = (): string => randomUUID();

/**
 * The workspace repository, against a real PostgreSQL.
 *
 * SQL-side LWW comparisons and the transactional counter allocation are the two
 * pieces of the design that only work when the database enforces its side of the
 * bargain, so they need a real database — not a stand-in — to prove out. Same
 * argument as ADR-0005 and the docs `store.test.ts`.
 */

let pg: TestDb;
let repo: WorkspaceRepository;
let alice: string;
let bob: string;

beforeAll(async () => {
  pg = await createTestDb('workspace-repo');
  repo = new WorkspaceRepository(pg.db);
  const [a, b] = await pg.db
    .insert(users)
    .values([
      { email: 'alice@example.com', passwordHash: 'x', displayName: 'Alice' },
      { email: 'bob@example.com', passwordHash: 'x', displayName: 'Bob' },
    ])
    .returning();
  if (a === undefined || b === undefined) throw new Error('could not create users');
  alice = a.id;
  bob = b.id;
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

describe('WorkspaceRepository — CRUD', () => {
  it('creates a workspace and lists it for its owner', async () => {
    const created = await repo.create(alice, 'First workspace');
    const listed = await repo.listForUser(alice);
    expect(listed.some((w) => w.id === created.id && w.role === 'owner')).toBe(true);
  });

  it('roleOf returns the owner role for the creator', async () => {
    const created = await repo.create(alice, 'second');
    expect(await repo.roleOf(created.id, alice)).toBe('owner');
    expect(await repo.roleOf(created.id, bob)).toBeNull();
  });

  it('rename updates the title', async () => {
    const created = await repo.create(alice, 'old title');
    await repo.rename(created.id, 'new title');
    const listed = await repo.listForUser(alice);
    expect(listed.find((w) => w.id === created.id)?.title).toBe('new title');
  });

  it('softDelete hides the workspace from listing', async () => {
    const created = await repo.create(alice, 'to delete');
    await repo.softDelete(created.id);
    const listed = await repo.listForUser(alice);
    expect(listed.some((w) => w.id === created.id)).toBe(false);
    // And the owner's role no longer resolves.
    expect(await repo.roleOf(created.id, alice)).toBeNull();
  });
});

describe('WorkspaceRepository — members', () => {
  it('sets and removes a member role', async () => {
    const workspace = await repo.create(alice, 'shared');
    await repo.setMemberRole(workspace.id, bob, 'editor');
    expect(await repo.roleOf(workspace.id, bob)).toBe('editor');
    await repo.removeMember(workspace.id, bob);
    expect(await repo.roleOf(workspace.id, bob)).toBeNull();
  });

  it('refuses to remove the owner', async () => {
    const workspace = await repo.create(alice, 'own');
    await repo.removeMember(workspace.id, alice);
    // Still there. The rule is enforced in SQL so no transaction is needed.
    expect(await repo.roleOf(workspace.id, alice)).toBe('owner');
  });

  it('listMembers returns the owner plus explicit adds', async () => {
    const workspace = await repo.create(alice, 'lots of people');
    await repo.setMemberRole(workspace.id, bob, 'viewer');
    const members = await repo.listMembers(workspace.id);
    expect(members.map((m) => m.userId).sort()).toEqual([alice, bob].sort());
    const bobRow = members.find((m) => m.userId === bob);
    expect(bobRow?.role).toBe('viewer');
  });
});

describe('WorkspaceRepository — tree ops', () => {
  it('creates a file and lists it', async () => {
    const workspace = await repo.create(alice, 'files');
    const fid = nid();
    const op: FileTreeOp = {
      t: 'file.create',
      id: fid,
      path: '/src/App.tsx',
      language: 'typescript',
      lamport: 1,
      client: 'A',
    };
    const stored = await repo.applyTreeOps(workspace.id, 'A', [op]);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.opCounter).toBe(1);

    const files = await repo.listFiles(workspace.id);
    expect(files).toEqual([
      { id: fid, path: '/src/App.tsx', language: 'typescript', opCounter: 0 },
    ]);
  });

  it('assigns sequential counters across two batches', async () => {
    const workspace = await repo.create(alice, 'counters');
    const f1 = nid();
    const f2 = nid();
    const first = await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.create', id: f1, path: '/a.ts', language: null, lamport: 1, client: 'A' },
      { t: 'file.create', id: f2, path: '/b.ts', language: null, lamport: 2, client: 'A' },
    ]);
    const second = await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.rename', id: f1, path: '/moved.ts', lamport: 3, client: 'A' },
    ]);
    expect(first.map((s) => s.opCounter)).toEqual([1, 2]);
    expect(second.map((s) => s.opCounter)).toEqual([3]);
  });

  it('rename with an older (lamport, client) is refused by SQL-side LWW', async () => {
    // Two rename ops arrive out of order. The one with the greater
    // (lamport, client) must always win, regardless of arrival order.
    const workspace = await repo.create(alice, 'lww');
    const fid = nid();
    await repo.applyTreeOps(workspace.id, 'A', [
      {
        t: 'file.create',
        id: fid,
        path: '/original.ts',
        language: null,
        lamport: 1,
        client: 'A',
      },
    ]);
    // Newer op first
    await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.rename', id: fid, path: '/newer.ts', lamport: 5, client: 'A' },
    ]);
    // Older op after — should be ignored on the derived state
    await repo.applyTreeOps(workspace.id, 'B', [
      { t: 'file.rename', id: fid, path: '/older.ts', lamport: 3, client: 'B' },
    ]);
    const files = await repo.listFiles(workspace.id);
    expect(files[0]?.path).toBe('/newer.ts');
  });

  it('concurrent same-path creations both survive', async () => {
    const workspace = await repo.create(alice, 'concurrent');
    const fA = nid();
    const fB = nid();
    await repo.applyTreeOps(workspace.id, 'A', [
      {
        t: 'file.create',
        id: fA,
        path: '/src/index.ts',
        language: null,
        lamport: 1,
        client: 'A',
      },
    ]);
    await repo.applyTreeOps(workspace.id, 'B', [
      {
        t: 'file.create',
        id: fB,
        path: '/src/index.ts',
        language: null,
        lamport: 1,
        client: 'B',
      },
    ]);
    const files = await repo.listFiles(workspace.id);
    expect(files.map((f) => f.id).sort()).toEqual([fA, fB].sort());
    // Both live at the same path — the client (ADR-0016) is responsible for
    // renaming the loser.
    expect(files.every((f) => f.path === '/src/index.ts')).toBe(true);
  });

  it('a delete tombstones the file and hides it from listing', async () => {
    const workspace = await repo.create(alice, 'delete');
    const fid = nid();
    await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.create', id: fid, path: '/x.ts', language: null, lamport: 1, client: 'A' },
    ]);
    await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.delete', id: fid, lamport: 2, client: 'A' },
    ]);
    expect(await repo.listFiles(workspace.id)).toEqual([]);
    // A rename after the delete does not resurrect the file.
    await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.rename', id: fid, path: '/y.ts', lamport: 3, client: 'A' },
    ]);
    expect(await repo.listFiles(workspace.id)).toEqual([]);
  });

  it('readTreeOpsSince returns everything strictly after the cursor, in commit order', async () => {
    const workspace = await repo.create(alice, 'catchup');
    const f1 = nid();
    const f2 = nid();
    await repo.applyTreeOps(workspace.id, 'A', [
      { t: 'file.create', id: f1, path: '/a.ts', language: null, lamport: 1, client: 'A' },
      { t: 'file.create', id: f2, path: '/b.ts', language: null, lamport: 2, client: 'A' },
      { t: 'file.rename', id: f1, path: '/renamed.ts', lamport: 3, client: 'A' },
    ]);
    const all = await repo.readTreeOpsSince(workspace.id, 0);
    expect(all).toHaveLength(3);
    expect(all.map((s) => s.opCounter)).toEqual([1, 2, 3]);
    const partial = await repo.readTreeOpsSince(workspace.id, 2);
    expect(partial).toHaveLength(1);
    expect(partial[0]?.opCounter).toBe(3);
  });

  it('re-applying the same op is a no-op on the derived state', async () => {
    // Idempotence at the derived-state level is what makes anti-entropy safe to
    // rerun; the op-log itself gets a duplicate row per replay, but the file
    // record does not change.
    const workspace = await repo.create(alice, 'idempotent');
    const fid = nid();
    const create: FileTreeOp = {
      t: 'file.create',
      id: fid,
      path: '/idempotent.ts',
      language: null,
      lamport: 1,
      client: 'A',
    };
    await repo.applyTreeOps(workspace.id, 'A', [create]);
    await repo.applyTreeOps(workspace.id, 'A', [create]);
    const files = await repo.listFiles(workspace.id);
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe('/idempotent.ts');
  });
});

describe('WorkspaceRepository — replica progress', () => {
  it('upserts the version vector and last-seen', async () => {
    const workspace = await repo.create(alice, 'progress');
    await repo.recordReplicaProgress(workspace.id, 'client-1', alice, { A: 5 });
    await repo.recordReplicaProgress(workspace.id, 'client-1', alice, { A: 10, B: 3 });
    // The second write must replace the first — a stale VV would let tombstone
    // collection eat characters this replica still holds (ADR-0011).
    const [row] = await pg.db
      .select({ versionVector: workspaceReplicas.versionVector })
      .from(workspaceReplicas)
      .where(
        and(
          eq(workspaceReplicas.workspaceId, workspace.id),
          eq(workspaceReplicas.clientId, 'client-1'),
        ),
      );
    expect(row?.versionVector).toEqual({ A: 10, B: 3 });
  });
});

describe('WorkspaceRepository — claimReplica', () => {
  it('binds a fresh clientId to the caller and confirms it on retry', async () => {
    const workspace = await repo.create(alice, 'claim');
    expect(await repo.claimReplica(workspace.id, 'client-alpha', alice)).toBe(true);
    // Same user, same client: still owns it.
    expect(await repo.claimReplica(workspace.id, 'client-alpha', alice)).toBe(true);
  });

  it('refuses a claim on a clientId already bound to somebody else', async () => {
    // Without this, one user could forge ops under another user's replica id and
    // corrupt that replica's `seq` sequence — the analogue of ADR-0002's rule for
    // docs, extended to the workspace scope (ADR-0015).
    const workspace = await repo.create(alice, 'forgery');
    await repo.claimReplica(workspace.id, 'shared-client', alice);
    expect(await repo.claimReplica(workspace.id, 'shared-client', bob)).toBe(false);
  });

  it('resolves a race between two claimers by first-writer-wins', async () => {
    const workspace = await repo.create(alice, 'race');
    const [aliceOwns, bobOwns] = await Promise.all([
      repo.claimReplica(workspace.id, 'racer', alice),
      repo.claimReplica(workspace.id, 'racer', bob),
    ]);
    // Exactly one wins.
    expect([aliceOwns, bobOwns].filter(Boolean)).toHaveLength(1);
  });
});
