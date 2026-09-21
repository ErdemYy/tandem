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

export interface PersistenceOptions {
  readonly store: SnapshotStore;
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
 * own write. The debounce is what makes `flush` necessary: a tab that is closing has
 * milliseconds, not the hundred the debounce would otherwise wait.
 */
export class DocumentPersistence {
  readonly #options: Required<Pick<PersistenceOptions, 'debounceMs'>> & PersistenceOptions;
  #timer: unknown = null;
  #writing: Promise<void> = Promise.resolve();
  #disposed = false;
  /** Whether anything has changed since the last write. */
  #dirty = false;

  constructor(options: PersistenceOptions) {
    this.#options = { debounceMs: 100, ...options };
  }

  /** Marks the state as changed. The write happens once edits stop. */
  schedule(): void {
    if (this.#disposed) return;
    this.#dirty = true;
    if (this.#timer !== null) return;
    const setTimer = this.#options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#timer = setTimer(() => {
      this.#timer = null;
      void this.flush();
    }, this.#options.debounceMs);
  }

  /**
   * Writes now, without waiting for the debounce — what a closing tab does.
   *
   * A flush with nothing to write does nothing. The page flushes on every
   * `visibilitychange`, and most of those follow no edit at all.
   */
  async flush(): Promise<void> {
    if (this.#disposed || !this.#dirty) return;
    this.#cancelTimer();
    this.#dirty = false;
    const run = this.#writing.then(async () => {
      await this.#options.store.save(this.#options.key, this.#options.encode());
    });
    // Keep the chain alive after a failure, or every later write inherits the rejection.
    this.#writing = run.catch(() => undefined);
    return run;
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
