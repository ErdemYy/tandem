import {
  CollectedOriginError,
  FileTreeReference,
  type SequenceDoc,
  type Update,
} from '@tandem/crdt';
import type { AwarenessStateV2, FileSummary, FileTreeOp, FileTreeState } from '@tandem/protocol';

import { ackLatencySeconds, applyUpdateSeconds } from '../metrics/registry.js';
import { nullWorkspaceBus, type WorkspaceBroadcast, type WorkspaceBus } from './bus.js';
import type { WorkspaceFileStore } from './file-store.js';
import type { WorkspaceRepository } from './repository.js';

/**
 * One workspace held in memory: the file-tree CRDT, the per-file replicas and the
 * peers currently attached.
 *
 * The design is `DocRoom` scaled to N files. What was one document is now a
 * workspace, and every content op carries a `fileId`; the file tree itself is a
 * shared CRDT (ADR-0016). Members do not have to open every file — they open the
 * ones they are editing, and content broadcasts only fan out to those. Tree ops
 * fan out to the whole workspace: the explorer is shared state, so a rename on
 * instance A must reach the sidebar of somebody on instance B.
 *
 * The write path per file mirrors ADR-0005: integrate into memory, batch, write in
 * one transaction using the per-file `op_counter`, then acknowledge and broadcast.
 * Tree ops take the same shape but on `workspaces.tree_counter` — that transaction
 * lives in `WorkspaceRepository.applyTreeOps`.
 */

/**
 * A member's view from the room's side. Kept minimal so tests can stand one up
 * without a socket. Callbacks are all fire-and-forget: the room never awaits a
 * peer's `send*` and never treats a slow peer as a failed one.
 */
export interface WorkspaceRoomMember {
  readonly clientId: string;
  /** A content update for a file this member has open. */
  readonly sendFileUpdate: (fileId: string, from: string, update: Update) => void;
  /** A batch of tree ops. Fans out to everyone in the workspace. */
  readonly sendTreeUpdate: (from: string, ops: readonly FileTreeOp[]) => void;
  /** The base state for a file this member has just opened. Binary; the codec base64s. */
  readonly sendFileSnapshot: (fileId: string, snapshot: Uint8Array) => void;
  /** Confirms a content batch has committed for this file. */
  readonly sendFileAck: (fileId: string, mid: number) => void;
  /** Confirms a tree batch has committed. */
  readonly sendTreeAck: (mid: number) => void;
  /** Somebody's cursor moved (or landed on a different file). */
  readonly sendAwareness: (from: string, state: AwarenessStateV2) => void;
  /** Somebody's presence went. Peer disconnected, or cleared their cursor. */
  readonly sendAwarenessGone: (from: string) => void;
  /** The server failed to persist this member's edits and cannot keep the promise. */
  readonly fail: (message: string) => void;
}

export interface WorkspaceRoomDeps {
  readonly repository: WorkspaceRepository;
  readonly store: WorkspaceFileStore;
}

export interface WorkspaceRoomOptions {
  readonly instanceId?: string;
  readonly bus?: WorkspaceBus;
  /** How long to accumulate content ops per file before writing them. */
  readonly flushMs?: number;
  /** Write immediately once this many content ops are waiting on a file. */
  readonly flushOps?: number;
  /** Write a compaction snapshot after this many content ops on a file. */
  readonly snapshotEvery?: number;
  /** How long a presence entry survives without a heartbeat. */
  readonly presenceTtlMs?: number;
}

interface BatchEntry {
  readonly origin: WorkspaceRoomMember;
  readonly update: Update;
}

interface Waiter {
  readonly member: WorkspaceRoomMember;
  readonly mid: number;
  readonly receivedAt: number;
}

