/**
 * Which id this tab should use as its CRDT replica identity.
 *
 * ## The problem
 *
 * A browser tab is a full CRDT replica: it has a `clientId`, and that id is what
 * every character it inserts gets stamped with. The previous rule was that each tab
 * generated a fresh id per load and kept it in `sessionStorage` for reloads. That is
 * correct — two tabs with the same id would hand out the same `seq` to different
 * characters, which corrupts the document rather than merely confusing it — but it
 * has two costs:
 *
 *   1. Every tab open widens the document's version vector by one entry. A busy user
 *      accumulates hundreds of replica ids over a month, and every reconnect carries
 *      the whole vector.
 *   2. Every tab's IndexedDB record is its own. If a tab crashes with unsynced offline
 *      work in it, the next tab this user opens does not see that work — it has a
 *      different id, so it looks at a different record.
 *
 * ## The rule
 *
 * There is only one tab that _needs_ to be a distinct replica at a time: the one the
 * user is actively typing in. The others can share the same identity, if we guarantee
 * that at most one of them writes at a time. Web Locks give us exactly that guarantee:
 * an exclusive lock, held by whichever tab was first, released when that tab goes
 * away for any reason — reload, crash, browser exit.
 *
 * So this tab tries to acquire the exclusive lock for `(userId, docId)`. If it wins,
 * it becomes the **primary** and uses a **persistent** id stored in `localStorage`,
 * which every future tab this user opens will inherit. If it loses, it uses the old
 * per-tab **ephemeral** id — the previous behaviour, unchanged. Nothing about the
 * server or the wire format has to know which case we are in.
 *
 * ## Fallback
 *
 * Older Safari, private browsing, an ancient WebView — no Web Locks. The function
 * returns an ephemeral id immediately in that case, matching the previous rule
 * exactly, and no locking happens.
 */

export interface ReplicaLease {
  /** The id to instantiate the `Doc` with. Stable across the lifetime of this lease. */
  readonly clientId: string;
  /** True iff this tab holds the exclusive lock and is using the persistent id. */
  readonly isPrimary: boolean;
  /**
   * Release the lock, if any. Idempotent. Resolves once the underlying lock has been
   * fully returned to the pool — so a caller can immediately try to acquire it again
   * and be sure the previous holder is out of the way.
   */
  release(): Promise<void>;
}

/**
 * A subset of `LockManager` we accept — enough for `navigator.locks` in real browsers
 * and for a controllable fake in tests.
 */
export interface LockLike {
  request(
    name: string,
    options: { mode: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => Promise<void> | void,
  ): Promise<void>;
}

const LOCK_NAME = (userId: string, docId: string): string => `tandem.replica.${userId}.${docId}`;
const PERSISTENT_KEY = (userId: string, docId: string): string =>
  `tandem.replica.persistent.${userId}.${docId}`;
/** Kept as-is so a tab that used to load with the previous rule keeps the same id. */
const EPHEMERAL_KEY = (docId: string): string => `tandem.clientId.${docId}`;

/** A small id generator — same alphabet as `nanoid(10)`. */
function newId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function readOrCreate(storage: Storage | null, key: string, create: () => string): string {
  if (storage === null) return create();
  try {
    const existing = storage.getItem(key);
    if (existing !== null) return existing;
    const created = create();
    storage.setItem(key, created);
    return created;
  } catch {
    // Private browsing can refuse storage entirely. A fresh id is worse than a stable
    // one but is still correct: it is a new replica each time, which the CRDT copes
    // with by design.
    return create();
  }
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export interface LeaseOptions {
  /** Injectable for tests; defaults to `navigator.locks` if available. */
  readonly locks?: LockLike | null;
  /** Injectable for tests; defaults to `localStorage` if available. */
  readonly localStorage?: Storage | null;
  /** Injectable for tests; defaults to `sessionStorage` if available. */
  readonly sessionStorage?: Storage | null;
}

/**
 * Requests the replica identity for `(userId, docId)`. Awaits the lock for at most a
 * single event-loop turn: if the primary is held by another tab, the returned lease is
 * a non-primary one immediately, not after a delay.
 *
 * The lock (when granted) is held for the lifetime of this lease. Calling `release()`
 * — or letting the page go away entirely — frees it, at which point some other tab
 * currently waiting on it can become the new primary the next time it asks.
 */
export async function acquireReplicaLease(
  userId: string,
  docId: string,
  options: LeaseOptions = {},
): Promise<ReplicaLease> {
  const locks =
    options.locks !== undefined
      ? options.locks
      : safe(() =>
          typeof navigator !== 'undefined' && 'locks' in navigator
            ? (navigator.locks as unknown as LockLike)
            : null,
        );
  const localStore =
    options.localStorage !== undefined
      ? options.localStorage
      : safe(() => (typeof localStorage !== 'undefined' ? localStorage : null));
  const sessionStore =
    options.sessionStorage !== undefined
      ? options.sessionStorage
      : safe(() => (typeof sessionStorage !== 'undefined' ? sessionStorage : null));

  const ephemeralLease = (): ReplicaLease => ({
    clientId: readOrCreate(sessionStore, EPHEMERAL_KEY(docId), newId),
    isPrimary: false,
    release: () => Promise.resolve(),
  });

  if (locks === null) return ephemeralLease();

  // Ask for the lock; the callback fires either with a lock (we won) or `null` (it
  // was busy). We resolve `gotPrimary` in the callback, and hold onto the lock by
  // keeping the callback's promise unresolved until `release()` is called. The
  // returned request promise resolves once the lock has actually been freed — we
  // hold on to it so `release()` can await it and give callers a strict "the lock is
  // gone" signal, useful in tests and safe for the React cleanup path (it is `void`ed
  // there).
  let requestPromise: Promise<void> = Promise.resolve();
  let release: () => Promise<void> = () => Promise.resolve();
  const gotPrimary = await new Promise<boolean>((resolveGot) => {
    let resolved = false;
    const resolveOnce = (value: boolean): void => {
      if (resolved) return;
      resolved = true;
      resolveGot(value);
    };
    requestPromise = locks
      .request(LOCK_NAME(userId, docId), { mode: 'exclusive', ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolveOnce(false);
          return Promise.resolve();
        }
        resolveOnce(true);
        return new Promise<void>((resolveHeld) => {
          release = async () => {
            resolveHeld();
            await requestPromise;
          };
        });
      })
      .catch(() => {
        resolveOnce(false);
      });
  });

  if (!gotPrimary) return ephemeralLease();

  const persistentId = readOrCreate(localStore, PERSISTENT_KEY(userId, docId), newId);
  return { clientId: persistentId, isPrimary: true, release };
}
