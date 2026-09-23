import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FileTreeOp } from '@tandem/crdt';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import {
  users,
  workspaceReplicas,
  type CommentAnchor,
  type WorkspaceVersionSnapshot,
} from '../db/schema.js';
import { WorkspaceRepository } from './repository.js';

/** A dummy anchor — the schema does not resolve it, so any well-formed OpRef pair passes. */
const anchor: CommentAnchor = {
  start: { id: { client: 'A', seq: 0 }, assoc: -1 },
  end: { id: { client: 'A', seq: 2 }, assoc: 1 },
};

async function seedFile(
  repo: WorkspaceRepository,
  workspaceId: string,
  path = '/x.ts',
): Promise<string> {
  const fid = randomUUID();
  await repo.applyTreeOps(workspaceId, 'seed', [
    { t: 'file.create', id: fid, path, language: null, lamport: 1, client: 'seed' },
  ]);
  return fid;
}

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

describe('WorkspaceRepository — findUserByEmail', () => {
  it('returns the user id for a known address', async () => {
    const found = await repo.findUserByEmail('alice@example.com');
    expect(found?.id).toBe(alice);
  });

  it('returns null for an unknown address', async () => {
    expect(await repo.findUserByEmail('nobody@example.com')).toBeNull();
  });
});

describe('WorkspaceRepository — getSummary', () => {
  it('returns the workspace row', async () => {
    const created = await repo.create(alice, 'summary');
    const summary = await repo.getSummary(created.id);
    expect(summary).not.toBeNull();
    expect(summary?.title).toBe('summary');
    expect(summary?.ownerId).toBe(alice);
  });

  it('returns null for a soft-deleted workspace', async () => {
    const created = await repo.create(alice, 'gone');
    await repo.softDelete(created.id);
    expect(await repo.getSummary(created.id)).toBeNull();
  });
});

