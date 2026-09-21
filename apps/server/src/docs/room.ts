import type { Doc, Update, VersionVector } from '@tandem/crdt';
import type { AwarenessState } from '@tandem/protocol';

import type { DocumentStore } from './store.js';

/**
 * One document held in memory, plus the connections currently editing it.
 *
 * The server keeps its own CRDT replica rather than relaying opaque bytes. That is what
 * lets it answer a reconnecting client's version vector with exactly what that client is
 * missing, and it is only affordable because the CRDT is the same code on both sides.
 *
 * The write path follows PROJECT_PLAN.md section 8.2: integrate into memory, batch the
 * operations that actually took effect, write them in one transaction, and only then
 * acknowledge the sender and broadcast to everyone else.
 */

/** A connection's view from the room's side. Kept minimal so tests can stand one up. */
export interface RoomMember {
  readonly clientId: string;
  readonly send: (update: Update) => void;
  readonly ack: (mid: number) => void;
  readonly fail: (message: string) => void;
  readonly sendAwareness: (peers: Record<string, AwarenessState>) => void;
}

export interface RoomOptions {
  /** How long to accumulate operations before writing them. */
  readonly flushMs?: number;
  /** Write immediately once this many operations are waiting. */
  readonly flushOps?: number;
  /** Write a compaction snapshot after this many operations. */
  readonly snapshotEvery?: number;
  /** How long a presence entry survives without a heartbeat. */
  readonly presenceTtlMs?: number;
}

interface BatchEntry {
  readonly origin: RoomMember;
  readonly update: Update;
}

interface Waiter {
  readonly member: RoomMember;
  readonly mid: number;
}

interface Presence {
  readonly state: AwarenessState;
  readonly expiresAt: number;
}

const DEFAULTS = {
  flushMs: 20,
  flushOps: 100,
  snapshotEvery: 5000,
  presenceTtlMs: 30_000,
} as const;

function countOps(update: Update): number {
  return update.inserts.length + update.deletes.length;
}

function mergeExcept(entries: readonly BatchEntry[], exclude: RoomMember): Update {
  const inserts = [];
  const deletes = [];
  for (const entry of entries) {
    if (entry.origin === exclude) continue;
    inserts.push(...entry.update.inserts);
    deletes.push(...entry.update.deletes);
  }
  return { inserts, deletes };
}

export class DocRoom {
  readonly docId: string;
  readonly doc: Doc;

  readonly #store: DocumentStore;
  readonly #options: Required<RoomOptions>;
  readonly #members = new Set<RoomMember>();

  #lastActivity = Date.now();
  /** Highest `global_seq` this room has written or replayed. The anti-entropy cursor. */
  #lastGlobalSeq: number;
  #lastSnapshotSeq: number;

  /**
   * Who is where, by replica id.
   *
   * Never persisted and never written to the database: a cursor is worthless a second
   * after the person who owns it disconnects, and storing it would mean cleaning it up.
   * Entries expire on a timer instead, so a client that vanishes without a close frame
   * — a laptop lid closing — does not leave a ghost cursor behind.
   */
  #presence = new Map<string, Presence>();

  #batch: BatchEntry[] = [];
  #waiters: Waiter[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Serialises flushes, so two writes never interleave their counter bumps. */
  #flushing: Promise<void> = Promise.resolve();

  private constructor(
    docId: string,
    doc: Doc,
    store: DocumentStore,
    lastGlobalSeq: number,
    lastSnapshotSeq: number,
    options: RoomOptions,
  ) {
    this.docId = docId;
    this.doc = doc;
    this.#store = store;
    this.#lastGlobalSeq = lastGlobalSeq;
    this.#lastSnapshotSeq = lastSnapshotSeq;
    this.#options = { ...DEFAULTS, ...options };
  }

  /** Rebuilds the room from the newest snapshot plus everything after it. */
  static async load(
    docId: string,
    replicaId: string,
    store: DocumentStore,
    options: RoomOptions = {},
  ): Promise<DocRoom> {
    const loaded = await store.load(docId, replicaId);
    const snapshotSeq = await store.latestSnapshotSeq(docId);
    return new DocRoom(docId, loaded.doc, store, loaded.lastGlobalSeq, snapshotSeq, options);
  }

  get memberCount(): number {
    return this.#members.size;
  }

  get lastActivity(): number {
    return this.#lastActivity;
  }

  get lastGlobalSeq(): number {
    return this.#lastGlobalSeq;
  }

  /** Operations still waiting for a dependency. Should return to zero. */
  get pendingCount(): number {
    return this.doc.pendingCount;
  }

  get unflushedOps(): number {
    return this.#batch.reduce((total, entry) => total + countOps(entry.update), 0);
  }

  join(member: RoomMember): void {
    this.#members.add(member);
    this.#lastActivity = Date.now();
  }

  leave(member: RoomMember): void {
    this.#members.delete(member);
    this.#lastActivity = Date.now();
    if (this.#presence.delete(member.clientId)) this.#broadcastPresence();
    // Anything this member was waiting on will never be acknowledged, but the
    // operations themselves are already integrated and will still be written.
    this.#waiters = this.#waiters.filter((waiter) => waiter.member !== member);
  }

  /** Everything the holder of `since` has not seen, plus the full delete set. */
  catchUp(since: VersionVector): { update: Update; sv: VersionVector } {
    return { update: this.doc.updateSince(since), sv: this.doc.versionVector() };
  }

  // ------------------------------------------------------------------- presence

  /**
   * Records where a member is, and tells everyone else.
   *
   * `null` means "I have no cursor here any more", which is what a client sends when it
   * loses focus. It is not the same as disconnecting.
   */
  setPresence(member: RoomMember, state: AwarenessState | null, now: number = Date.now()): void {
    if (state === null) {
      if (!this.#presence.delete(member.clientId)) return;
    } else {
      this.#presence.set(member.clientId, {
        state,
        expiresAt: now + this.#options.presenceTtlMs,
      });
    }
    this.#expirePresence(now);
    this.#broadcastPresence(member);
  }

