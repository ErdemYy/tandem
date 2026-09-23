import type { ClientId } from '../types.js';

import type { FileId, FileRecord, FileSummary, FileTreeOp, LWWRegister } from './types.js';

/**
 * The reference implementation of the file-tree CRDT.
 *
 * Its job is to be *obviously* right so anything faster we might write later has
 * something to be differentially tested against. Nothing here should be made clever.
 *
 * The algorithm and the reasoning behind each choice are in
 * `docs/adr/0016-file-tree-as-a-crdt.md`.
 *
 * ### The rules, in one paragraph
 *
 * Each file record has a stable `id`, an LWW-register `path`, an LWW-register
 * `language`, and a monotonic `deleted` flag. A `file.create` for an unseen id
 * creates the record; a duplicate `file.create` is a no-op (idempotent), so `id`
 * collisions from the *same* clock tick converge to whichever one arrived first.
 * `file.rename` and `file.setLanguage` update the corresponding register when the
 * incoming `(lamport, client)` is *strictly greater* than the current one — even
 * on a tombstoned record, because dropping the register update there would make
 * the final state depend on delivery order. `deleted` is monotonic on its own; a
 * rename never resurrects the file. `file.delete` sets `deleted = true`
 * unconditionally, with the tombstone stamp itself LWW so two concurrent deletes
 * agree on their `deletedAt`.
 *
 * ### Delivery
 *
 * `apply` and `applyAll` accept operations in any order. An op whose target record
 * has not arrived yet is buffered on `#pending`; every apply retries the pending
 * queue until nothing else can integrate. This is the same fixpoint the reference
 * `Doc` uses, and it is why the convergence property test can shuffle deliveries
 * arbitrarily and still see every replica end up equal.
 */
export class FileTreeReference {
  readonly clientId: ClientId;

  /** Every file this replica has ever integrated an op for, tombstones included. */
  #records = new Map<FileId, FileRecord>();

  /**
   * Deletes whose target record has not arrived yet.
   *
   * Kept so a `file.delete` that arrived out of order can still land — when the
   * matching `file.create` arrives, the record is born deleted.
   */
  #pendingDeletes = new Map<FileId, { lamport: number; client: ClientId }>();

  /**
   * Renames and language changes whose target record has not arrived yet.
   *
   * Small queue on purpose: the two operations that need a record are the only
   * ones that can block, and both remain integrable across any number of apply
   * calls once the create arrives.
   */
  #pending: FileTreeOp[] = [];

  /** The largest Lamport timestamp seen anywhere. */
  #clock = 0;

  constructor(clientId: ClientId) {
    this.clientId = clientId;
  }

  // ---------------------------------------------------------------- local edits

  /**
   * Creates a file with the given `id`.
   *
   * The caller supplies the id — 128 bits of entropy in production, whatever the
   * test needs otherwise — because keeping id generation out of this package is what
   * keeps its runtime dependency list at zero (ADR-0016 and CLAUDE.md's
   * zero-dependency rule).
   */
  createFile(id: FileId, path: string, language: string | null = null): FileTreeOp {
    const op: FileTreeOp = {
      t: 'file.create',
      id,
      path,
      language,
      lamport: this.#nextLamport(),
      client: this.clientId,
    };
    this.#integrate(op);
    this.#drainPending();
    return op;
  }

  /**
   * Renames a file. Returns `null` if the file is unknown or already deleted — the
   * caller wanted to change something that no longer exists, and there is no op to
   * broadcast.
   */
  renameFile(id: FileId, path: string): FileTreeOp | null {
    const record = this.#records.get(id);
    if (record === undefined || record.deleted) return null;
    const op: FileTreeOp = {
      t: 'file.rename',
      id,
      path,
      lamport: this.#nextLamport(),
      client: this.clientId,
    };
    this.#integrate(op);
    return op;
  }

