import { Doc, SequenceDoc } from '@tandem/crdt';
import { asc, eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { docOps, documents, users } from '../db/schema.js';
import { DocumentStore } from './store.js';

/**
 * The write and load paths, against a real PostgreSQL.
 *
 * None of this can be tested against a fake: the correctness argument in ADR-0005 is
 * about row locks and transaction visibility, and an imitation would agree with
 * whatever we implemented.
 */

let pg: TestDb;
let store: DocumentStore;
let ownerId: string;

async function newDocument(title = 'doc'): Promise<string> {
  const [created] = await pg.db.insert(documents).values({ ownerId, title }).returning();
  if (created === undefined) throw new Error('could not create document');
  return created.id;
}

beforeAll(async () => {
  pg = await createTestDb('store');
  store = new DocumentStore(pg.db);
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
    const documentId = await newDocument();
    const doc = new Doc('alice');
    await store.persist(documentId, doc.insert(0, 'hello world'));
    await store.persist(documentId, doc.delete(5, 6));

    const loaded = await store.load(documentId, 'server');
    expect(loaded.doc.toString()).toBe('hello');
    expect(loaded.fromSnapshot).toBe(false);
  });

  it('numbers operations from the document’s own counter, starting at 1', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    const first = await store.persist(documentId, doc.insert(0, 'a'));
    const second = await store.persist(documentId, doc.insert(1, 'b'));

    expect(first.lastGlobalSeq).toBe(1);
    expect(second.lastGlobalSeq).toBe(2);
  });

  it('numbers each document independently', async () => {
    const a = await newDocument('a');
    const b = await newDocument('b');
    const doc = new Doc('alice');
    await store.persist(a, doc.insert(0, 'aaa'));
    const written = await store.persist(b, new Doc('bob').insert(0, 'b'));

    // A shared sequence would have given this a number in the 2000s by now.
    expect(written.lastGlobalSeq).toBe(1);
  });

  it('drops a retransmitted insert instead of duplicating it', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    const update = doc.insert(0, 'once');

    await store.persist(documentId, update);
    const again = await store.persist(documentId, update);

    expect(again.opsWritten).toBe(0);
    const loaded = await store.load(documentId, 'server');
    expect(loaded.doc.toString()).toBe('once');
  });

  it('rejects a write to a document that does not exist', async () => {
    await expect(
      store.persist('00000000-0000-0000-0000-000000000000', new Doc('a').insert(0, 'x')),
    ).rejects.toThrow(/no such document/);
  });
});

describe('global_seq ordering (ADR-0005)', () => {
  it('assigns numbers in commit order under concurrent writers', async () => {
    // The invariant the plan claimed for `bigserial` and that a sequence cannot give:
    // no transaction holding a lower number commits after one holding a higher number.
    // If it could, the anti-entropy cursor in Phase 5 would skip operations forever.
    const documentId = await newDocument();
    const writers = 12;

    const updates = Array.from({ length: writers }, (_, i) => {
      const doc = new Doc(`writer-${String(i)}`);
      return doc.insert(0, `w${String(i)}`);
    });

    const results = await Promise.all(
      updates.map(async (update, i) => {
        const written = await store.persist(documentId, update);
        return { i, globalSeq: written.lastGlobalSeq, finishedAt: process.hrtime.bigint() };
      }),
    );

    const rows = await pg.db
      .select({ globalSeq: docOps.globalSeq, clientId: docOps.clientId })
      .from(docOps)
      .where(eq(docOps.documentId, documentId))
      .orderBy(asc(docOps.globalSeq));

    // Every write landed, exactly once each, with no number reused.
    expect(rows).toHaveLength(writers);
    expect(new Set(rows.map((row) => row.globalSeq)).size).toBe(writers);
    expect(rows.map((row) => row.globalSeq)).toEqual(
      [...rows].map((row) => row.globalSeq).sort((a, b) => a - b),
    );

    // Commit order matches counter order: sorting by when each transaction returned
    // gives the same sequence as sorting by the number it was assigned.
    const byFinish = [...results].sort((a, b) => (a.finishedAt < b.finishedAt ? -1 : 1));
    const byNumber = [...results].sort((a, b) => a.globalSeq - b.globalSeq);
    expect(byFinish.map((r) => r.globalSeq)).toEqual(byNumber.map((r) => r.globalSeq));
  });

  it('converges regardless of how concurrent writes interleaved', async () => {
    const documentId = await newDocument();
    const docs = Array.from({ length: 6 }, (_, i) => new Doc(`w${String(i)}`));

    // Everyone starts from the same base so their inserts are genuinely concurrent.
    const base = docs[0]!.insert(0, 'base');
    for (const doc of docs.slice(1)) doc.applyUpdate(base);
    await store.persist(documentId, base);

    await Promise.all(
      docs.map(async (doc, i) => {
        await store.persist(documentId, doc.insert(2, `<${String(i)}>`));
      }),
    );

    const first = await store.load(documentId, 'reader-1');
    const second = await store.load(documentId, 'reader-2');
    expect(first.doc.toString()).toBe(second.doc.toString());
    expect(first.doc.toString()).toHaveLength('base'.length + 6 * 3);
  });
});

