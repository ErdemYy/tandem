import { SequenceDoc, type DeleteRange, type InsertOp, type Update } from '@tandem/crdt';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { docOps, docSnapshots, documents } from '../db/schema.js';

/**
 * Persistence for a document's operation log and snapshots.
 *
 * The write path in PROJECT_PLAN.md section 8.2, with the ordering amended by ADR-0005:
 * `global_seq` comes from a counter on the document's own row rather than from a shared
 * `bigserial`, so counter order is commit order and the anti-entropy cursor in Phase 5
 * can safely say "give me everything above what I have".
 */

export interface PersistedUpdate {
  /** The highest `global_seq` written. 0 when nothing was written. */
  readonly lastGlobalSeq: number;
  readonly opsWritten: number;
}

export interface LoadedDocument {
  readonly doc: SequenceDoc;
  /** The cursor for anti-entropy and for deciding when the next snapshot is due. */
  readonly lastGlobalSeq: number;
  readonly fromSnapshot: boolean;
  readonly opsReplayed: number;
}

/** One row's worth of operation, before a `global_seq` has been assigned to it. */
interface PendingOp {
  readonly kind: 'ins' | 'del';
  readonly clientId: string;
  readonly clientSeq: number | null;
  readonly payload: InsertOp | DeleteRange[];
}

/**
 * Splits an update into rows.
 *
 * Inserts become one row each, keyed by `(document, client, seq)` so a retransmission
 * collides with the unique index instead of duplicating. All the deletes in one update
 * become a single row: they consume no `seq`, so there is nothing to key them by, and
 * they are idempotent, so writing them more than once costs storage and nothing else.
 */
function toRows(update: Update): PendingOp[] {
  const rows: PendingOp[] = update.inserts.map((op) => ({
    kind: 'ins' as const,
    clientId: op.id.client,
    clientSeq: op.id.seq,
    payload: op,
  }));

  if (update.deletes.length > 0) {
    rows.push({
      kind: 'del',
      clientId: update.deletes[0]?.client ?? '',
      clientSeq: null,
      payload: update.deletes,
    });
  }

  return rows;
}

function toUpdate(rows: readonly { kind: string; payload: unknown }[]): Update {
  const inserts: InsertOp[] = [];
  const deletes: DeleteRange[] = [];
  for (const row of rows) {
    if (row.kind === 'ins') inserts.push(row.payload as InsertOp);
    else deletes.push(...(row.payload as DeleteRange[]));
  }
  return { inserts, deletes };
}

export class DocumentStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /**
   * Writes a batch of operations and returns where they landed.
   *
   * The counter bump and the inserts share one transaction, which is the whole point:
   * the `UPDATE ... RETURNING` takes a row lock, so concurrent writers to the same
   * document queue behind it and their numbers come out in commit order (ADR-0005).
   *
   * Only operations that actually integrated into the in-memory replica should reach
   * here. Something causally blocked has not taken effect and must not be durable —
   * otherwise a replay would hand it back and it would block again.
   */
  async persist(documentId: string, update: Update): Promise<PersistedUpdate> {
    const rows = toRows(update);
    if (rows.length === 0) return { lastGlobalSeq: 0, opsWritten: 0 };

    return this.#db.transaction(async (tx) => {
      const [counter] = await tx
        .update(documents)
        .set({
          opCounter: sql`${documents.opCounter} + ${rows.length}`,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, documentId))
        .returning({ opCounter: documents.opCounter });

      if (counter === undefined) throw new Error(`no such document: ${documentId}`);

      const last = counter.opCounter;
      const first = last - rows.length + 1;

      const written = await tx
        .insert(docOps)
        .values(
          rows.map((row, i) => ({
            documentId,
            globalSeq: first + i,
            kind: row.kind,
            clientId: row.clientId,
            clientSeq: row.clientSeq,
            payload: row.payload,
          })),
        )
        // A retransmitted insert collides here. Its reserved number is spent, leaving a
        // gap, which is harmless: the cursor asks for "greater than", never for a
        // specific value.
        .onConflictDoNothing()
        .returning({ globalSeq: docOps.globalSeq });

      return { lastGlobalSeq: last, opsWritten: written.length };
    });
  }

  /**
   * Rebuilds a document: the newest snapshot, then every operation after it.
   *
   * A document with no snapshot replays its whole log, which is correct but slow — that
   * is what `writeSnapshot` exists to bound.
   */
  async load(documentId: string, replicaId: string): Promise<LoadedDocument> {
    const [snapshot] = await this.#db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.documentId, documentId))
      .orderBy(desc(docSnapshots.upToGlobal))
      .limit(1);

    const doc =
      snapshot === undefined
        ? new SequenceDoc(replicaId)
        : SequenceDoc.decodeState(new Uint8Array(snapshot.state), replicaId);
    const from = snapshot?.upToGlobal ?? 0;

    const rows = await this.#db
      .select({ kind: docOps.kind, payload: docOps.payload, globalSeq: docOps.globalSeq })
      .from(docOps)
      .where(and(eq(docOps.documentId, documentId), gt(docOps.globalSeq, from)))
      .orderBy(asc(docOps.globalSeq));

    if (rows.length > 0) doc.applyUpdate(toUpdate(rows));

    return {
      doc,
      lastGlobalSeq: rows[rows.length - 1]?.globalSeq ?? from,
      fromSnapshot: snapshot !== undefined,
      opsReplayed: rows.length,
    };
  }

  /** Operations after `from`, in commit order. The anti-entropy read in Phase 5. */
  async operationsSince(
    documentId: string,
    from: number,
  ): Promise<{ update: Update; lastGlobalSeq: number }> {
    const rows = await this.#db
      .select({ kind: docOps.kind, payload: docOps.payload, globalSeq: docOps.globalSeq })
      .from(docOps)
      .where(and(eq(docOps.documentId, documentId), gt(docOps.globalSeq, from)))
      .orderBy(asc(docOps.globalSeq));

    return { update: toUpdate(rows), lastGlobalSeq: rows[rows.length - 1]?.globalSeq ?? from };
  }

  /**
   * Writes a compaction snapshot, if no other instance is already writing one.
   *
   * `pg_try_advisory_xact_lock` returns immediately rather than queueing: when two
   * instances hold the same document, the second one has nothing useful to do by
   * waiting — the first is writing the same snapshot.
   *
   * Returns false when the lock was not available.
   */
  async writeSnapshot(documentId: string, doc: SequenceDoc, upToGlobal: number): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${documentId})) AS locked`,
      );
      if (lock?.locked !== true) return false;

      const [existing] = await tx
        .select({ upToGlobal: docSnapshots.upToGlobal })
        .from(docSnapshots)
        .where(eq(docSnapshots.documentId, documentId))
        .orderBy(desc(docSnapshots.upToGlobal))
        .limit(1);

      // Another instance may have snapshotted further ahead while we were queueing.
      if (existing !== undefined && existing.upToGlobal >= upToGlobal) return false;

      await tx.insert(docSnapshots).values({
        documentId,
        upToGlobal,
        state: Buffer.from(doc.encodeState()),
      });
      return true;
    });
  }

  async latestSnapshotSeq(documentId: string): Promise<number> {
    const [row] = await this.#db
      .select({ upToGlobal: docSnapshots.upToGlobal })
      .from(docSnapshots)
      .where(eq(docSnapshots.documentId, documentId))
      .orderBy(desc(docSnapshots.upToGlobal))
      .limit(1);
    return row?.upToGlobal ?? 0;
  }
}
