import { randomUUID } from 'node:crypto';

import { Doc, SequenceDoc } from '@tandem/crdt';
import { asc, eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { fileOps, users, workspaceFiles, workspaces } from '../db/schema.js';
import { WorkspaceFileStore } from './file-store.js';

/**
 * The per-file write and load paths, against a real PostgreSQL.
 *
 * Same argument as `docs/store.test.ts`: the correctness claim in ADR-0005 is about
 * row locks and transaction visibility, and an in-memory fake would agree with
 * whatever we implemented. Only the surface differs — the counter lives on
 * `workspace_files`, not `documents`, and every op is scoped to a `(workspace, file)`.
 */

let pg: TestDb;
let store: WorkspaceFileStore;
let ownerId: string;

async function newWorkspace(title = 'ws'): Promise<string> {
  const [created] = await pg.db.insert(workspaces).values({ ownerId, title }).returning();
  if (created === undefined) throw new Error('could not create workspace');
  return created.id;
}

async function newFile(
  workspaceId: string,
  opts: { path?: string; language?: string | null; client?: string } = {},
): Promise<string> {
  const fileId = randomUUID();
  const client = opts.client ?? 'seed';
  await pg.db.insert(workspaceFiles).values({
    id: fileId,
    workspaceId,
    createdBy: client,
    path: opts.path ?? '/index.ts',
    pathLamport: 1,
    pathClient: client,
    language: opts.language ?? null,
    languageLamport: 1,
    languageClient: client,
    deleted: 'no',
  });
  return fileId;
}

beforeAll(async () => {
  pg = await createTestDb('workspace-file-store');
  store = new WorkspaceFileStore(pg.db);
  const [owner] = await pg.db
    .insert(users)
    .values({ email: 'owner@example.com', passwordHash: 'x', displayName: 'Owner' })
    .returning();
  if (owner === undefined) throw new Error('could not create user');
  ownerId = owner.id;
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

describe('persistence', () => {
  it('writes an update and loads it back', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    await store.persist(workspaceId, fileId, doc.insert(0, 'hello world'));
    await store.persist(workspaceId, fileId, doc.delete(5, 6));

    const loaded = await store.load(fileId, 'server');
    expect(loaded.doc.toString()).toBe('hello');
    expect(loaded.fromSnapshot).toBe(false);
  });

  it('numbers operations from the file’s own counter, starting at 1', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    const first = await store.persist(workspaceId, fileId, doc.insert(0, 'a'));
    const second = await store.persist(workspaceId, fileId, doc.insert(1, 'b'));

    expect(first.lastOpCounter).toBe(1);
    expect(second.lastOpCounter).toBe(2);
  });

  it('numbers each file independently', async () => {
    const workspaceId = await newWorkspace();
    const a = await newFile(workspaceId, { path: '/a.ts' });
    const b = await newFile(workspaceId, { path: '/b.ts' });
    const doc = new Doc('alice');
    await store.persist(workspaceId, a, doc.insert(0, 'aaa'));
    const written = await store.persist(workspaceId, b, new Doc('bob').insert(0, 'b'));

    // A workspace-shared counter would have handed this a higher number.
    expect(written.lastOpCounter).toBe(1);
  });

  it('drops a retransmitted insert instead of duplicating it', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    const update = doc.insert(0, 'once');

    await store.persist(workspaceId, fileId, update);
    const again = await store.persist(workspaceId, fileId, update);

    expect(again.opsWritten).toBe(0);
    const loaded = await store.load(fileId, 'server');
    expect(loaded.doc.toString()).toBe('once');
  });

  it('rejects a write to a file that does not exist', async () => {
    const workspaceId = await newWorkspace();
    await expect(
      store.persist(workspaceId, randomUUID(), new Doc('a').insert(0, 'x')),
    ).rejects.toThrow(/no such file/);
  });

  it('rejects a write to a file that belongs to a different workspace', async () => {
    // The (workspace, file) pair in the WHERE clause is what turns a "wrong
    // workspace" request into a no-op — the update matches zero rows and we throw.
    // Anything laxer would let an attacker with a leaked file id write into a
    // workspace they are not a member of.
    const workspaceA = await newWorkspace('a');
    const workspaceB = await newWorkspace('b');
    const fileInA = await newFile(workspaceA);
    await expect(store.persist(workspaceB, fileInA, new Doc('a').insert(0, 'x'))).rejects.toThrow(
      /no such file/,
    );
  });
});