describe('snapshots', () => {
  it('loading from a snapshot plus its tail equals a full replay', async () => {
    // The Phase 3 Definition of Done: whatever the snapshot boundary is, the loader
    // must produce the same document a complete replay would.
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ minLength: 1, maxLength: 5 }), { minLength: 2, maxLength: 10 }),
        fc.nat({ max: 20 }),
        async (words, cut) => {
          const documentId = await newDocument();
          const author = new Doc('alice');
          // What a room holds: the same replica, fed every update as it is written.
          const mirror = new SequenceDoc('server');
          const cutAfter = cut % words.length;
          let replayedAfterSnapshot = 0;

          for (const [i, word] of words.entries()) {
            const update = author.insert(author.length, word);
            mirror.applyUpdate(update);
            const written = await store.persist(documentId, update);
            if (i === cutAfter) {
              await store.writeSnapshot(documentId, mirror, written.lastGlobalSeq);
              replayedAfterSnapshot = 0;
            } else if (i > cutAfter) {
              replayedAfterSnapshot += 1;
            }
          }

          const loaded = await store.load(documentId, 'reader');

          expect(loaded.doc.toString()).toBe(author.toString());
          expect(loaded.fromSnapshot).toBe(true);
          // And it really did take the shortcut, rather than quietly replaying it all.
          expect(loaded.opsReplayed).toBe(replayedAfterSnapshot);
        },
      ),
      { numRuns: 6 },
    );
  }, 120_000);

  it('replays only what the snapshot does not cover', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    const early = await store.persist(documentId, doc.insert(0, 'before '));
    const snapshotDoc = (await store.load(documentId, 'snap')).doc;
    await store.writeSnapshot(documentId, snapshotDoc, early.lastGlobalSeq);
    await store.persist(documentId, doc.insert(doc.length, 'after'));

    const loaded = await store.load(documentId, 'reader');
    expect(loaded.doc.toString()).toBe('before after');
    expect(loaded.fromSnapshot).toBe(true);
    expect(loaded.opsReplayed).toBe(1);
  });

  it('keeps tombstones across a snapshot', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    await store.persist(documentId, doc.insert(0, 'hello world'));
    const removed = await store.persist(documentId, doc.delete(5, 6));

    const loaded = await store.load(documentId, 'snap');
    await store.writeSnapshot(documentId, loaded.doc, removed.lastGlobalSeq);

    const restored = await store.load(documentId, 'reader');
    expect(restored.doc.toString()).toBe('hello');
    // The delete must still be known, or replaying the original insert would resurrect
    // the text it removed.
    expect(restored.doc.updateSince({}).deletes.length).toBeGreaterThan(0);
  });

  it('refuses to write a snapshot that is behind the newest one', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    const first = await store.persist(documentId, doc.insert(0, 'aa'));
    const second = await store.persist(documentId, doc.insert(2, 'bb'));

    const loaded = await store.load(documentId, 'snap');
    expect(await store.writeSnapshot(documentId, loaded.doc, second.lastGlobalSeq)).toBe(true);
    // Another instance, a moment behind, must not replace a newer snapshot with an
    // older one.
    expect(await store.writeSnapshot(documentId, loaded.doc, first.lastGlobalSeq)).toBe(false);
    expect(await store.latestSnapshotSeq(documentId)).toBe(second.lastGlobalSeq);
  });

  it('lets only one of two simultaneous snapshot writers through', async () => {
    const documentId = await newDocument();
    const doc = new Doc('alice');
    const written = await store.persist(documentId, doc.insert(0, 'contended'));
    const loaded = await store.load(documentId, 'snap');

    const outcomes = await Promise.all([
      store.writeSnapshot(documentId, loaded.doc, written.lastGlobalSeq),
      store.writeSnapshot(documentId, loaded.doc, written.lastGlobalSeq),
      store.writeSnapshot(documentId, loaded.doc, written.lastGlobalSeq),
    ]);

    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });
});
