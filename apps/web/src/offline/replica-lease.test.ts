import { describe, expect, it } from 'vitest';

import { acquireReplicaLease, type LockLike } from './replica-lease.js';

/**
 * The lease's job is to say: one tab per user per document gets the persistent
 * identity, everybody else falls back cleanly.
 */

/** An in-memory Storage that supports getItem/setItem — enough for the lease. */
function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

/**
 * A LockManager fake matching the shape our lease code relies on.
 *
 * `ifAvailable` is honoured. The lock is held for as long as the promise the callback
 * returns is unresolved, matching the real API. When the caller's release resolves
 * that promise, we clear the holder inside a `.then` on it — so the fake sees the
 * lock become free without any further microtask fiddling.
 */
function fakeLocks(): LockLike {
  const held = new Set<string>();
  return {
    request: async (name, options, callback) => {
      if (held.has(name)) {
        if (options.ifAvailable === true) {
          await callback(null);
          return;
        }
        // We do not use blocking waits in these tests — the lease code never does.
        throw new Error('fakeLocks: waiting requests are not modelled');
      }
      held.add(name);
      const cbResult = callback({ name });
      // The callback returns a promise while it holds the lock; when it resolves, we
      // free the slot. The `request` promise itself resolves at the same moment,
      // exactly like the real Web Locks API.
      await Promise.resolve(cbResult);
      held.delete(name);
    },
  };
}

describe('acquireReplicaLease', () => {
  it('gives the first tab a persistent id from localStorage and marks it primary', async () => {
    const locks = fakeLocks();
    const local = memoryStorage();
    const session = memoryStorage();
    const lease = await acquireReplicaLease('u1', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: session,
    });

    expect(lease.isPrimary).toBe(true);
    expect(lease.clientId).toMatch(/^[A-Za-z0-9]{10}$/);
    // The id is stored so a later tab for the same user + doc picks it up.
    expect(local.getItem('tandem.replica.persistent.u1.doc-1')).toBe(lease.clientId);
    // And no ephemeral id was written — the primary path does not touch sessionStorage.
    expect(session.getItem('tandem.clientId.doc-1')).toBeNull();
  });

  it('gives a second concurrent tab an ephemeral id from sessionStorage, without corrupting the primary', async () => {
    const locks = fakeLocks();
    const local = memoryStorage();
    const s1 = memoryStorage();
    const s2 = memoryStorage();

    const primary = await acquireReplicaLease('u1', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: s1,
    });
    const shadow = await acquireReplicaLease('u1', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: s2,
    });

    expect(primary.isPrimary).toBe(true);
    expect(shadow.isPrimary).toBe(false);
    expect(primary.clientId).not.toBe(shadow.clientId);
    // The ephemeral tab wrote to its own sessionStorage; the primary's ephemeral slot
    // stayed empty.
    expect(s1.getItem('tandem.clientId.doc-1')).toBeNull();
    expect(s2.getItem('tandem.clientId.doc-1')).toBe(shadow.clientId);
    // The persistent id belongs to the primary and remains stable regardless.
    expect(local.getItem('tandem.replica.persistent.u1.doc-1')).toBe(primary.clientId);
  });

  it("returns the same persistent id to the next tab once the previous primary's lock releases", async () => {
    const locks = fakeLocks();
    const local = memoryStorage();
    const primary = await acquireReplicaLease('u1', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: memoryStorage(),
    });
    expect(primary.isPrimary).toBe(true);
    await primary.release();

    const successor = await acquireReplicaLease('u1', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: memoryStorage(),
    });
    expect(successor.isPrimary).toBe(true);
    // Same id: this is the orphaned-replica recovery path — same IndexedDB record,
    // no VV growth.
    expect(successor.clientId).toBe(primary.clientId);
  });

  it('falls back to an ephemeral id when Web Locks is unavailable', async () => {
    const session = memoryStorage();
    const lease = await acquireReplicaLease('u1', 'doc-1', {
      locks: null,
      localStorage: memoryStorage(),
      sessionStorage: session,
    });
    expect(lease.isPrimary).toBe(false);
    expect(lease.clientId).toMatch(/^[A-Za-z0-9]{10}$/);
    // The ephemeral id is in sessionStorage so a reload keeps it — matching the
    // pre-Web-Locks behaviour exactly.
    expect(session.getItem('tandem.clientId.doc-1')).toBe(lease.clientId);
  });

  it('scopes the persistent id by user, so two users on the same document do not share ids', async () => {
    const locks = fakeLocks();
    const local = memoryStorage();
    const alice = await acquireReplicaLease('alice', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: memoryStorage(),
    });
    await alice.release();
    const bob = await acquireReplicaLease('bob', 'doc-1', {
      locks,
      localStorage: local,
      sessionStorage: memoryStorage(),
    });
    expect(alice.clientId).not.toBe(bob.clientId);
    expect(local.getItem('tandem.replica.persistent.alice.doc-1')).toBe(alice.clientId);
    expect(local.getItem('tandem.replica.persistent.bob.doc-1')).toBe(bob.clientId);
  });

  it('serves an ephemeral id when the lock request throws', async () => {
    const broken: LockLike = {
      request: () => Promise.reject(new Error('lock backend is on fire')),
    };
    const session = memoryStorage();
    const lease = await acquireReplicaLease('u1', 'doc-1', {
      locks: broken,
      localStorage: memoryStorage(),
      sessionStorage: session,
    });
    expect(lease.isPrimary).toBe(false);
    expect(lease.clientId).toBe(session.getItem('tandem.clientId.doc-1'));
  });
});