describe('op_counter ordering', () => {
  it('assigns numbers in commit order under concurrent writers on the same file', async () => {
    // The invariant `WorkspaceFileStore.persist` promises: no transaction holding a
    // lower `op_counter` commits after one holding a higher one. Same claim as
    // `DocumentStore` (ADR-0005), and it makes the per-file anti-entropy cursor safe
    // to say "give me everything above what I have".
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const writers = 12;

    const updates = Array.from({ length: writers }, (_, i) => {
      const doc = new Doc(`writer-${String(i)}`);
      return doc.insert(0, `w${String(i)}`);
    });

    const results = await Promise.all(
      updates.map(async (update, i) => {
        const written = await store.persist(workspaceId, fileId, update);
        return { i, opCounter: written.lastOpCounter, finishedAt: process.hrtime.bigint() };
      }),
    );

    const rows = await pg.db
      .select({ opCounter: fileOps.opCounter, clientId: fileOps.clientId })
      .from(fileOps)
      .where(eq(fileOps.fileId, fileId))
      .orderBy(asc(fileOps.opCounter));

    expect(rows).toHaveLength(writers);
    expect(new Set(rows.map((row) => row.opCounter)).size).toBe(writers);
    expect(rows.map((row) => row.opCounter)).toEqual(
      [...rows].map((row) => row.opCounter).sort((a, b) => a - b),
    );

    const byFinish = [...results].sort((a, b) => (a.finishedAt < b.finishedAt ? -1 : 1));
    const byNumber = [...results].sort((a, b) => a.opCounter - b.opCounter);
    expect(byFinish.map((r) => r.opCounter)).toEqual(byNumber.map((r) => r.opCounter));
  });

  it('does not serialise writers across two different files', async () => {
    // Two files, two writers per file, all four in flight at once. The per-file lock
    // only serialises the two writers on the same file, so the counters on file A
    // and file B are independent — starting at 1 on each.
    const workspaceId = await newWorkspace();
    const a = await newFile(workspaceId, { path: '/a.ts' });
    const b = await newFile(workspaceId, { path: '/b.ts' });

    const [a1, a2, b1, b2] = await Promise.all([
      store.persist(workspaceId, a, new Doc('a1').insert(0, 'a1')),
      store.persist(workspaceId, a, new Doc('a2').insert(0, 'a2')),
      store.persist(workspaceId, b, new Doc('b1').insert(0, 'b1')),
      store.persist(workspaceId, b, new Doc('b2').insert(0, 'b2')),
    ]);

    // Each file allocated 1 and 2 in some order — the four ops did not share a
    // global sequence.
    expect([a1.lastOpCounter, a2.lastOpCounter].sort()).toEqual([1, 2]);
    expect([b1.lastOpCounter, b2.lastOpCounter].sort()).toEqual([1, 2]);
  });

  it('converges regardless of how concurrent writes interleaved', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const docs = Array.from({ length: 6 }, (_, i) => new Doc(`w${String(i)}`));

    const base = docs[0]!.insert(0, 'base');
    for (const doc of docs.slice(1)) doc.applyUpdate(base);
    await store.persist(workspaceId, fileId, base);

    await Promise.all(
      docs.map(async (doc, i) => {
        await store.persist(workspaceId, fileId, doc.insert(2, `<${String(i)}>`));
      }),
    );

    const first = await store.load(fileId, 'reader-1');
    const second = await store.load(fileId, 'reader-2');
    expect(first.doc.toString()).toBe(second.doc.toString());
    expect(first.doc.toString()).toHaveLength('base'.length + 6 * 3);
  });
});

describe('operationsSince', () => {
  it('returns only rows strictly after the cursor, in commit order', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');

    const one = await store.persist(workspaceId, fileId, doc.insert(0, 'a'));
    await store.persist(workspaceId, fileId, doc.insert(1, 'b'));
    await store.persist(workspaceId, fileId, doc.insert(2, 'c'));

    const all = await store.operationsSince(fileId, 0);
    expect(all.update.inserts).toHaveLength(3);
    expect(all.lastOpCounter).toBe(3);

    const tail = await store.operationsSince(fileId, one.lastOpCounter);
    expect(tail.update.inserts).toHaveLength(2);
    expect(tail.lastOpCounter).toBe(3);

    const empty = await store.operationsSince(fileId, 3);
    expect(empty.update.inserts).toHaveLength(0);
    expect(empty.lastOpCounter).toBe(3);
  });
});

