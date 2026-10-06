import { SequenceDoc, type DeleteRange, type InsertOp, type Update } from '@tandem/crdt';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { fileOps, fileSnapshots, workspaceFiles } from '../db/schema.js';
import { opsPersisted, pgWriteSeconds } from '../metrics/registry.js';

/**
 * Persistence for one file's operation log and snapshots.
 *
 * The exact shape as `DocumentStore` (ADR-0005), rescoped from a document to a
 * (workspace, file) pair (ADR-0015, ADR-0016). Every method here has a direct sibling
 * in the docs store and the correctness argument transfers verbatim: the per-file
 * `op_counter` on `workspace_files` is bumped in the same transaction that writes the
 * op rows, so the row lock serialises concurrent writers and counter order *is* commit
 * order. That is what makes the per-file anti-entropy cursor safe.
 *
 * The counter lives on `workspace_files`, not on `workspaces`, because each file is
 * its own CRDT (ADR-0015) and shares nothing with the others: a busy file must not
 * queue writers to a different, quiet one.
 */

export interface PersistedUpdate {
  /**
   * The lowest `op_counter` reserved by this write, 0 when nothing was written.
   * The caller needs it to tell whether its own write is contiguous with what it
   * has already applied: a write whose first counter is not `frontier + 1` means
   * another instance committed the counters in between, and this instance must
   * catch up on them before advancing its anti-entropy cursor — otherwise those
   * ops fall below the cursor and are never read again (ADR-0020).
   */
  readonly firstOpCounter: number;
  /** The highest `op_counter` written. 0 when nothing was written. */
  readonly lastOpCounter: number;
  readonly opsWritten: number;
}

export interface LoadedFile {
  readonly doc: SequenceDoc;
  /** Cursor for anti-entropy and for deciding when the next snapshot is due. */
  readonly lastOpCounter: number;
  readonly fromSnapshot: boolean;
  readonly opsReplayed: number;
}

interface PendingOp {
  readonly kind: 'ins' | 'del';
  readonly clientId: string;
  readonly clientSeq: number | null;
  readonly payload: InsertOp | DeleteRange[];
}

