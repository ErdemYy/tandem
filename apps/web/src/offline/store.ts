/**
 * Local persistence for a replica's state.
 *
 * What is stored is `encodeState()` — the whole document, including the operations this
 * replica made while offline. That is deliberately the *only* thing stored: the version
 * vector in the handshake already tells the server exactly what it is missing, so a
 * separate queue of unsent messages would be a second mechanism that can disagree with
 * the first. See ADR-0006.
 */

export interface SnapshotStore {
  load: (key: string) => Promise<Uint8Array | null>;
  save: (key: string, bytes: Uint8Array) => Promise<void>;
  remove: (key: string) => Promise<void>;
  close: () => void;
}

const DB_NAME = 'tandem';
const DB_VERSION = 1;
const STORE = 'replicas';

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('IndexedDB request failed'));
    };
  });
}

/**
 * IndexedDB-backed storage.
 *
 * Every operation is allowed to fail: private browsing can refuse storage entirely, and
 * a quota error is a normal thing to hit. Losing local persistence degrades the app to
 * "your offline edits are gone if you close the tab", which is worse than working — but
 * far better than a page that will not load.
 */
export function indexedDbStore(name: string = DB_NAME): SnapshotStore {
  let handle: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => {
    handle ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE);
        }
      };
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error ?? new Error('could not open IndexedDB'));
      };
    });
    return handle;
  };

  const withStore = async <T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await open();
    const transaction = db.transaction(STORE, mode);
    const result = await promisify(run(transaction.objectStore(STORE)));
    return result;
  };

  return {
    load: async (key) => {
      try {
        const stored = await withStore<unknown>('readonly', (store) => store.get(key));
        return stored instanceof Uint8Array ? stored : null;
      } catch {
        return null;
      }
    },
    save: async (key, bytes) => {
      try {
        await withStore('readwrite', (store) => store.put(bytes, key));
      } catch {
        // Quota exceeded, or storage refused. The document is still correct in memory
        // and on the server; only the offline copy is lost.
      }
    },
    remove: async (key) => {
      try {
        await withStore('readwrite', (store) => store.delete(key));
      } catch {
        /* nothing to do about it */
      }
    },
    close: () => {
      void handle?.then((db) => {
        db.close();
      });
      handle = null;
    },
  };
}

/**
 * A store that can be written to during `pagehide`.
 *
 * IndexedDB cannot: its writes are asynchronous, and a page that is unloading takes its
 * pending transactions with it. `localStorage` is synchronous, so the write has either
 * happened or not by the time the call returns. It is only ever used as a last-gasp
 * journal for the handful of keystrokes the debounce has not written yet, which is why
 * holding the state as base64 in a 5 MB store is affordable.
 */
export interface JournalStore {
  read: (key: string) => Uint8Array | null;
  write: (key: string, bytes: Uint8Array) => void;
  clear: (key: string) => void;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * `localStorage`-backed journal.
 *
 * Every call can fail — private browsing refuses storage, and the quota is small enough
 * that a large document will genuinely not fit. A failure costs the last few keystrokes
 * before an abrupt close, which is exactly where this started, so it is not worth
 * taking the page down for.
 */
export function localStorageJournal(prefix = 'tandem.journal.'): JournalStore {
  return {
    read: (key) => {
      try {
        const stored = localStorage.getItem(prefix + key);
        return stored === null ? null : fromBase64(stored);
      } catch {
        return null;
      }
    },
    write: (key, bytes) => {
      try {
        localStorage.setItem(prefix + key, toBase64(bytes));
      } catch {
        /* out of quota, or storage refused */
      }
    },
    clear: (key) => {
      try {
        localStorage.removeItem(prefix + key);
      } catch {
        /* nothing to do about it */
      }
    },
  };
}

export interface PersistenceOptions {
  readonly store: SnapshotStore;
  /** Written synchronously when the page is going away. Optional; see `flushSync`. */
  readonly journal?: JournalStore;
  readonly key: string;
  /** Produces the bytes to store. Called only when a write is actually due. */
  readonly encode: () => Uint8Array;
  /** How long to wait for typing to settle before writing. */
  readonly debounceMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/**
 * Writes the replica's state after edits settle.
 *
 * Debounced because encoding a document is not free and a keystroke does not need its
 * own write. The debounce is what makes the two flush methods necessary: a tab that is
 * closing has milliseconds, not the hundred the debounce would otherwise wait — and, as
 * ADR-0008 records, an unloading page does not get to finish an IndexedDB write at all.
 */
export class DocumentPersistence {
  readonly #options: Required<Pick<PersistenceOptions, 'debounceMs'>> & PersistenceOptions;
  #timer: unknown = null;
  #writing: Promise<void> = Promise.resolve();
  #disposed = false;
  /** Whether anything has changed since the last write. */
  #dirty = false;
  /** Counts changes, so a completed write can tell whether it overtook the journal. */
  #revision = 0;
  /** The revision the journal currently holds, or -1 when it holds nothing. */
  #journalled = -1;

