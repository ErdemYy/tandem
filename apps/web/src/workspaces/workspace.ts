import {
  FileTreeReference,
  SequenceDoc,
  type FileSummary as CrdtFileSummary,
  type FileTreeOp,
  type Patch,
  type Update,
  type VersionVector,
} from '@tandem/crdt';
import type { AwarenessStateV2, FileTreeState, Role } from '@tandem/protocol';

import {
  DocumentPersistence,
  workspaceFileKey,
  workspaceTreeKey,
  type SnapshotStore,
} from '../offline/store.js';
import {
  WorkspaceClient,
  type ConnectionStatus,
  type SocketLike,
  type TimerHandle,
  type WorkspaceClientOptions,
} from './client.js';

/**
 * Client-side state for one workspace (ADR-0015, ADR-0017).
 *
 * Owns the file-tree CRDT, the per-file `SequenceDoc`s the tab has open, and the
 * peers currently attached. Wraps a `WorkspaceClient` and glues its callbacks to
 * state mutations — the editor deals with this class, not with the wire.
 *
 * Persistence is optional. When a `SnapshotStore` is passed, each opened file
 * gets its own debounced `DocumentPersistence`; the tree gets one too. Losing
 * the store degrades the app to "offline edits are gone if you close the tab",
 * which is worse than working but far better than a page that will not load.
 */

export interface WorkspaceEvents {
  readonly onStatus?: (status: ConnectionStatus) => void;
  readonly onRole?: (role: Role) => void;
  readonly onError?: (code: string, message: string) => void;
  readonly onStale?: () => void;
  readonly onTreeChange?: () => void;
  /**
   * Called after the doc for `fileId` changed.
   *
   * `patches` is empty when the change is a whole-file replacement (snapshot
   * arrived, either on join or on `openFile`). The editor treats that as a
   * reset, not a diff.
   */
  readonly onFileChange?: (fileId: string, patches: readonly Patch[]) => void;
  readonly onPeersChange?: (peers: ReadonlyMap<string, AwarenessStateV2>) => void;
  readonly onPending?: (count: number) => void;
}

export interface WorkspaceOptions extends WorkspaceEvents {
  readonly url: string;
  readonly workspaceId: string;
  readonly clientId: string;
  readonly getTicket: () => Promise<string>;
  readonly persistence?: SnapshotStore;
  /** Injected in tests. Defaults to a real WebSocket. */
  readonly openSocket?: (url: string) => SocketLike;
  readonly setTimer?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly setInterval?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearInterval?: (handle: TimerHandle) => void;
  readonly pingIntervalMs?: number;
  readonly deadAfterMs?: number;
  /**
   * Debounce for per-file/per-tree persistence writes. Defaults to the
   * persistence class's own default (100 ms). Set to 0 in tests to make a
   * `schedule` write straight through.
   */
  readonly persistenceDebounceMs?: number;
}

/**
 * Rebuild a `FileTreeReference` from the flat state the server hands back on
 * `workspace.sync`.
 *
 * The tree may already hold records restored from IndexedDB (Tur 5b). For those,
 * a bare `file.create` is idempotent and does not update the registers —
 * `strictlyGreater` compares stamps, `#integrate` for `file.create` short-circuits
 * on `records.has(id)`. To make sync converge with restored state, we always
 * follow the create with `file.rename` and `file.setLanguage` at the sync's
 * stamps: those are LWW writes on the register, so whoever is stamped later wins
 * whether or not the record already existed. When the tree is empty, the create
 * plants both registers at `(pathLamport, pathClient)` and the follow-ups are
 * either no-ops (same stamp on the path register) or the initial setter for the
 * language register.
 *
 * Tombstoned records are skipped; sync does not carry the delete stamp, and a
 * real `file.delete` op arrives on the wire soon after.
 */
function seedTree(tree: FileTreeReference, state: FileTreeState): void {
  const ops: FileTreeOp[] = [];
  for (const record of state) {
    if (record.deleted) continue;
    ops.push({
      t: 'file.create',
      id: record.id,
      path: record.path,
      language: record.language,
      lamport: record.pathLamport,
      client: record.pathClient,
    });
    ops.push({
      t: 'file.rename',
      id: record.id,
      path: record.path,
      lamport: record.pathLamport,
      client: record.pathClient,
    });
    ops.push({
      t: 'file.setLanguage',
      id: record.id,
      language: record.language,
      lamport: record.languageLamport,
      client: record.languageClient,
    });
  }
  tree.applyAll(ops);
}