  /** Everyone's presence except the asker's own, which they already know. */
  presenceFor(member: RoomMember, now: number = Date.now()): Record<string, AwarenessState> {
    this.#expirePresence(now);
    const peers: Record<string, AwarenessState> = {};
    for (const [clientId, presence] of this.#presence) {
      if (clientId !== member.clientId) peers[clientId] = presence.state;
    }
    return peers;
  }

  /** Drops expired entries and notifies if anything went. Called on a timer. */
  sweepPresence(now: number = Date.now()): number {
    const removed = this.#expirePresence(now);
    if (removed > 0) this.#broadcastPresence();
    return removed;
  }

  get presenceCount(): number {
    return this.#presence.size;
  }

  #expirePresence(now: number): number {
    let removed = 0;
    for (const [clientId, presence] of this.#presence) {
      if (presence.expiresAt <= now) {
        this.#presence.delete(clientId);
        removed += 1;
      }
    }
    return removed;
  }

  /** Sends each member everyone else's cursors. Skipping `except` is optional. */
  #broadcastPresence(except?: RoomMember): void {
    for (const member of this.#members) {
      if (member === except) continue;
      member.sendAwareness(this.presenceFor(member));
    }
  }

  /**
   * Integrates a client's update and queues it for the next write.
   *
   * The sender is acknowledged only once the batch has committed, because until then
   * the edit would not survive a restart and an ack would be a promise the server
   * cannot keep. Peers hear about it at the same moment, for the same reason.
   *
   * What goes into the batch is the *effect* on the server's replica, not the bytes the
   * client sent: a causally blocked operation has not taken effect and must not become
   * durable, or a replay would hand it back and it would block again.
   */
  submit(member: RoomMember, update: Update, mid: number): void {
    const before = this.doc.versionVector();
    const deletedBefore = this.doc.deletedCount;

    this.doc.applyUpdate(update);
    this.#lastActivity = Date.now();

    const inserts = this.doc.updateSince(before).inserts;
    // `updateSince` reports the document's whole delete set, which grows without bound.
    // The client's own ranges are bounded by the message size and are idempotent.
    const deletesLanded = this.doc.deletedCount > deletedBefore;
    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };

    if (inserts.length > 0 || deletesLanded) {
      this.#batch.push({ origin: member, update: effective });
    }
    this.#waiters.push({ member, mid });

    if (this.unflushedOps >= this.#options.flushOps) {
      void this.flush();
    } else {
      this.#scheduleFlush();
    }
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      void this.flush();
    }, this.#options.flushMs);
    this.#flushTimer.unref?.();
  }

  /**
   * Writes the batch, then acknowledges and broadcasts.
   *
   * Flushes are chained rather than run concurrently. Two overlapping writes to the same
   * document would both bump the counter and both be correct, but the second would be
   * blocked on the first's row lock anyway — queueing here keeps that contention out of
   * the database.
   */
  async flush(): Promise<void> {
    const run = this.#flushing.then(async () => {
      if (this.#flushTimer !== null) {
        clearTimeout(this.#flushTimer);
        this.#flushTimer = null;
      }

      const entries = this.#batch;
      const waiters = this.#waiters;
      if (entries.length === 0 && waiters.length === 0) return;
      this.#batch = [];
      this.#waiters = [];

      const merged: Update = {
        inserts: entries.flatMap((entry) => entry.update.inserts),
        deletes: entries.flatMap((entry) => entry.update.deletes),
      };

      try {
        if (countOps(merged) > 0) {
          const written = await this.#store.persist(this.docId, merged);
          this.#lastGlobalSeq = Math.max(this.#lastGlobalSeq, written.lastGlobalSeq);
        }
      } catch (error) {
        // The operations are integrated in memory but not durable. Telling the senders
        // is the only honest thing to do: they still hold the edits and will resend
        // them when they reconnect.
        for (const waiter of waiters) waiter.member.fail('could not persist your changes');
        throw error;
      }

      for (const waiter of waiters) waiter.member.ack(waiter.mid);
      for (const member of this.#members) {
        const forMember = mergeExcept(entries, member);
        if (countOps(forMember) > 0) member.send(forMember);
      }

      await this.#maybeSnapshot();
    });

    // Keep the chain alive even when this flush failed, or every later flush would
    // inherit the rejection.
    this.#flushing = run.catch(() => undefined);
    return run;
  }

  async #maybeSnapshot(): Promise<void> {
    if (this.#lastGlobalSeq - this.#lastSnapshotSeq < this.#options.snapshotEvery) return;
    const upTo = this.#lastGlobalSeq;
    const written = await this.#store.writeSnapshot(this.docId, this.doc, upTo);
    if (written) this.#lastSnapshotSeq = upTo;
  }

  /** Writes a snapshot unconditionally. Used when the room is about to be evicted. */
  async snapshotNow(): Promise<boolean> {
    await this.flush();
    if (this.#lastGlobalSeq <= this.#lastSnapshotSeq) return false;
    const written = await this.#store.writeSnapshot(this.docId, this.doc, this.#lastGlobalSeq);
    if (written) this.#lastSnapshotSeq = this.#lastGlobalSeq;
    return written;
  }
}