describe('WorkspaceRepository — share links', () => {
  it('creates a link and accepts it as a new member', async () => {
    const ws = await repo.create(alice, 'shared');
    const token = await repo.createShareLink(ws.id, alice, 'editor', null);
    // Enough entropy to be worth calling a credential: 32 random bytes → 43 chars base64url.
    expect(token.length).toBeGreaterThanOrEqual(43);

    const accepted = await repo.acceptShareLink(token, bob);
    expect(accepted).toEqual({ workspaceId: ws.id, role: 'editor' });
    expect(await repo.roleOf(ws.id, bob)).toBe('editor');
  });

  it('never downgrades an existing role', async () => {
    // Bob is already the owner (impossible in practice, but the guarantee is
    // "no downgrade"; owner is the strictest case for it).
    const ws = await repo.create(alice, 'no-downgrade');
    await repo.setMemberRole(ws.id, bob, 'owner');
    const token = await repo.createShareLink(ws.id, alice, 'viewer', null);
    const accepted = await repo.acceptShareLink(token, bob);
    // Bob is still owner.
    expect(accepted).toEqual({ workspaceId: ws.id, role: 'owner' });
    expect(await repo.roleOf(ws.id, bob)).toBe('owner');
  });

  it('upgrades an existing viewer to editor', async () => {
    const ws = await repo.create(alice, 'upgrade');
    await repo.setMemberRole(ws.id, bob, 'viewer');
    const token = await repo.createShareLink(ws.id, alice, 'editor', null);
    const accepted = await repo.acceptShareLink(token, bob);
    expect(accepted).toEqual({ workspaceId: ws.id, role: 'editor' });
    expect(await repo.roleOf(ws.id, bob)).toBe('editor');
  });

  it('returns null for an unknown token', async () => {
    expect(await repo.acceptShareLink('does-not-exist', bob)).toBeNull();
  });

  it('returns null for a link whose workspace has been soft-deleted', async () => {
    const ws = await repo.create(alice, 'gone-link');
    const token = await repo.createShareLink(ws.id, alice, 'editor', null);
    await repo.softDelete(ws.id);
    expect(await repo.acceptShareLink(token, bob)).toBeNull();
  });

  it('returns null for a link that has expired', async () => {
    const ws = await repo.create(alice, 'expired');
    const token = await repo.createShareLink(ws.id, alice, 'editor', new Date(Date.now() - 60_000));
    expect(await repo.acceptShareLink(token, bob)).toBeNull();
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

describe('WorkspaceRepository — comments', () => {
  it('adds and lists a comment scoped to one file', async () => {
    const ws = await repo.create(alice, 'comments');
    const f1 = await seedFile(repo, ws.id, '/a.ts');
    const f2 = await seedFile(repo, ws.id, '/b.ts');

    const comment = await repo.addComment({
      workspaceId: ws.id,
      fileId: f1,
      authorId: alice,
      body: 'hello',
      anchor,
      quoted: 'hi',
    });
    expect(comment.authorName).toBe('Alice');
    expect(comment.resolved).toBe(false);

    const listedF1 = await repo.listCommentsForFile(f1);
    expect(listedF1.map((c) => c.id)).toEqual([comment.id]);
    // Comments do not leak across files even in the same workspace.
    expect(await repo.listCommentsForFile(f2)).toEqual([]);
  });

  it('resolves and unresolves a comment', async () => {
    const ws = await repo.create(alice, 'resolve');
    const fid = await seedFile(repo, ws.id);
    const c = await repo.addComment({
      workspaceId: ws.id,
      fileId: fid,
      authorId: alice,
      body: 'x',
      anchor,
      quoted: '',
    });
    expect(await repo.setCommentResolved(ws.id, fid, c.id, alice, true)).toBe(true);
    expect((await repo.listCommentsForFile(fid))[0]?.resolved).toBe(true);
    expect(await repo.setCommentResolved(ws.id, fid, c.id, alice, false)).toBe(true);
    expect((await repo.listCommentsForFile(fid))[0]?.resolved).toBe(false);
  });

  it('setCommentResolved returns false for the wrong workspace or file', async () => {
    // A comment id from another file must not be resolvable through this file's route.
    const ws = await repo.create(alice, 'wrong-scope');
    const f1 = await seedFile(repo, ws.id, '/one.ts');
    const f2 = await seedFile(repo, ws.id, '/two.ts');
    const c = await repo.addComment({
      workspaceId: ws.id,
      fileId: f1,
      authorId: alice,
      body: 'x',
      anchor,
      quoted: '',
    });
    expect(await repo.setCommentResolved(ws.id, f2, c.id, alice, true)).toBe(false);
  });

  it('deletes as author or as workspace owner, refuses otherwise', async () => {
    const ws = await repo.create(alice, 'delete-comment');
    const fid = await seedFile(repo, ws.id);
    await repo.setMemberRole(ws.id, bob, 'editor');
    const bobComment = await repo.addComment({
      workspaceId: ws.id,
      fileId: fid,
      authorId: bob,
      body: 'bob wrote this',
      anchor,
      quoted: '',
    });
    // Alice is not the author but is the owner — allowed.
    expect(await repo.deleteComment(ws.id, fid, bobComment.id, alice, true)).toBe(true);
    expect(await repo.listCommentsForFile(fid)).toEqual([]);

    const aliceComment = await repo.addComment({
      workspaceId: ws.id,
      fileId: fid,
      authorId: alice,
      body: 'alice wrote this',
      anchor,
      quoted: '',
    });
    // Bob is not the author and not the owner — refused.
    expect(await repo.deleteComment(ws.id, fid, aliceComment.id, bob, false)).toBe(false);
    expect((await repo.listCommentsForFile(fid)).length).toBe(1);
    // Bob deletes his own — actually the alice one, so refused above. Now a new one
    // authored by bob.
    const bobsOwn = await repo.addComment({
      workspaceId: ws.id,
      fileId: fid,
      authorId: bob,
      body: 'bob again',
      anchor,
      quoted: '',
    });
    expect(await repo.deleteComment(ws.id, fid, bobsOwn.id, bob, false)).toBe(true);
  });
});

describe('WorkspaceRepository — versions', () => {
  const sampleSnapshot: WorkspaceVersionSnapshot = {
    files: [
      {
        fileId: 'file-a',
        path: '/a.ts',
        language: 'typescript',
        text: 'hello',
        versionVector: { A: 5 },
      },
      {
        fileId: 'file-b',
        path: '/b.ts',
        language: null,
        text: 'world!',
        versionVector: { B: 3 },
      },
    ],
  };

  it('creates a version and lists it with size but without the snapshot', async () => {
    const ws = await repo.create(alice, 'versions');
    const created = await repo.createVersion(ws.id, sampleSnapshot, alice, 'v1');
    const listed = await repo.listVersions(ws.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
    expect(listed[0]?.label).toBe('v1');
    expect(listed[0]?.size).toBe(5 + 6); // 'hello' + 'world!'
    // The listing type has no snapshot; TypeScript would fail if we added `.snapshot`.
    expect(listed[0]?.createdBy).toBe('Alice');
  });

  it('getVersion returns the full snapshot', async () => {
    const ws = await repo.create(alice, 'get-version');
    const created = await repo.createVersion(ws.id, sampleSnapshot, alice, null);
    const got = await repo.getVersion(ws.id, created.id);
    expect(got?.snapshot.files).toHaveLength(2);
    expect(got?.snapshot.files[0]?.text).toBe('hello');
    expect(got?.label).toBeNull();
  });

  it('getVersion refuses to cross workspaces', async () => {
    // A version id from another workspace must not resolve through this workspace's route.
    const wsA = await repo.create(alice, 'wsA');
    const wsB = await repo.create(alice, 'wsB');
    const created = await repo.createVersion(wsA.id, sampleSnapshot, alice, null);
    expect(await repo.getVersion(wsB.id, created.id)).toBeNull();
  });

  it('latestVersionAt tracks the most recent version', async () => {
    const ws = await repo.create(alice, 'latest');
    expect(await repo.latestVersionAt(ws.id)).toBeNull();
    const first = await repo.createVersion(ws.id, sampleSnapshot, alice, 'v1');
    const at1 = await repo.latestVersionAt(ws.id);
    expect(at1).not.toBeNull();
    expect(at1?.getTime()).toBe(first.createdAt.getTime());
    // A newer version wins.
    await new Promise((r) => setTimeout(r, 5));
    const second = await repo.createVersion(ws.id, sampleSnapshot, alice, 'v2');
    const at2 = await repo.latestVersionAt(ws.id);
    expect(at2?.getTime()).toBe(second.createdAt.getTime());
  });

  it('listVersions returns an empty size for a snapshot with no files', async () => {
    const ws = await repo.create(alice, 'empty');
    await repo.createVersion(ws.id, { files: [] }, alice, 'v1');
    const listed = await repo.listVersions(ws.id);
    expect(listed[0]?.size).toBe(0);
  });
});