export class Workspace {
  readonly workspaceId: string;
  readonly clientId: string;
  readonly tree: FileTreeReference;
  readonly #client: WorkspaceClient;
  readonly #options: WorkspaceOptions;
  readonly #docs = new Map<string, SequenceDoc>();
  readonly #peers = new Map<string, AwarenessStateV2>();
  readonly #openFileIds = new Set<string>();
  readonly #filePersistence = new Map<string, DocumentPersistence>();
  #treePersistence: DocumentPersistence | null = null;
  #role: Role | null = null;
  #status: ConnectionStatus = 'offline';
  #closed = false;

  constructor(options: WorkspaceOptions) {
    this.#options = options;
    this.workspaceId = options.workspaceId;
    this.clientId = options.clientId;
    this.tree = new FileTreeReference(this.clientId);

    const store = options.persistence;
    if (store !== undefined) {
      this.#treePersistence = new DocumentPersistence({
        store,
        key: workspaceTreeKey(this.workspaceId, this.clientId),
        // The tree is small; JSON is compact enough to bypass the binary codec
        // that files use.
        encode: () => this.#encodeTreeState(),
        ...this.#persistenceTiming(),
      });
    }

    const clientOptions: WorkspaceClientOptions = {
      url: options.url,
      workspaceId: options.workspaceId,
      clientId: options.clientId,
      getTicket: options.getTicket,
      openFileIds: () => [...this.#openFileIds],
      getVersionVector: () => this.#aggregateVersionVector(),
      onSync: (message) => {
        this.#role = message.role;
        seedTree(this.tree, message.tree);
        this.#peers.clear();
        for (const [id, state] of Object.entries(message.peers)) this.#peers.set(id, state);
        options.onRole?.(message.role);
        options.onTreeChange?.();
        options.onPeersChange?.(this.#peers);
        this.#scheduleTreePersist();
      },
      onFileSnapshot: (fileId, bytes) => {
        // Decoded with THIS replica's id, so any op this client makes from now
        // on carries `clientId` in `client` and gets its own gapless seq.
        const nextDoc = SequenceDoc.decodeState(bytes, this.clientId);

        // Offline write reconciliation (Tur 5c).
        //
        // The previous behaviour replaced the doc outright, which quietly
        // dropped anything typed while the socket was down — the local ops
        // lived in `existing` and nowhere else. The fix: extract those ops
        // as an Update over the server's version vector and integrate them
        // into the fresh server doc. The CRDT already guarantees idempotent
        // integration, so ops the server happens to know about anyway simply
        // no-op through `applyUpdate`.
        //
        // The reconciled ops also have to reach the server, because it never
        // saw them (they were made offline). We re-send the exact same Update
        // through the client, which the server will integrate the same way.
        const existing = this.#docs.get(fileId);
        let reconciled: Update | null = null;
        if (existing !== undefined) {
          const raw = existing.updateSince(nextDoc.versionVector());
          // `updateSince` inserts are already filtered by the server's version
          // vector, but deletes are the doc's full set (deletes do not advance
          // the vv). To avoid replaying delete history the server already has,
          // narrow the outgoing deletes to just this client's ranges — deletes
          // from other peers arrived here by broadcast, so the server already
          // integrated them or is expecting the peer's own reconciliation.
          // See ADR-0018 follow-up 1.
          const localOnly: Update = {
            inserts: raw.inserts,
            deletes: raw.deletes.filter((range) => range.client === this.clientId),
          };
          if (localOnly.inserts.length > 0 || localOnly.deletes.length > 0) {
            try {
              nextDoc.applyUpdate(localOnly);
              reconciled = localOnly;
            } catch {
              // The only way this throws in practice is a
              // `CollectedOriginError` — an offline op whose origin has
              // already been collected on the server. That is a lost edit
              // regardless of what we do; drop it here and keep the reader
              // moving with server truth rather than crashing the tab.
            }
          }
        }

        this.#docs.set(fileId, nextDoc);
        options.onFileChange?.(fileId, []);
        this.#scheduleFilePersist(fileId);

        // Push reconciled ops back to the server so their state converges too.
        // Sent AFTER the doc swap so the ack accounting in the client counts
        // against a doc we still have.
        if (reconciled !== null) {
          this.#client.sendFileUpdate(fileId, reconciled);
        }
      },
      onFileUpdate: (fileId, _from, update) => {
        const doc = this.#docs.get(fileId);
        // A stray update for a file we do not have open is silently dropped:
        // it just means the server broadcast reached us before we asked to
        // open the file, and the next `file.open` snapshot will include it.
        if (doc === undefined) return;
        const patches = doc.applyUpdate(update);
        options.onFileChange?.(fileId, patches);
        this.#scheduleFilePersist(fileId);
      },
      onTreeUpdate: (_from, ops) => {
        this.tree.applyAll(ops);
        options.onTreeChange?.();
        this.#scheduleTreePersist();
      },
      onPeerAwareness: (from, state) => {
        this.#peers.set(from, state);
        options.onPeersChange?.(this.#peers);
      },
      onPeerGone: (from) => {
        if (this.#peers.delete(from)) options.onPeersChange?.(this.#peers);
      },
      onStatus: (status) => {
        this.#status = status;
        options.onStatus?.(status);
      },
      ...(options.onPending === undefined ? {} : { onPending: options.onPending }),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
      ...(options.onStale === undefined ? {} : { onStale: options.onStale }),
      ...(options.openSocket === undefined ? {} : { openSocket: options.openSocket }),
      ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
      ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
      ...(options.setInterval === undefined ? {} : { setInterval: options.setInterval }),
      ...(options.clearInterval === undefined ? {} : { clearInterval: options.clearInterval }),
      ...(options.pingIntervalMs === undefined ? {} : { pingIntervalMs: options.pingIntervalMs }),
      ...(options.deadAfterMs === undefined ? {} : { deadAfterMs: options.deadAfterMs }),
    };
    this.#client = new WorkspaceClient(clientOptions);
  }

  connect(): void {
    this.#client.connect();
  }

  /**
   * Hydrate from IndexedDB before the socket goes up.
   *
   * The tree is fully idempotent — every register carries `(lamport, client)`, so
   * whatever the server later sends in `workspace.sync` converges with the local
   * copy under LWW. The file docs get their local state back so a quick refresh
   * shows the same text the tab had on unload, rather than a blank pane while the
   * `file.snapshot` round-trip completes.
   *
   * Offline writes are safe: when a `file.snapshot` arrives, the local doc's ops
   * that the server does not know about are extracted via `updateSince` and
   * merged into the fresh server doc, then re-sent on the wire (see Tur 5c in
   * `onFileSnapshot`). So a keystroke made while the socket was down survives
   * both the restore and the eventual snapshot reply.
   *
   * Only files that were already added to the open set (via `openFile`, typically
   * from the URL) get hydrated. A file the tab has not asked to open has no
   * corresponding editor mount and no reason to load its bytes just yet.
   */
  async restore(): Promise<void> {
    if (this.#closed) return;
    const store = this.#options.persistence;
    if (store === undefined) return;
    await this.#restoreTree(store);
    await this.#restoreOpenFiles(store);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#client.close();
    // Best-effort flush before dropping every persistence handle.
    const flushes: Promise<unknown>[] = [];
    if (this.#treePersistence !== null) flushes.push(this.#treePersistence.flush());
    for (const persistence of this.#filePersistence.values()) flushes.push(persistence.flush());
    await Promise.allSettled(flushes);
    if (this.#treePersistence !== null) this.#treePersistence.dispose();
    this.#treePersistence = null;
    for (const persistence of this.#filePersistence.values()) persistence.dispose();
    this.#filePersistence.clear();
  }

  // -------------------------------------------------------------- queries

  get status(): ConnectionStatus {
    return this.#status;
  }

  get role(): Role | null {
    return this.#role;
  }

  get unacknowledged(): number {
    return this.#client.unacknowledged;
  }

  peers(): ReadonlyMap<string, AwarenessStateV2> {
    return this.#peers;
  }

  files(): CrdtFileSummary[] {
    return this.tree.list();
  }

  docFor(fileId: string): SequenceDoc | null {
    return this.#docs.get(fileId) ?? null;
  }

  isOpen(fileId: string): boolean {
    return this.#openFileIds.has(fileId);
  }

  // -------------------------------------------------------------- lifecycle

  /**
   * Opens a file. The socket asks the server for its snapshot; the doc lands
   * later via `onFileChange` with an empty patch list (a reset).
   */
  openFile(fileId: string): void {
    this.#openFileIds.add(fileId);
    this.#client.openFile(fileId);
  }

  /**
   * Closes a file. Local doc is dropped so the next `openFile` starts from a
   * fresh snapshot — a client that kept the doc across close/open would drift
   * from the server's copy of the same file after long absences.
   */
  closeFile(fileId: string): void {
    this.#openFileIds.delete(fileId);
    this.#client.closeFile(fileId);
    this.#docs.delete(fileId);
    const persistence = this.#filePersistence.get(fileId);
    if (persistence !== undefined) {
      void persistence.flush();
      persistence.dispose();
      this.#filePersistence.delete(fileId);
    }
  }

  // -------------------------------------------------------------- content

  /**
   * Forward an already-applied local update over the wire and schedule a
   * persist.
   *
   * The CodeMirror binding does the doc mutation itself (via `applyChangeSet`)
   * and yields the resulting `Update` on `onLocalUpdate` — by the time we hear
   * about it the doc already has the edit, so we only owe the wire and disk.
   * Callers that go through `insert`/`delete` do not use this; it exists for
   * the editor path where the doc side of the loop has already happened.
   */
  sendLocalUpdate(fileId: string, update: Update): void {
    this.#client.sendFileUpdate(fileId, update);
    this.#scheduleFilePersist(fileId);
  }

  /**
   * Inserts `text` at `index` in the given file, sends the update, schedules a
   * persist. `throws` when the file is not open — a caller can check with
   * `docFor` first, but the assumption is the editor has just called this on
   * the file it is showing.
   */
  insert(fileId: string, index: number, text: string): void {
    const doc = this.#requireDoc(fileId);
    const update = doc.insert(index, text);
    this.#client.sendFileUpdate(fileId, update);
    this.#scheduleFilePersist(fileId);
  }

  /**
   * Deletes `[from, to)` from the given file. Same shape as `insert`; empty
   * ranges do nothing on the doc (which returns an empty Update) and are also
   * dropped by the client, so a spurious selection collapse costs nothing.
   */
  delete(fileId: string, from: number, to: number): void {
    const doc = this.#requireDoc(fileId);
    const update = doc.delete(from, to - from);
    this.#client.sendFileUpdate(fileId, update);
    this.#scheduleFilePersist(fileId);
  }

  /**
   * Replace the entire contents of an open file with `text`, as one local edit
   * that is sent over the wire.
   *
   * Used by the Versions panel to restore a single file to how it looked in a
   * saved snapshot. The delete + insert is applied as ordinary local ops, so the
   * CRDT semantics stay identical to a user typing the change — every peer
   * converges through the usual update stream, and the file's history is
   * preserved rather than being replaced by a black box "restore" operation.
   *
   * Throws when the file is not open, because there is nowhere to apply the
   * edit; the caller opens the file first and waits for `onFileChange` with an
   * empty patch list.
   */
  overwriteOpenFile(fileId: string, text: string): void {
    const doc = this.#requireDoc(fileId);
    const length = doc.toString().length;
    const patches: Patch[] = [];
    if (length > 0) {
      const del = doc.delete(0, length);
      this.#client.sendFileUpdate(fileId, del);
      patches.push({ type: 'delete', index: 0, length });
    }
    if (text.length > 0) {
      const ins = doc.insert(0, text);
      this.#client.sendFileUpdate(fileId, ins);
      patches.push({ type: 'insert', index: 0, text });
    }
    // The doc mutated in place, but the bound editor view does not know about
    // it — it only listens for patches through `onFileChange`. Emit the
    // equivalent patch list so the visible text updates in the same tick.
    if (patches.length > 0) this.#options.onFileChange?.(fileId, patches);
    this.#scheduleFilePersist(fileId);
  }

  // -------------------------------------------------------------- tree

  /**
   * Creates a file locally, sends the tree op, and returns the id. The caller
   * generates the id (128 bits from `crypto.randomUUID` in production) —
   * keeping id minting out of the CRDT package is what keeps its runtime
   * dependency list at zero.
   */
  createFile(id: string, path: string, language: string | null = null): void {
    const op = this.tree.createFile(id, path, language);
    this.#client.sendTreeUpdate([op]);
    this.#options.onTreeChange?.();
    this.#scheduleTreePersist();
  }

  renameFile(id: string, path: string): void {
    const op = this.tree.renameFile(id, path);
    if (op === null) return;
    this.#client.sendTreeUpdate([op]);
    this.#options.onTreeChange?.();
    this.#scheduleTreePersist();
  }

  setLanguage(id: string, language: string | null): void {
    const op = this.tree.setLanguage(id, language);
    if (op === null) return;
    this.#client.sendTreeUpdate([op]);
    this.#options.onTreeChange?.();
    this.#scheduleTreePersist();
  }

  deleteFile(id: string): void {
    const op = this.tree.deleteFile(id);
    if (op === null) return;
    this.#client.sendTreeUpdate([op]);
    // A local delete drops any open handle to the file too — the file no
    // longer exists in this workspace's view.
    if (this.#docs.has(id)) this.closeFile(id);
    this.#options.onTreeChange?.();
    this.#scheduleTreePersist();
  }

  // -------------------------------------------------------------- presence

  sendAwareness(state: AwarenessStateV2 | null): void {
    this.#client.sendAwareness(state);
  }

  heartbeat(): void {
    this.#client.heartbeat();
  }

  // -------------------------------------------------------------- internals

  #requireDoc(fileId: string): SequenceDoc {
    const doc = this.#docs.get(fileId);
    if (doc === undefined) throw new Error(`file ${fileId} is not open`);
    return doc;
  }

  #aggregateVersionVector(): VersionVector {
    // Union of per-file VVs, element-wise max. A single clientId writing to
    // several files gets one entry here — the server currently uses this only
    // for progress reporting (v1 shape), so a lossy union is enough. When
    // per-file frontiers arrive (post-Tur 4) this becomes a structured field.
    const vv: Record<string, number> = {};
    for (const doc of this.#docs.values()) {
      const perFile = doc.versionVector();
      for (const [c, s] of Object.entries(perFile)) {
        vv[c] = Math.max(vv[c] ?? 0, s);
      }
    }
    return vv;
  }

  #scheduleFilePersist(fileId: string): void {
    if (this.#closed) return;
    const store = this.#options.persistence;
    if (store === undefined) return;
    let persistence = this.#filePersistence.get(fileId);
    if (persistence === undefined) {
      persistence = new DocumentPersistence({
        store,
        key: workspaceFileKey(this.workspaceId, fileId, this.clientId),
        encode: () => {
          const doc = this.#docs.get(fileId);
          // Empty bytes for a doc that has been dropped between schedule and
          // encode — the debounce may fire a little late.
          return doc === undefined ? new Uint8Array() : doc.encodeState();
        },
        ...this.#persistenceTiming(),
      });
      this.#filePersistence.set(fileId, persistence);
    }
    persistence.schedule();
  }

  #persistenceTiming(): {
    debounceMs?: number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
  } {
    // Persistence debouncing shares the client's timer hooks so tests can
    // drive both from one place. `debounceMs` is left as the persistence
    // class's default (100 ms) unless a test overrides.
    const timing: {
      debounceMs?: number;
      setTimer?: (fn: () => void, ms: number) => unknown;
      clearTimer?: (handle: unknown) => void;
    } = {};
    if (this.#options.setTimer !== undefined) timing.setTimer = this.#options.setTimer;
    if (this.#options.clearTimer !== undefined) timing.clearTimer = this.#options.clearTimer;
    if (this.#options.persistenceDebounceMs !== undefined)
      timing.debounceMs = this.#options.persistenceDebounceMs;
    return timing;
  }

  #scheduleTreePersist(): void {
    if (this.#closed) return;
    this.#treePersistence?.schedule();
  }

  async #restoreTree(store: SnapshotStore): Promise<void> {
    const bytes = await store.load(workspaceTreeKey(this.workspaceId, this.clientId));
    if (bytes === null || bytes.length === 0) return;
    let records: readonly StoredFileRecord[];
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      if (!Array.isArray(parsed)) return;
      records = parsed as readonly StoredFileRecord[];
    } catch {
      // Corrupt IDB row is not fatal — the sync answer replaces it a moment later.
      return;
    }
    const ops: FileTreeOp[] = [];
    for (const record of records) {
      // Order matches `seedTree` on `workspace.sync`: create, then setLanguage if
      // the language register was written after the create, then delete if the
      // record carries a full delete stamp. A saved record with `deleted: true`
      // but no stamp — from an older save format — is skipped rather than left
      // half-tombstoned, and sync will bring the real state a moment later.
      ops.push({
        t: 'file.create',
        id: record.id,
        path: record.path,
        language: record.language,
        lamport: record.pathLamport,
        client: record.pathClient,
      });
      const languageMovedAfterCreate =
        record.languageLamport > record.pathLamport ||
        (record.languageLamport === record.pathLamport &&
          record.languageClient !== record.pathClient);
      if (languageMovedAfterCreate) {
        ops.push({
          t: 'file.setLanguage',
          id: record.id,
          language: record.language,
          lamport: record.languageLamport,
          client: record.languageClient,
        });
      }
      if (record.deleted && record.deletedLamport !== null && record.deletedClient !== null) {
        ops.push({
          t: 'file.delete',
          id: record.id,
          lamport: record.deletedLamport,
          client: record.deletedClient,
        });
      }
    }
    this.tree.applyAll(ops);
    this.#options.onTreeChange?.();
  }

  async #restoreOpenFiles(store: SnapshotStore): Promise<void> {
    // A snapshot restored here shows the reader the same text the tab had on
    // unload, so the first paint is not a spinner. If a `file.snapshot` arrives
    // later, it replaces this doc — see the note on `restore()` for the offline
    // write limitation.
    for (const fileId of this.#openFileIds) {
      const bytes = await store.load(workspaceFileKey(this.workspaceId, fileId, this.clientId));
      if (bytes === null || bytes.length === 0) continue;
      try {
        const doc = SequenceDoc.decodeState(bytes, this.clientId);
        this.#docs.set(fileId, doc);
        // Empty patch list marks this as a whole-doc refresh; the editor treats
        // it as a mount rather than a diff, which is exactly what a restored
        // doc should look like.
        this.#options.onFileChange?.(fileId, []);
      } catch {
        // Corrupt bytes: the snapshot reply overrides them.
      }
    }
  }

  #encodeTreeState(): Uint8Array {
    // JSON of the raw records — small (a few dozen bytes per file), stable
    // shape, restore synthesises the equivalent ops and lets LWW converge with
    // whatever the server later sends. The delete stamp is carried so a
    // tombstoned file replays with the same `(lamport, client)` pair, keeping
    // the tree the CRDT would build after replaying real ops.
    const state = this.tree.raw().map((record) => ({
      id: record.id,
      path: record.path.value,
      language: record.language.value,
      pathLamport: record.path.lamport,
      pathClient: record.path.client,
      languageLamport: record.language.lamport,
      languageClient: record.language.client,
      deleted: record.deleted,
      deletedLamport: record.deletedAt?.lamport ?? null,
      deletedClient: record.deletedAt?.client ?? null,
    }));
    return new TextEncoder().encode(JSON.stringify(state));
  }
}

/**
 * Shape of one row in the persisted tree JSON. Kept internal to the workspace —
 * the restore path is the only reader.
 */
interface StoredFileRecord {
  readonly id: string;
  readonly path: string;
  readonly language: string | null;
  readonly pathLamport: number;
  readonly pathClient: string;
  readonly languageLamport: number;
  readonly languageClient: string;
  readonly deleted: boolean;
  readonly deletedLamport: number | null;
  readonly deletedClient: string | null;
}

/** Local batch of tree ops helper for tests and specialised callers. */
export function applyRemoteTreeOps(workspace: Workspace, ops: readonly FileTreeOp[]): void {
  workspace.tree.applyAll(ops);
}

/** Local batch of file ops helper. */
export function applyRemoteFileUpdate(
  workspace: Workspace,
  fileId: string,
  update: Update,
): readonly Patch[] {
  const doc = workspace.docFor(fileId);
  if (doc === null) return [];
  return doc.applyUpdate(update);
}