interface Presence {
  readonly state: AwarenessStateV2;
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

function mergeExcept(entries: readonly BatchEntry[], exclude: WorkspaceRoomMember): Update {
  const inserts = [];
  const deletes = [];
  for (const entry of entries) {
    if (entry.origin === exclude) continue;
    inserts.push(...entry.update.inserts);
    deletes.push(...entry.update.deletes);
  }
  return { inserts, deletes };
}

/**
 * One file loaded into a room: its replica, its cursors and its write batching.
 *
 * A workspace can have thousands of these; each one is only allocated when at least
 * one member has the file open. Nothing else in the workspace has to load, and a
 * quiet file drops from memory when everyone closes it — see `#closeFileIfIdle`.
 */
interface FileSlot {
  readonly fileId: string;
  doc: SequenceDoc;
  lastOpCounter: number;
  lastSnapshotSeq: number;
  batch: BatchEntry[];
  waiters: Waiter[];
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** Chains flushes so two writers on the same file never interleave counter bumps. */
  flushing: Promise<void>;
}

export class WorkspaceRoom {
  readonly workspaceId: string;

  readonly #replicaId: string;
  readonly #deps: WorkspaceRoomDeps;
  readonly #options: Required<WorkspaceRoomOptions>;
  readonly #bus: WorkspaceBus;

  readonly #tree: FileTreeReference;
  /** Highest tree op counter this room has seen from the log or its own writes. */
  #lastTreeCounter: number;

  readonly #files = new Map<string, FileSlot>();
  /** Who has each file open. A file is loaded iff its id is a key here. */
  readonly #openBy = new Map<string, Set<WorkspaceRoomMember>>();
  readonly #members = new Set<WorkspaceRoomMember>();
  readonly #presence = new Map<string, Presence>();

  #lastActivity = Date.now();

  private constructor(
    workspaceId: string,
    replicaId: string,
    tree: FileTreeReference,
    lastTreeCounter: number,
    deps: WorkspaceRoomDeps,
    options: WorkspaceRoomOptions,
  ) {
    this.workspaceId = workspaceId;
    this.#replicaId = replicaId;
    this.#tree = tree;
    this.#lastTreeCounter = lastTreeCounter;
    this.#deps = deps;
    this.#options = { ...DEFAULTS, bus: options.bus ?? nullWorkspaceBus(), ...options };
    this.#bus = this.#options.bus;
  }

  /** Rebuilds the workspace from the tree op log. Files are loaded lazily on open. */
  static async load(
    workspaceId: string,
    replicaId: string,
    deps: WorkspaceRoomDeps,
    options: WorkspaceRoomOptions = {},
  ): Promise<WorkspaceRoom> {
    const stored = await deps.repository.readTreeOpsSince(workspaceId, 0);
    const tree = new FileTreeReference(replicaId);
    if (stored.length > 0) {
      tree.applyAll(stored.map((s) => s.payload));
    }
    const lastTreeCounter = stored[stored.length - 1]?.opCounter ?? 0;
    return new WorkspaceRoom(workspaceId, replicaId, tree, lastTreeCounter, deps, options);
  }

  // -------------------------------------------------------------- queries

  get memberCount(): number {
    return this.#members.size;
  }

  get lastActivity(): number {
    return this.#lastActivity;
  }

  get lastTreeCounter(): number {
    return this.#lastTreeCounter;
  }

  get openFileCount(): number {
    return this.#files.size;
  }

  get presenceCount(): number {
    return this.#presence.size;
  }

  /**
   * The live `SequenceDoc` for a loaded file, or `null` if nothing in the room
   * has opened it yet.
   *
   * Read-only: the doc is what the room writes ops into, so a caller who wants
   * text or a version vector should read those out without mutating it. Used by
   * `buildApp.currentFiles` to take a workspace-version snapshot from the room
   * when possible, and by anti-entropy tooling for the same reason.
   */
  docFor(fileId: string): SequenceDoc | null {
    return this.#files.get(fileId)?.doc ?? null;
  }