  /** Sets a file's language, or returns null when it can't. */
  setLanguage(id: FileId, language: string | null): FileTreeOp | null {
    const record = this.#records.get(id);
    if (record === undefined || record.deleted) return null;
    const op: FileTreeOp = {
      t: 'file.setLanguage',
      id,
      language,
      lamport: this.#nextLamport(),
      client: this.clientId,
    };
    this.#integrate(op);
    return op;
  }

  /**
   * Deletes a file. Idempotent — a second `delete` on an already-deleted file
   * produces no op. Returns `null` for unknown ids because those have never been
   * created here, and inventing a delete for them is not this API's job.
   */
  deleteFile(id: FileId): FileTreeOp | null {
    const record = this.#records.get(id);
    if (record === undefined || record.deleted) return null;
    const op: FileTreeOp = {
      t: 'file.delete',
      id,
      lamport: this.#nextLamport(),
      client: this.clientId,
    };
    this.#integrate(op);
    return op;
  }

  // --------------------------------------------------------------- remote edits

  /** Applies a single op. Order-independent by design; see the class comment. */
  apply(op: FileTreeOp): void {
    this.#advanceClock(op.lamport);
    this.#integrate(op);
    this.#drainPending();
  }

  /** Applies many ops. Same semantics as calling `apply` once per op. */
  applyAll(ops: readonly FileTreeOp[]): void {
    for (const op of ops) {
      this.#advanceClock(op.lamport);
      this.#integrate(op);
    }
    this.#drainPending();
  }

  // ---------------------------------------------------------------- queries

  /** The whole record, tombstones and all. `null` if the id is unknown. */
  get(id: FileId): FileRecord | null {
    return this.#records.get(id) ?? null;
  }

  /**
   * Visible files, sorted by path. This is what an explorer renders.
   *
   * Two visible files with the same path are both returned — the CRDT keeps them
   * consistent; the caller (usually the client UI, ADR-0016) decides how to
   * disambiguate, typically by renaming the LWW-loser to `path (2).ts`.
   */
  list(): FileSummary[] {
    const summaries: FileSummary[] = [];
    for (const record of this.#records.values()) {
      if (record.deleted) continue;
      summaries.push({ id: record.id, path: record.path.value, language: record.language.value });
    }
    // Ties on `path` are broken by `id` so `list()` is a total order — otherwise
    // two files at the same colliding path (see ADR-0016) would swap positions
    // depending on Map iteration, and tests that compare visible listings between
    // replicas would flake.
    summaries.sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return summaries;
  }

  /**
   * Every record, tombstones included. Used to compare two replicas for equality;
   * a shipping caller would not read this.
   */
  raw(): FileRecord[] {
    return [...this.#records.values()];
  }

  /** How many records are waiting on a create to arrive. Zero in steady state. */
  get pendingCount(): number {
    return this.#pending.length + this.#pendingDeletes.size;
  }

  // ---------------------------------------------------------------- internals

  #nextLamport(): number {
    this.#clock += 1;
    return this.#clock;
  }

  #advanceClock(lamport: number): void {
    if (lamport >= this.#clock) this.#clock = lamport + 1;
  }