  constructor(options: PersistenceOptions) {
    this.#options = { debounceMs: 100, ...options };
  }

  /** Marks the state as changed. The write happens once edits stop. */
  schedule(): void {
    if (this.#disposed) return;
    this.#dirty = true;
    this.#revision += 1;
    if (this.#timer !== null) return;
    const setTimer = this.#options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#timer = setTimer(() => {
      this.#timer = null;
      void this.flush();
    }, this.#options.debounceMs);
  }

  /**
   * Writes now, without waiting for the debounce.
   *
   * A flush with nothing to write does nothing. The page flushes on every
   * `visibilitychange`, and most of those follow no edit at all.
   */
  async flush(): Promise<void> {
    if (this.#disposed || !this.#dirty) return;
    this.#cancelTimer();
    this.#dirty = false;
    const run = this.#writing.then(async () => {
      // Read at encode time, not at call time: the writes are chained, so by the time
      // this one runs the journal may hold something newer than it is about to store.
      const revision = this.#revision;
      await this.#options.store.save(this.#options.key, this.#options.encode());
      if (revision >= this.#journalled) {
        this.#options.journal?.clear(this.#options.key);
        this.#journalled = -1;
      }
    });
    // Keep the chain alive after a failure, or every later write inherits the rejection.
    this.#writing = run.catch(() => undefined);
    return run;
  }

  /**
   * What a closing tab does.
   *
   * `flush` is not enough on its own, which is the whole reason this exists. It starts
   * an IndexedDB transaction, and a page that is unloading is torn down before that
   * transaction commits — so the edits of the last debounce interval are simply lost.
   * Measured at roughly two keystrokes; see ADR-0008.
   *
   * The journal write is synchronous, so it has either happened or not by the time this
   * returns. The asynchronous write is still started, because it usually does land and
   * it is what clears the journal again.
   */
  flushSync(): void {
    if (this.#disposed || !this.#dirty) return;
    const journal = this.#options.journal;
    if (journal !== undefined) {
      this.#journalled = this.#revision;
      journal.write(this.#options.key, this.#options.encode());
    }
    void this.flush();
  }

  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer();
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    const clear =
      this.#options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    clear(this.#timer);
    this.#timer = null;
  }
}

/** The storage key for one replica of one document. */
export function replicaKey(docId: string, clientId: string): string {
  return `${docId}:${clientId}`;
}

/**
 * Storage key for one replica of one workspace file (ADR-0017).
 *
 * The `ws:` prefix keeps v1 and v2 keys in the same object store without them
 * ever colliding — v1 keys look like `${docId}:${clientId}` and this one nests
 * `${workspaceId}:${fileId}:${clientId}` inside a namespace. Same store, so a
 * private-browsing user does not run into two open handles.
 */
export function workspaceFileKey(workspaceId: string, fileId: string, clientId: string): string {
  return `ws:${workspaceId}:${fileId}:${clientId}`;
}

/**
 * Storage key for the file-tree state of one workspace replica.
 *
 * The tree is small and always fits in one blob, so it is stored under a single
 * key rather than one per record. Same namespace rule as the file key.
 */
export function workspaceTreeKey(workspaceId: string, clientId: string): string {
  return `ws:${workspaceId}:tree:${clientId}`;
}