  /**
   * Iterator over every loaded doc in this room. Only used by the gateway's sweep
   * tick to collect gauges that need per-doc counts; mutation through the yielded
   * reference is up to the caller to avoid.
   */
  *loadedDocs(): IterableIterator<SequenceDoc> {
    for (const slot of this.#files.values()) yield slot.doc;
  }

  /**
   * The workspace snapshot the client asks for at join time.
   *
   * Includes every file the workspace has (tombstones filtered), the flat tree
   * state for seeding the client's own `FileTreeReference`, and the peers already
   * here. Loading a file's *content* is deferred to `openFile`.
   */
  syncSnapshot(): {
    files: FileSummary[];
    tree: FileTreeState;
    peers: Record<string, AwarenessStateV2>;
  } {
    const files: FileSummary[] = [];
    for (const summary of this.#tree.list()) {
      const slot = this.#files.get(summary.id);
      files.push({
        id: summary.id,
        path: summary.path,
        language: summary.language,
        // `lastSeq` is what the client compares its own catch-up to. The in-memory
        // counter is the truth while the room is up; a not-yet-loaded file
        // contributes 0, which is fine — the client requests a snapshot on open.
        lastSeq: slot?.lastOpCounter ?? 0,
      });
    }

    const tree: FileTreeState = this.#tree.raw().map((record) => ({
      id: record.id,
      path: record.path.value,
      language: record.language.value,
      pathLamport: record.path.lamport,
      pathClient: record.path.client,
      languageLamport: record.language.lamport,
      languageClient: record.language.client,
      deleted: record.deleted,
    }));

    const peers: Record<string, AwarenessStateV2> = {};
    for (const [clientId, entry] of this.#presence) peers[clientId] = entry.state;
    return { files, tree, peers };
  }

  // -------------------------------------------------------------- membership

  join(member: WorkspaceRoomMember): void {
    this.#members.add(member);
    this.#lastActivity = Date.now();
  }

