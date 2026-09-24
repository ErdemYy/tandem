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
 * The state carries the LWW register keys but not the delete stamp, so a
 * tombstoned file is skipped. If a real `file.delete` arrives later on the wire,
 * `FileTreeReference` integrates it against the record synthesised here — the
 * LWW comparison works on `(lamport, client)` and the delete op has both.
 */
function seedTree(tree: FileTreeReference, state: FileTreeState): void {
  for (const record of state) {
    if (record.deleted) continue;
    tree.apply({
      t: 'file.create',
      id: record.id,
      path: record.path,
      language: record.language,
      lamport: record.pathLamport,
      client: record.pathClient,
    });
    // Language may have been changed after create. Applying with the state's
    // stamps is idempotent — if a real op arrives out of order it either wins
    // via LWW or is refused by the same rule.
    const languageMovedAfterCreate =
      record.languageLamport > record.pathLamport ||
      (record.languageLamport === record.pathLamport &&
        record.languageClient !== record.pathClient);
    if (languageMovedAfterCreate) {
      tree.apply({
        t: 'file.setLanguage',
        id: record.id,
        language: record.language,
        lamport: record.languageLamport,
        client: record.languageClient,
      });
    }
  }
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
        const doc = SequenceDoc.decodeState(bytes, this.clientId);
        this.#docs.set(fileId, doc);
        options.onFileChange?.(fileId, []);
        this.#scheduleFilePersist(fileId);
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

  #encodeTreeState(): Uint8Array {
    // JSON of the raw records — small (a few dozen bytes per file), stable
    // shape, restore is trivial (`FileTreeReference.applyAll` after synthesising
    // ops the same way `seedTree` does on `workspace.sync`). Restore on load is
    // the caller's job; this class only saves.
    const state = this.tree.raw().map((record) => ({
      id: record.id,
      path: record.path.value,
      language: record.language.value,
      pathLamport: record.path.lamport,
      pathClient: record.path.client,
      languageLamport: record.language.lamport,
      languageClient: record.language.client,
      deleted: record.deleted,
    }));
    return new TextEncoder().encode(JSON.stringify(state));
  }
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