/**
 * Splits an update into rows the same way `DocumentStore` does — one row per insert,
 * one row for all deletes. See `docs/store.ts` for the argument in full.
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

export class WorkspaceFileStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  /**
   * Writes a batch of operations for one file and returns where they landed.
   *
   * The counter bump and the insert share one transaction — same argument as
   * `DocumentStore.persist`, only the row that gets locked is on `workspace_files`
   * instead of `documents`. Retransmits collide on the `(file, client, seq)` unique
   * index and are dropped without duplicating the payload; the counter number they
   * reserved is spent, leaving a harmless gap the cursor never asks about.
   *
   * Rejects when the file row does not exist. A caller must have applied the
   * `file.create` tree op before the first content op, otherwise the FK would fail
   * later anyway.
   */
  async persist(workspaceId: string, fileId: string, update: Update): Promise<PersistedUpdate> {
    const rows = toRows(update);
    if (rows.length === 0) return { firstOpCounter: 0, lastOpCounter: 0, opsWritten: 0 };

    const stop = pgWriteSeconds.startTimer();
    let result: PersistedUpdate;
    try {
      result = await this.#db.transaction(async (tx) => {
        const [counter] = await tx
          .update(workspaceFiles)
          .set({
            opCounter: sql`${workspaceFiles.opCounter} + ${rows.length}`,
            updatedAt: new Date(),
          })
          .where(and(eq(workspaceFiles.workspaceId, workspaceId), eq(workspaceFiles.id, fileId)))
          .returning({ opCounter: workspaceFiles.opCounter });

        if (counter === undefined) throw new Error(`no such file: ${fileId}`);

        const last = counter.opCounter;
        const first = last - rows.length + 1;

        const written = await tx
          .insert(fileOps)
          .values(
            rows.map((row, i) => ({
              workspaceId,
              fileId,
              opCounter: first + i,
              kind: row.kind,
              clientId: row.clientId,
              clientSeq: row.clientSeq,
              payload: row.payload,
            })),
          )
          .onConflictDoNothing()
          .returning({ opCounter: fileOps.opCounter });

        return { firstOpCounter: first, lastOpCounter: last, opsWritten: written.length };
      });
    } finally {
      stop();
    }
    // `written.length` is what actually landed after `onConflictDoNothing` — the
    // counter measures durable, non-duplicate work, not attempts.
    if (result.opsWritten > 0) opsPersisted.inc(result.opsWritten);
    return result;
  }

  /**
   * Rebuilds one file: the newest snapshot, then every operation after it.
   *
   * A file with no snapshot replays its whole log — that is what `writeSnapshot`
   * exists to bound. Keyed on `fileId` alone because it is a global PK; workspace
   * membership is enforced by the room a level up.
   */
  async load(fileId: string, replicaId: string): Promise<LoadedFile> {
    const [snapshot] = await this.#db
      .select()
      .from(fileSnapshots)
      .where(eq(fileSnapshots.fileId, fileId))
      .orderBy(desc(fileSnapshots.upTo))
      .limit(1);

    const doc =
      snapshot === undefined
        ? new SequenceDoc(replicaId)
        : SequenceDoc.decodeState(new Uint8Array(snapshot.state), replicaId);
    const from = snapshot?.upTo ?? 0;

    const rows = await this.#db
      .select({ kind: fileOps.kind, payload: fileOps.payload, opCounter: fileOps.opCounter })
      .from(fileOps)
      .where(and(eq(fileOps.fileId, fileId), gt(fileOps.opCounter, from)))
      .orderBy(asc(fileOps.opCounter));

    if (rows.length > 0) doc.applyUpdate(toUpdate(rows));

    return {
      doc,
      lastOpCounter: rows[rows.length - 1]?.opCounter ?? from,
      fromSnapshot: snapshot !== undefined,
      opsReplayed: rows.length,
    };
  }

  /**
   * Operations after `from`, in commit order — the per-file anti-entropy read.
   *
   * Sibling of `DocumentStore.operationsSince`, only per-file. Keys on `fileId` so
   * it hits the `(file_id, op_counter)` primary key directly; the workspace-scoped
   * secondary index is for cross-file scans, not the hot per-file catch-up.
   */
  async operationsSince(
    fileId: string,
    from: number,
  ): Promise<{ update: Update; lastOpCounter: number }> {
    const rows = await this.#db
      .select({ kind: fileOps.kind, payload: fileOps.payload, opCounter: fileOps.opCounter })
      .from(fileOps)
      .where(and(eq(fileOps.fileId, fileId), gt(fileOps.opCounter, from)))
      .orderBy(asc(fileOps.opCounter));

    return { update: toUpdate(rows), lastOpCounter: rows[rows.length - 1]?.opCounter ?? from };
  }

  /**
   * Writes a compaction snapshot for one file, if no other instance is already
   * writing one for the same file.
   *
   * The advisory lock is scoped to the file — two files in the same workspace may
   * snapshot in parallel, and only two instances racing on the *same* file are
   * serialised. `pg_try_advisory_xact_lock` returns immediately rather than queueing:
   * the runner-up has nothing useful to do, since the winner is producing the same
   * snapshot.
   */
  async writeSnapshot(
    workspaceId: string,
    fileId: string,
    doc: SequenceDoc,
    upTo: number,
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const [lock] = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${fileId})) AS locked`,
      );
      if (lock?.locked !== true) return false;

      const [existing] = await tx
        .select({ upTo: fileSnapshots.upTo })
        .from(fileSnapshots)
        .where(eq(fileSnapshots.fileId, fileId))
        .orderBy(desc(fileSnapshots.upTo))
        .limit(1);

      // Another instance may have snapshotted further ahead while we were queueing.
      if (existing !== undefined && existing.upTo >= upTo) return false;

      await tx.insert(fileSnapshots).values({
        workspaceId,
        fileId,
        upTo,
        state: Buffer.from(doc.encodeState()),
      });
      return true;
    });
  }

  async latestSnapshotSeq(fileId: string): Promise<number> {
    const [row] = await this.#db
      .select({ upTo: fileSnapshots.upTo })
      .from(fileSnapshots)
      .where(eq(fileSnapshots.fileId, fileId))
      .orderBy(desc(fileSnapshots.upTo))
      .limit(1);
    return row?.upTo ?? 0;
  }
}