  leave(member: WorkspaceRoomMember): void {
    this.#members.delete(member);
    this.#lastActivity = Date.now();

    // Drop this member from every file they had open. A file with no remaining
    // openers keeps its content loaded (unlike the room-level idle sweep in the
    // docs code) because opening one is cheap and re-loading it would be wasted
    // on the common "reconnect within seconds" case. A workspace-level sweeper
    // in the gateway will evict them later.
    for (const [fileId, openers] of this.#openBy) {
      if (openers.delete(member) && openers.size === 0) {
        // No opener left — nothing to flush on close either, since `submitFileUpdate`
        // already drove writes as ops arrived.
        void this.#flushFile(fileId);
      }
    }

    if (this.#presence.delete(member.clientId)) {
      this.#fanoutAwarenessGone(member.clientId, member);
      void this.#bus.publish(this.workspaceId, {
        kind: 'presence',
        instanceId: this.#options.instanceId,
        clientId: member.clientId,
        state: null,
      });
    }

    for (const slot of this.#files.values()) {
      slot.waiters = slot.waiters.filter((waiter) => waiter.member !== member);
    }
  }

  // -------------------------------------------------------------- file open/close

  /**
   * Loads a file into the room (if it is not already) and marks this member as an
   * opener. Returns the current binary snapshot for the client to seed on.
   *
   * Rejects when the tree has no record of the file, or has it as a tombstone.
   * The room's authority on "does this file exist" is the tree CRDT — the store
   * would happily return a fresh replica for any fileId; that is not the right
   * answer for a file that was deleted.
   */
  async openFile(member: WorkspaceRoomMember, fileId: string): Promise<Uint8Array> {
    const record = this.#tree.get(fileId);
    if (record === null || record.deleted) {
      throw new WorkspaceRoomError('file_not_found', fileId);
    }

    const slot = await this.#loadFile(fileId);
    let openers = this.#openBy.get(fileId);
    if (openers === undefined) {
      openers = new Set();
      this.#openBy.set(fileId, openers);
    }
    openers.add(member);
    this.#lastActivity = Date.now();
    return slot.doc.encodeState();
  }

  /** Drops this member from a file's opener set. The file stays loaded. */
  closeFile(member: WorkspaceRoomMember, fileId: string): void {
    const openers = this.#openBy.get(fileId);
    if (openers === undefined) return;
    openers.delete(member);
    this.#lastActivity = Date.now();
  }

  /**
   * True iff this room has the file in memory. Test-only surface — production
   * code should not care whether a file happens to be loaded.
   */
  hasFileLoaded(fileId: string): boolean {
    return this.#files.has(fileId);
  }

  // -------------------------------------------------------------- content ops

  /**
   * Integrates a content update on one file and queues it for the next write.
   *
   * Same rule as `DocRoom.submit`: what enters the batch is the *effect* on the
   * server's replica, not the bytes the client sent. A causally blocked op has
   * not taken effect and must not become durable, or a replay would hand it back
   * and it would block again.
   */
  async submitFileUpdate(
    member: WorkspaceRoomMember,
    fileId: string,
    update: Update,
    mid: number,
  ): Promise<void> {
    const slot = this.#files.get(fileId);
    if (slot === undefined) {
      // A member sending a `file.update` for a file they never opened. The
      // gateway is expected to catch this earlier; refusing here keeps the
      // room honest as a unit.
      throw new WorkspaceRoomError('file_not_found', fileId);
    }
    const receivedAt = Date.now();

    const before = slot.doc.versionVector();
    const deletedBefore = slot.doc.deletedCount;

    const stopApply = applyUpdateSeconds.startTimer();
    try {
      slot.doc.applyUpdate(update);
    } catch (error) {
      if (error instanceof CollectedOriginError) {
        throw new WorkspaceRoomError('stale_replica', fileId);
      }
      throw error;
    } finally {
      stopApply();
    }
    this.#lastActivity = receivedAt;

    const inserts = slot.doc.updateSince(before).inserts;
    const deletesLanded = slot.doc.deletedCount > deletedBefore;
    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };

    if (inserts.length > 0 || deletesLanded) {
      slot.batch.push({ origin: member, update: effective });
    }
    slot.waiters.push({ member, mid, receivedAt });

    if (unflushedOps(slot) >= this.#options.flushOps) {
      await this.#flushFile(fileId);
    } else {
      this.#scheduleFlush(fileId);
    }
  }

  // -------------------------------------------------------------- tree ops

  /**
   * Persists a batch of file-tree ops and integrates them into the in-memory tree.
   *
   * Tree ops are not batched the way content ops are. A workspace's tree changes
   * a few times a minute at most (rename, create, delete) rather than once a
   * keystroke, and the repository already batches whatever the caller hands it
   * inside one transaction with a single counter-bump. Doing an extra layer of
   * batching here would only add latency to a rename that has nothing to wait for.
   */
  async submitTreeOps(
    member: WorkspaceRoomMember,
    ops: readonly FileTreeOp[],
    mid: number,
  ): Promise<void> {
    if (ops.length === 0) {
      // Nothing to do, but still ack — the client is waiting on this mid.
      member.sendTreeAck(mid);
      return;
    }
    const receivedAt = Date.now();

    let stored;
    try {
      stored = await this.#deps.repository.applyTreeOps(this.workspaceId, member.clientId, ops);
    } catch (error) {
      member.fail('could not persist tree ops');
      throw error;
    }

    // Integrate into the local tree only after the write commits — same
    // "durable before visible" argument as content ops.
    for (const s of stored) this.#tree.apply(s.payload);
    if (stored.length > 0) {
      this.#lastTreeCounter = Math.max(this.#lastTreeCounter, stored[stored.length - 1]!.opCounter);
    }
    this.#lastActivity = receivedAt;

    member.sendTreeAck(mid);
    for (const peer of this.#members) {
      if (peer === member) continue;
      peer.sendTreeUpdate(member.clientId, ops);
    }

    // Fire-and-forget, same reasoning as the content path: the receiver folds the
    // ops into its file-tree CRDT (commutative) and advances its tree counter with
    // a max, so order does not matter and a dropped publish is repaired on
    // reconnect. Awaiting it would leave this `submitTreeOps` — and the message
    // handler that called it — hung for the length of a Redis outage.
    void this.#bus
      .publish(this.workspaceId, {
        kind: 'tree.ops',
        instanceId: this.#options.instanceId,
        ops,
        lastTreeCounter: this.#lastTreeCounter,
      })
      .catch(() => undefined);
  }

  // -------------------------------------------------------------- presence

  /** Records where a member is (which file, which cursor) and tells everyone else. */
  setPresence(
    member: WorkspaceRoomMember,
    state: AwarenessStateV2 | null,
    now: number = Date.now(),
  ): void {
    this.#recordPresence(member.clientId, state, now);
    if (state === null) {
      this.#fanoutAwarenessGone(member.clientId, member);
    } else {
      this.#fanoutAwareness(member.clientId, state, member);
    }
    void this.#bus.publish(this.workspaceId, {
      kind: 'presence',
      instanceId: this.#options.instanceId,
      clientId: member.clientId,
      state,
    });
  }

  applyRemotePresence(clientId: string, state: AwarenessStateV2 | null): void {
    this.#recordPresence(clientId, state, Date.now());
    if (state === null) this.#fanoutAwarenessGone(clientId);
    else this.#fanoutAwareness(clientId, state);
  }

  presenceFor(
    member: WorkspaceRoomMember,
    now: number = Date.now(),
  ): Record<string, AwarenessStateV2> {
    this.#expirePresence(now);
    const peers: Record<string, AwarenessStateV2> = {};
    for (const [clientId, entry] of this.#presence) {
      if (clientId !== member.clientId) peers[clientId] = entry.state;
    }
    return peers;
  }

  /**
   * Drops expired presence and tells the remaining peers, so a laptop-lid close
   * does not leave a ghost cursor sitting on somebody else's screen forever.
   */
  sweepPresence(now: number = Date.now()): number {
    const removed = this.#collectExpired(now);
    for (const clientId of removed) this.#fanoutAwarenessGone(clientId);
    return removed.length;
  }

  #recordPresence(clientId: string, state: AwarenessStateV2 | null, now: number): void {
    if (state === null) this.#presence.delete(clientId);
    else this.#presence.set(clientId, { state, expiresAt: now + this.#options.presenceTtlMs });
    this.#collectExpired(now);
  }

  #expirePresence(now: number): number {
    return this.#collectExpired(now).length;
  }

  #collectExpired(now: number): string[] {
    const removed: string[] = [];
    for (const [clientId, entry] of this.#presence) {
      if (entry.expiresAt <= now) {
        this.#presence.delete(clientId);
        removed.push(clientId);
      }
    }
    return removed;
  }

  #fanoutAwareness(clientId: string, state: AwarenessStateV2, except?: WorkspaceRoomMember): void {
    for (const peer of this.#members) {
      if (peer === except) continue;
      if (peer.clientId === clientId) continue;
      peer.sendAwareness(clientId, state);
    }
  }

  #fanoutAwarenessGone(clientId: string, except?: WorkspaceRoomMember): void {
    for (const peer of this.#members) {
      if (peer === except) continue;
      if (peer.clientId === clientId) continue;
      peer.sendAwarenessGone(clientId);
    }
  }

  // -------------------------------------------------------------- remote replay

  /** Applies a content update that arrived on the bus from another instance. */
  applyRemoteFileOps(fileId: string, update: Update, _lastOpCounter: number): void {
    const slot = this.#files.get(fileId);
    if (slot === undefined) return; // nobody here has it loaded; catch-up on open handles it.
    const before = slot.doc.versionVector();
    const deletedBefore = slot.doc.deletedCount;

    try {
      slot.doc.applyUpdate(update);
    } catch (error) {
      if (error instanceof CollectedOriginError) return; // would rebuild — deferred to 3c-2
      throw error;
    }
    this.#lastActivity = Date.now();

    const inserts = slot.doc.updateSince(before).inserts;
    const deletesLanded = slot.doc.deletedCount > deletedBefore;
    if (inserts.length === 0 && !deletesLanded) return;
    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };

    const openers = this.#openBy.get(fileId);
    if (openers === undefined) return;
    // `from` must be non-empty (protocol schema). Use this instance's own
    // replica id — the update crossed the bus, so "some other server" is the
    // most specific answer we have short of threading the origin clientId
    // through the broadcast, which the single-instance path does not do either.
    for (const member of openers) member.sendFileUpdate(fileId, this.#replicaId, effective);
  }

  /** Applies tree ops that arrived on the bus. */
  applyRemoteTreeOps(ops: readonly FileTreeOp[], lastTreeCounter: number): void {
    for (const op of ops) this.#tree.apply(op);
    this.#lastTreeCounter = Math.max(this.#lastTreeCounter, lastTreeCounter);
    this.#lastActivity = Date.now();
    // Same reasoning as `applyRemoteFileOps`: `from` must be non-empty. The
    // originating clientId isn't threaded through the broadcast; using this
    // instance's replica id keeps the message valid on the wire.
    for (const member of this.#members) member.sendTreeUpdate(this.#replicaId, ops);
  }

  /**
   * Anti-entropy repair (ADR-0007): pulls anything the bus may have dropped.
   *
   * Called by the gateway when the bus reconnects. Postgres is authoritative for
   * both tree ops and file ops, so a room that missed broadcasts can catch up by
   * reading forward from its own cursors. Applied ops fan out to local members
   * exactly like a bus-borne broadcast — clients on this instance see them
   * arrive as ordinary `tree.update`/`file.update` messages. Re-application is
   * idempotent at the CRDT layer, so an op we have already seen is a cheap no-op.
   *
   * Returns the number of ops re-applied, split by kind, for the counter the
   * gateway keeps.
   */
  async repair(): Promise<{ tree: number; file: number }> {
    let treeApplied = 0;
    let fileApplied = 0;

    const treeOps = await this.#deps.repository.readTreeOpsSince(
      this.workspaceId,
      this.#lastTreeCounter,
    );
    if (treeOps.length > 0) {
      const lastCounter = treeOps[treeOps.length - 1]!.opCounter;
      this.applyRemoteTreeOps(
        treeOps.map((op) => op.payload),
        lastCounter,
      );
      treeApplied = treeOps.length;
    }

    for (const slot of this.#files.values()) {
      fileApplied += await this.#catchUpFile(slot);
    }

    return { tree: treeApplied, file: fileApplied };
  }

  /**
   * Pulls every op above this file's cursor out of the log, applies it, and advances
   * the cursor to the top. `operationsSince` returns everything with a counter greater
   * than the cursor in order, so after applying the whole run the cursor is safe to
   * advance — unlike advancing it from a single write, which can skip a concurrent
   * peer's lower-numbered ops. Used by `repair` on bus reconnect and by `#flushFile`
   * when a local write turns out not to be contiguous with what we have applied.
   *
   * Returns the number of ops applied, for the anti-entropy counter.
   */
  async #catchUpFile(slot: FileSlot): Promise<number> {
    const { update, lastOpCounter } = await this.#deps.store.operationsSince(
      slot.fileId,
      slot.lastOpCounter,
    );
    if (update.inserts.length === 0 && update.deletes.length === 0) return 0;
    // `applyRemoteFileOps` handles idempotence via the CRDT and fans out to openers;
    // it leaves `slot.lastOpCounter` alone, so advance it here.
    this.applyRemoteFileOps(slot.fileId, update, lastOpCounter);
    slot.lastOpCounter = Math.max(slot.lastOpCounter, lastOpCounter);
    return update.inserts.length + update.deletes.length;
  }

  /** Dispatch entry for a subscriber inside the gateway. */
  applyBroadcast(message: WorkspaceBroadcast): void {
    if (message.instanceId === this.#options.instanceId) return;
    switch (message.kind) {
      case 'file.ops':
        this.applyRemoteFileOps(message.fileId, message.update, message.lastOpCounter);
        return;
      case 'tree.ops':
        this.applyRemoteTreeOps(message.ops, message.lastTreeCounter);
        return;
      case 'presence':
        this.applyRemotePresence(message.clientId, message.state);
    }
  }

  // -------------------------------------------------------------- flush + snapshot

  /** Flushes every file's pending batch. Called during shutdown. */
  async flushAll(): Promise<void> {
    for (const fileId of this.#files.keys()) {
      await this.#flushFile(fileId).catch(() => undefined);
    }
  }

  /** Writes a snapshot for every loaded file. Called before eviction. */
  async snapshotAll(): Promise<number> {
    let written = 0;
    for (const [fileId, slot] of this.#files) {
      await this.#flushFile(fileId).catch(() => undefined);
      if (slot.lastOpCounter <= slot.lastSnapshotSeq) continue;
      const ok = await this.#deps.store
        .writeSnapshot(this.workspaceId, fileId, slot.doc, slot.lastOpCounter)
        .catch(() => false);
      if (ok) {
        slot.lastSnapshotSeq = slot.lastOpCounter;
        written += 1;
      }
    }
    return written;
  }

  // -------------------------------------------------------------- internals

  async #loadFile(fileId: string): Promise<FileSlot> {
    const existing = this.#files.get(fileId);
    if (existing !== undefined) return existing;

    const loaded = await this.#deps.store.load(fileId, this.#replicaId);
    const lastSnapshotSeq = await this.#deps.store.latestSnapshotSeq(fileId);
    const slot: FileSlot = {
      fileId,
      doc: loaded.doc,
      lastOpCounter: loaded.lastOpCounter,
      lastSnapshotSeq,
      batch: [],
      waiters: [],
      flushTimer: null,
      flushing: Promise.resolve(),
    };
    this.#files.set(fileId, slot);
    return slot;
  }

  #scheduleFlush(fileId: string): void {
    const slot = this.#files.get(fileId);
    if (slot?.flushTimer != null) return;
    if (slot === undefined) return;
    slot.flushTimer = setTimeout(() => {
      slot.flushTimer = null;
      void this.#flushFile(fileId);
    }, this.#options.flushMs);
    slot.flushTimer.unref?.();
  }

  /**
   * Writes one file's batch, then acknowledges and broadcasts.
   *
   * Chained per file so two writes for the same file never interleave their
   * counter bumps. Two writes to *different* files are still parallel — that is
   * the whole point of per-file counters.
   */
  async #flushFile(fileId: string): Promise<void> {
    const slot = this.#files.get(fileId);
    if (slot === undefined) return;

    const run = slot.flushing.then(async () => {
      if (slot.flushTimer !== null) {
        clearTimeout(slot.flushTimer);
        slot.flushTimer = null;
      }
      const entries = slot.batch;
      const waiters = slot.waiters;
      if (entries.length === 0 && waiters.length === 0) return;
      slot.batch = [];
      slot.waiters = [];

      const merged: Update = {
        inserts: entries.flatMap((entry) => entry.update.inserts),
        deletes: entries.flatMap((entry) => entry.update.deletes),
      };

      let lastWritten = slot.lastOpCounter;
      let firstWritten = 0;
      try {
        if (countOps(merged) > 0) {
          const written = await this.#deps.store.persist(this.workspaceId, fileId, merged);
          lastWritten = written.lastOpCounter;
          firstWritten = written.firstOpCounter;
        }
      } catch (error) {
        for (const waiter of waiters) waiter.member.fail('could not persist your changes');
        throw error;
      }

      // Advance the anti-entropy cursor only when this write is contiguous with
      // what we have already applied — its first reserved counter is exactly one
      // past the cursor. A gap means another instance committed the counters in
      // between (its bus broadcast has not reached us, or the bus is down): those
      // ops sit *below* lastWritten, so advancing straight to lastWritten would
      // bury them under the cursor and `operationsSince` — which reads strictly
      // greater than the cursor — would never return them again. That is a
      // permanent divergence (ADR-0020). On a gap we pull the missing ops in
      // contiguously first, which both repairs the doc and leaves the cursor at a
      // value under which everything really has been applied.
      if (firstWritten > 0 && firstWritten === slot.lastOpCounter + 1) {
        slot.lastOpCounter = lastWritten;
      } else if (firstWritten > slot.lastOpCounter + 1) {
        await this.#catchUpFile(slot);
      }

      const ackedAt = Date.now();
      for (const waiter of waiters) {
        // Receive-to-durable-ack latency: the number a client's edit buffer
        // actually waits on. Measured per waiter because batches collapse
        // several receives into one flush.
        ackLatencySeconds.observe((ackedAt - waiter.receivedAt) / 1000);
        waiter.member.sendFileAck(fileId, waiter.mid);
      }

      // Content fanout is scoped to this file's openers. A workspace can hold a
      // hundred files, and someone editing one has no reason to hear about the
      // other 99 — that is what open sets are for.
      const openers = this.#openBy.get(fileId);
      if (openers !== undefined) {
        for (const member of openers) {
          const forMember = mergeExcept(entries, member);
          if (countOps(forMember) > 0) {
            member.sendFileUpdate(fileId, this.#replicaId, forMember);
          }
        }
      }

      // Fanout to the cluster is fire-and-forget, deliberately NOT awaited inside
      // the flush chain. The bus is at-most-once and the receiver ignores the
      // broadcast's lastOpCounter — it merges the ops into its CRDT replica, which
      // is commutative, so publish order does not matter and a lost publish is
      // closed by anti-entropy on reconnect. Awaiting it here was a durability bug:
      // `publisher.publish` hangs while Redis is down (maxRetriesPerRequest: null
      // queues the command), and because the next flush chains on `slot.flushing`,
      // that hang stalled persist-and-ack for every subsequent edit to this file.
      // An outage then left a client's edits stuck "unsaved" even though they were
      // already durable in Postgres. Firing it off the chain keeps the ack path
      // Redis-independent; the queued publishes drain in order when Redis returns.
      if (countOps(merged) > 0) {
        void this.#bus
          .publish(this.workspaceId, {
            kind: 'file.ops',
            instanceId: this.#options.instanceId,
            fileId,
            update: merged,
            lastOpCounter: lastWritten,
          })
          .catch(() => undefined);
      }

      await this.#maybeSnapshotFile(slot, ackedAt);
    });

    slot.flushing = run.catch(() => undefined);
    return run;
  }

  async #maybeSnapshotFile(slot: FileSlot, _now: number): Promise<void> {
    if (slot.lastOpCounter - slot.lastSnapshotSeq < this.#options.snapshotEvery) return;
    const upTo = slot.lastOpCounter;
    const written = await this.#deps.store.writeSnapshot(
      this.workspaceId,
      slot.fileId,
      slot.doc,
      upTo,
    );
    if (written) slot.lastSnapshotSeq = upTo;
  }
}

// -------------------------------------------------------------- errors

/**
 * A room-level failure the gateway maps to a wire error code. Kept as a single
 * class with a code string so the mapping stays in one place — the connection
 * state machine picks the ERROR_CODES value that matches.
 */
export class WorkspaceRoomError extends Error {
  readonly code: 'file_not_found' | 'stale_replica' | 'workspace_not_found';
  readonly fileId?: string;

  constructor(code: WorkspaceRoomError['code'], fileId?: string) {
    super(code);
    this.name = 'WorkspaceRoomError';
    this.code = code;
    if (fileId !== undefined) this.fileId = fileId;
  }
}

function unflushedOps(slot: FileSlot): number {
  return slot.batch.reduce((total, entry) => total + countOps(entry.update), 0);
}