describe('snapshots', () => {
  it('loading from a snapshot plus its tail equals a full replay', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 5 }), { minLength: 2, maxLength: 10 }),
        fc.nat({ max: 20 }),
        async (words, cut) => {
          const workspaceId = await newWorkspace();
          const fileId = await newFile(workspaceId);
          const author = new Doc('alice');
          const mirror = new SequenceDoc('server');
          const cutAfter = cut % words.length;
          let replayedAfterSnapshot = 0;

          for (const [i, word] of words.entries()) {
            const update = author.insert(author.length, word);
            mirror.applyUpdate(update);
            const written = await store.persist(workspaceId, fileId, update);
            if (i === cutAfter) {
              await store.writeSnapshot(workspaceId, fileId, mirror, written.lastOpCounter);
              replayedAfterSnapshot = 0;
            } else if (i > cutAfter) {
              replayedAfterSnapshot += 1;
            }
          }

          const loaded = await store.load(fileId, 'reader');

          expect(loaded.doc.toString()).toBe(author.toString());
          expect(loaded.fromSnapshot).toBe(true);
          expect(loaded.opsReplayed).toBe(replayedAfterSnapshot);
        },
      ),
      { numRuns: 6 },
    );
  }, 120_000);

  it('replays only what the snapshot does not cover', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    const early = await store.persist(workspaceId, fileId, doc.insert(0, 'before '));
    const snapshotDoc = (await store.load(fileId, 'snap')).doc;
    await store.writeSnapshot(workspaceId, fileId, snapshotDoc, early.lastOpCounter);
    await store.persist(workspaceId, fileId, doc.insert(doc.length, 'after'));

    const loaded = await store.load(fileId, 'reader');
    expect(loaded.doc.toString()).toBe('before after');
    expect(loaded.fromSnapshot).toBe(true);
    expect(loaded.opsReplayed).toBe(1);
  });

  it('keeps tombstones across a snapshot', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    await store.persist(workspaceId, fileId, doc.insert(0, 'hello world'));
    const removed = await store.persist(workspaceId, fileId, doc.delete(5, 6));

    const loaded = await store.load(fileId, 'snap');
    await store.writeSnapshot(workspaceId, fileId, loaded.doc, removed.lastOpCounter);

    const restored = await store.load(fileId, 'reader');
    expect(restored.doc.toString()).toBe('hello');
    // The delete must still be known, or replaying the original insert would
    // resurrect the text it removed.
    expect(restored.doc.updateSince({}).deletes.length).toBeGreaterThan(0);
  });

  it('refuses to write a snapshot that is behind the newest one', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    const first = await store.persist(workspaceId, fileId, doc.insert(0, 'aa'));
    const second = await store.persist(workspaceId, fileId, doc.insert(2, 'bb'));

    const loaded = await store.load(fileId, 'snap');
    expect(await store.writeSnapshot(workspaceId, fileId, loaded.doc, second.lastOpCounter)).toBe(
      true,
    );
    expect(await store.writeSnapshot(workspaceId, fileId, loaded.doc, first.lastOpCounter)).toBe(
      false,
    );
    expect(await store.latestSnapshotSeq(fileId)).toBe(second.lastOpCounter);
  });

  it('lets only one of two simultaneous snapshot writers through on the same file', async () => {
    const workspaceId = await newWorkspace();
    const fileId = await newFile(workspaceId);
    const doc = new Doc('alice');
    const written = await store.persist(workspaceId, fileId, doc.insert(0, 'contended'));
    const loaded = await store.load(fileId, 'snap');

    const outcomes = await Promise.all([
      store.writeSnapshot(workspaceId, fileId, loaded.doc, written.lastOpCounter),
      store.writeSnapshot(workspaceId, fileId, loaded.doc, written.lastOpCounter),
      store.writeSnapshot(workspaceId, fileId, loaded.doc, written.lastOpCounter),
    ]);

    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it('lets two snapshots on different files run in parallel', async () => {
    // The advisory lock is scoped to the file id, so two different files must not
    // block each other — otherwise a busy workspace could stall snapshotting on
    // one file because of the other.
    const workspaceId = await newWorkspace();
    const a = await newFile(workspaceId, { path: '/a.ts' });
    const b = await newFile(workspaceId, { path: '/b.ts' });

    const docA = new Doc('a');
    const docB = new Doc('b');
    const writtenA = await store.persist(workspaceId, a, docA.insert(0, 'a'));
    const writtenB = await store.persist(workspaceId, b, docB.insert(0, 'b'));
    const loadedA = await store.load(a, 'snap');
    const loadedB = await store.load(b, 'snap');

    const outcomes = await Promise.all([
      store.writeSnapshot(workspaceId, a, loadedA.doc, writtenA.lastOpCounter),
      store.writeSnapshot(workspaceId, b, loadedB.doc, writtenB.lastOpCounter),
    ]);

    // Both won: file-scoped locking, not workspace-scoped.
    expect(outcomes).toEqual([true, true]);
  });
});
