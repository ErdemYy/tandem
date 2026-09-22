import {
  CollectedOriginError,
  type SequenceDoc,
  type Update,
  type VersionVector,
} from '@tandem/crdt';
import type { AwarenessState } from '@tandem/protocol';

import type { ClusterBus } from '../cluster/bus.js';
import { nullBus } from '../cluster/bus.js';
import * as metrics from '../metrics/registry.js';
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
  /** Identifies this instance, so its own broadcasts can be ignored on the way back. */
  readonly instanceId?: string;
  readonly bus?: ClusterBus;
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
  /** When the update arrived, so the ack can be timed from the client's point of view. */
  readonly receivedAt: number;
}

interface Presence {
  readonly state: AwarenessState;
  readonly expiresAt: number;
}

const DEFAULTS = {
  instanceId: 'single',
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
  /**
   * Not readonly, because collection can force it to be rebuilt.
   *
   * See `#rebuildUncollected`: an instance that has collected a character can be handed
   * a logged operation that depends on it by a sibling that had not swept yet, and the
   * only correct answer is to reload the document without collecting.
   */
  doc: SequenceDoc;

  readonly #store: DocumentStore;
  readonly #options: Required<RoomOptions>;
  readonly #members = new Set<RoomMember>();

  readonly #bus: ClusterBus;

  #lastActivity = Date.now();
  /** Operations pulled from the log by anti-entropy rather than heard on the bus. */
  #repairs = 0;
  /** The replica id this room loads under, kept for rebuilding. */
  #replicaId: string;
  /**
   * Set when a logged operation could not be placed because this room had collected its
   * origin. Collection is then off for this document until the room is evicted, because
   * repeating it would repeat the rebuild.
   */
  #collectionDisabled = false;
  /** Elements this room has freed, for the metric. */
  #collectedElements = 0;
  /**
   * The anti-entropy cursor: everything at or below this `global_seq` has been applied.
   *
   * It is advanced **only** by reading the log — not by this room's own writes, and not
   * by what arrives on the bus. That looks overcautious and is not. Suppose instance A
   * writes operation 5 and the bus loses it, then this instance writes operation 6. The
   * highest number seen here is now 6, but 5 has never been applied. A cursor that
   * tracked "highest written" would ask for everything above 6 and step over 5 forever
   * — which is precisely the failure ADR-0005 set out to make impossible, reintroduced
   * one layer up.
   *
   * A read of `> cursor` returns a contiguous run, so the value after a read really
   * does mean "everything up to here". That also makes it the only safe bound to put on
   * a snapshot.
   */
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
    replicaId: string,
    doc: SequenceDoc,
    store: DocumentStore,
    lastGlobalSeq: number,
    lastSnapshotSeq: number,
    options: RoomOptions,
  ) {
    this.docId = docId;
    this.#replicaId = replicaId;
    this.doc = doc;
    this.#store = store;
    this.#lastGlobalSeq = lastGlobalSeq;
    this.#lastSnapshotSeq = lastSnapshotSeq;
    this.#options = { ...DEFAULTS, bus: options.bus ?? nullBus(), ...options };
    this.#bus = this.#options.bus;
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
    return new DocRoom(
      docId,
      replicaId,
      loaded.doc,
      store,
      loaded.lastGlobalSeq,
      snapshotSeq,
      options,
    );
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

  /** How many operations this room has had to fetch from the log. A Phase 5 metric. */
  get repairCount(): number {
    return this.#repairs;
  }

  /** Operations still waiting for a dependency. Should return to zero. */
  get pendingCount(): number {
    return this.doc.pendingCount;
  }

  /**
   * Everything the replica holds: visible characters and tombstones alike.
   *
   * What the size limit is measured against, because both cost the same memory.
   */
  get elementCount(): number {
    return this.doc.length + this.doc.deletedCount;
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
    if (this.#presence.delete(member.clientId)) {
      this.#broadcastPresence();
      // The other instances are serving the rest of the room and have their own copy of
      // this cursor. Without telling them, it lingers until the presence TTL expires —
      // half a minute of a caret belonging to somebody who has closed the tab.
      void this.#bus.publish(this.docId, {
        kind: 'presence',
        instanceId: this.#options.instanceId,
        clientId: member.clientId,
        state: null,
      });
    }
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
    this.#recordPresence(member.clientId, state, now);
    this.#broadcastPresence(member);
    // The other instances are serving the rest of the room. Without this, two people on
    // different servers see each other's edits but not each other's cursors.
    void this.#bus.publish(this.docId, {
      kind: 'presence',
      instanceId: this.#options.instanceId,
      clientId: member.clientId,
      state,
    });
  }

  /** Applies a cursor that arrived from another instance. */
  applyRemotePresence(clientId: string, state: AwarenessState | null): void {
    this.#recordPresence(clientId, state, Date.now());
    this.#broadcastPresence();
  }

  #recordPresence(clientId: string, state: AwarenessState | null, now: number): void {
    if (state === null) this.#presence.delete(clientId);
    else this.#presence.set(clientId, { state, expiresAt: now + this.#options.presenceTtlMs });
    this.#expirePresence(now);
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
    const receivedAt = Date.now();
    metrics.opsReceived.inc({ kind: 'ins' }, update.inserts.length);
    metrics.opsReceived.inc({ kind: 'del' }, update.deletes.length);

    const before = this.doc.versionVector();
    const deletedBefore = this.doc.deletedCount;

    const stopApplyTimer = metrics.applyUpdateSeconds.startTimer();
    this.doc.applyUpdate(update);
    stopApplyTimer();
    this.#lastActivity = receivedAt;

    const inserts = this.doc.updateSince(before).inserts;
    // `updateSince` reports the document's whole delete set, which grows without bound.
    // The client's own ranges are bounded by the message size and are idempotent.
    const deletesLanded = this.doc.deletedCount > deletedBefore;
    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };

    if (inserts.length > 0 || deletesLanded) {
      this.#batch.push({ origin: member, update: effective });
    }
    this.#waiters.push({ member, mid, receivedAt });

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

      let lastWritten = this.#lastGlobalSeq;
      try {
        if (countOps(merged) > 0) {
          const stopWriteTimer = metrics.pgWriteSeconds.startTimer();
          const written = await this.#store.persist(this.docId, merged);
          stopWriteTimer();
          metrics.opsPersisted.inc(written.opsWritten);
          // Deliberately not assigned to the cursor — see the field's comment. The next
          // anti-entropy read picks these up along with anything the bus dropped.
          lastWritten = written.lastGlobalSeq;
        }
      } catch (error) {
        // The operations are integrated in memory but not durable. Telling the senders
        // is the only honest thing to do: they still hold the edits and will resend
        // them when they reconnect.
        for (const waiter of waiters) waiter.member.fail('could not persist your changes');
        throw error;
      }

      const ackedAt = Date.now();
      for (const waiter of waiters) {
        metrics.ackLatencySeconds.observe((ackedAt - waiter.receivedAt) / 1000);
        waiter.member.ack(waiter.mid);
      }
      for (const member of this.#members) {
        const forMember = mergeExcept(entries, member);
        if (countOps(forMember) > 0) member.send(forMember);
      }

      // Published after the commit, so another instance never hears about an operation
      // that is not yet durable here. A failed publish is not a failed edit: the other
      // instances pick it up through anti-entropy.
      if (countOps(merged) > 0) {
        const stopPublishTimer = metrics.redisPublishSeconds.startTimer();
        await this.#bus.publish(this.docId, {
          kind: 'ops',
          instanceId: this.#options.instanceId,
          update: merged,
          lastGlobalSeq: lastWritten,
        });
        stopPublishTimer();
      }

      await this.#maybeSnapshot();
    });

    // Keep the chain alive even when this flush failed, or every later flush would
    // inherit the rejection.
    this.#flushing = run.catch(() => undefined);
    return run;
  }

  // ------------------------------------------------------- cross-instance sync

  /**
   * Applies an update that arrived from another instance.
   *
   * Memory only — the instance that took the edit from its client has already written
   * it. Writing it again would duplicate the rows and, worse, spend this document's
   * counter on operations that are already numbered.
   */
  applyRemote(update: Update, _lastGlobalSeq: number): void {
    const before = this.doc.versionVector();
    const deletedBefore = this.doc.deletedCount;

    try {
      this.doc.applyUpdate(update);
    } catch (error: unknown) {
      if (!(error instanceof CollectedOriginError)) throw error;
      // A sibling instance accepted this before it had swept, and wrote it to the log.
      // The operation is legitimate; this replica is the one that threw away what it
      // needs. Rebuilding without collecting is the correct answer and the reason
      // collection can be enabled at all across more than one instance — see ADR-0011.
      void this.#rebuildUncollected();
      return;
    }
    this.#lastActivity = Date.now();
    // The broadcast's `global_seq` is not adopted as the cursor: a message that arrived
    // says nothing about the messages that did not. Only a log read can move it.

    const inserts = this.doc.updateSince(before).inserts;
    const deletesLanded = this.doc.deletedCount > deletedBefore;
    if (inserts.length === 0 && !deletesLanded) return;

    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };
    for (const member of this.#members) member.send(effective);
  }

  /**
   * Catches up from the operation log.
   *
   * Redis pub/sub is at-most-once: a message published while this instance was
   * reconnecting is gone, and nothing will ever resend it. This reads everything above
   * the room's cursor instead, which is only sound because counter order is commit
   * order — see ADR-0005. With the plan's `bigserial` the cursor could step over an
   * operation that had not committed yet and never come back for it.
   *
   * Returns how many operations had to be recovered.
   */
  async repair(): Promise<number> {
    const { update, lastGlobalSeq } = await this.#store.operationsSince(
      this.docId,
      this.#lastGlobalSeq,
    );
    this.#lastGlobalSeq = Math.max(this.#lastGlobalSeq, lastGlobalSeq);
    if (countOps(update) === 0) return 0;

    // Most of what comes back is this room's own work, which it already has. Only the
    // operations that actually change something were missed, and counting those is what
    // makes the metric mean "the bus dropped this many" rather than "the log is busy".
    const before = this.doc.versionVector();
    const deletedBefore = this.doc.deletedCount;
    this.applyRemote(update, lastGlobalSeq);

    const recovered =
      this.doc.updateSince(before).inserts.length + (this.doc.deletedCount - deletedBefore);
    this.#repairs += recovered;
    return recovered;
  }

  /**
   * Frees tombstones every replica is known to have deleted.
   *
   * The frontier is computed from the shared replica table, so every instance works from
   * the same numbers — they simply sweep at different moments, which is what
   * `#rebuildUncollected` exists to absorb.
   */
  collect(frontier: VersionVector): number {
    this.doc.noteFrontier(frontier);
    if (this.#collectionDisabled) return 0;

    const freed = this.doc.collect(frontier);
    this.#collectedElements += freed.elements;
    return freed.elements;
  }

  /** Elements this room has freed. */
  get collectedElements(): number {
    return this.#collectedElements;
  }

  /**
   * Reloads the replica from storage and stops collecting this document.
   *
   * Expensive and rare. It happens only when this instance collected a character that a
   * sibling had not, and the sibling logged an operation depending on it; the log still
   * holds everything, so a fresh load can place it. Collection stays off afterwards
   * because sweeping again would walk straight back into the same rebuild.
   */
  async #rebuildUncollected(): Promise<void> {
    this.#collectionDisabled = true;
    const loaded = await this.#store.load(this.docId, this.#replicaId);
    this.doc = loaded.doc;
    this.#lastGlobalSeq = Math.max(this.#lastGlobalSeq, loaded.lastGlobalSeq);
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