  /**
   * Applies one op, or buffers it if the record it targets has not arrived yet.
   *
   * Only rename and setLanguage can buffer. Create is idempotent; delete lands in
   * `#pendingDeletes` so the tombstone is remembered even without a record.
   */
  #integrate(op: FileTreeOp): void {
    switch (op.t) {
      case 'file.create': {
        if (this.#records.has(op.id)) return; // idempotent
        const pendingDel = this.#pendingDeletes.get(op.id);
        const pathReg: LWWRegister<string> = {
          value: op.path,
          lamport: op.lamport,
          client: op.client,
        };
        const languageReg: LWWRegister<string | null> = {
          value: op.language,
          lamport: op.lamport,
          client: op.client,
        };
        this.#records.set(op.id, {
          id: op.id,
          createdBy: op.client,
          path: pathReg,
          language: languageReg,
          deleted: pendingDel !== undefined,
          deletedAt: pendingDel ?? null,
        });
        this.#pendingDeletes.delete(op.id);
        return;
      }
      case 'file.rename': {
        const record = this.#records.get(op.id);
        if (record === undefined) {
          this.#pending.push(op);
          return;
        }
        // The LWW rule applies to the register regardless of the delete flag.
        // Dropping it on tombstones is tempting — the file is gone; who cares
        // where its path pointed? — but that answer depends on order: a rename
        // arriving before delete would land, a rename arriving after would not,
        // and two replicas seeing the same set of ops in different orders would
        // then disagree on the path register. `deleted` is monotonic on its own;
        // rename does not resurrect. See ADR-0016.
        if (!strictlyGreater(op.lamport, op.client, record.path.lamport, record.path.client))
          return;
        this.#records.set(op.id, {
          ...record,
          path: { value: op.path, lamport: op.lamport, client: op.client },
        });
        return;
      }
      case 'file.setLanguage': {
        const record = this.#records.get(op.id);
        if (record === undefined) {
          this.#pending.push(op);
          return;
        }
        if (
          !strictlyGreater(op.lamport, op.client, record.language.lamport, record.language.client)
        ) {
          return;
        }
        this.#records.set(op.id, {
          ...record,
          language: { value: op.language, lamport: op.lamport, client: op.client },
        });
        return;
      }
      case 'file.delete': {
        const record = this.#records.get(op.id);
        if (record === undefined) {
          // Remember the delete so the record is born deleted when create arrives.
          // If several deletes arrive for the same missing id, keep the one with
          // the greater (lamport, client) — same LWW rule, applied to the tombstone
          // itself so replays converge on the same deletedAt.
          const existing = this.#pendingDeletes.get(op.id);
          if (
            existing === undefined ||
            strictlyGreater(op.lamport, op.client, existing.lamport, existing.client)
          ) {
            this.#pendingDeletes.set(op.id, { lamport: op.lamport, client: op.client });
          }
          return;
        }
        if (record.deleted) {
          // Already tombstoned. Keep the tombstone stamp with the LWW-greater
          // (lamport, client); otherwise two replicas that saw two concurrent
          // deletes in different orders would end on different `deletedAt`s.
          if (
            record.deletedAt === null ||
            strictlyGreater(
              op.lamport,
              op.client,
              record.deletedAt.lamport,
              record.deletedAt.client,
            )
          ) {
            this.#records.set(op.id, {
              ...record,
              deletedAt: { lamport: op.lamport, client: op.client },
            });
          }
          return;
        }
        this.#records.set(op.id, {
          ...record,
          deleted: true,
          deletedAt: { lamport: op.lamport, client: op.client },
        });
      }
    }
  }

  /**
   * Retry the pending queue until no progress is made.
   *
   * One create can unblock any number of renames and setLanguages queued behind it,
   * and one of those can trigger another (in principle — the tree does not really
   * chain, but the loop is cheap and it keeps the fixpoint honest).
   */
  #drainPending(): void {
    if (this.#pending.length === 0) return;
    let progress = true;
    while (progress) {
      progress = false;
      const queue = this.#pending;
      this.#pending = [];
      for (const op of queue) {
        const before = this.#pending.length;
        this.#integrate(op);
        // `#integrate` re-queues by pushing onto `#pending`. If it did not, this op
        // integrated for real and we made progress.
        if (this.#pending.length === before) progress = true;
      }
    }
  }
}

/**
 * Strict total order on `(lamport, client)`.
 *
 * Strictly greater means the two `(lamport, client)` pairs are not equal and the
 * left is above the right in the total order. Equal pairs are treated as the same
 * write (redelivery) rather than as a new one — this is what makes applying the
 * same op twice a no-op.
 */
function strictlyGreater(
  aLamport: number,
  aClient: ClientId,
  bLamport: number,
  bClient: ClientId,
): boolean {
  if (aLamport !== bLamport) return aLamport > bLamport;
  if (aClient === bClient) return false;
  return aClient > bClient;
}
