import { Doc } from '@tandem/crdt';
import { describe, expect, it, vi } from 'vitest';

import { DocumentPersistence, replicaKey, type JournalStore, type SnapshotStore } from './store.js';

/**
 * The persistence scheduler, against an in-memory store.
 *
 * The IndexedDB wrapper itself is a thin adapter exercised by the end-to-end suite in a
 * real browser; what is worth testing here is the part with decisions in it — when a
 * write happens, and what happens when storage refuses.
 */

function memoryStore(): SnapshotStore & { readonly writes: Uint8Array[] } {
  const data = new Map<string, Uint8Array>();
  const writes: Uint8Array[] = [];
  return {
    writes,
    load: (key) => Promise.resolve(data.get(key) ?? null),
    save: (key, bytes) => {
      data.set(key, bytes);
      writes.push(bytes);
      return Promise.resolve();
    },
    remove: (key) => {
      data.delete(key);
      return Promise.resolve();
    },
    close: () => undefined,
  };
}

/** A store that fails every write, the way a full or blocked quota does. */
function refusingStore(): SnapshotStore {
  return {
    load: () => Promise.reject(new Error('storage refused')),
    save: () => Promise.reject(new Error('storage refused')),
    remove: () => Promise.reject(new Error('storage refused')),
    close: () => undefined,
  };
}

/** A synchronous journal that records what it was asked to hold. */
function memoryJournal(): JournalStore & { readonly entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    read: (key) => entries.get(key) ?? null,
    write: (key, bytes) => {
      entries.set(key, bytes);
    },
    clear: (key) => {
      entries.delete(key);
    },
  };
}

interface Harness {
  readonly persistence: DocumentPersistence;
  readonly store: ReturnType<typeof memoryStore>;
  readonly journal: ReturnType<typeof memoryJournal>;
  readonly runTimers: () => void;
  readonly pendingTimers: () => number;
}

function harness(doc: Doc, key = 'doc:alice'): Harness {
  const store = memoryStore();
  const journal = memoryJournal();
  let timers: (() => void)[] = [];

  const persistence = new DocumentPersistence({
    store,
    journal,
    key,
    encode: () => doc.encodeState(),
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {
      timers = [];
    },
  });

  return {
    persistence,
    store,
    journal,
    runTimers: () => {
      const due = timers;
      timers = [];
      for (const fn of due) fn();
    },
    pendingTimers: () => timers.length,
  };
}

describe('DocumentPersistence', () => {
  it('writes the encoded state once edits settle', async () => {
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'hello');

    h.persistence.schedule();
    expect(h.store.writes).toHaveLength(0);

    h.runTimers();
    await h.persistence.flush();

    expect(h.store.writes).toHaveLength(1);
    const stored = await h.store.load('doc:alice');
    expect(stored).not.toBeNull();
    expect(Doc.decodeState(stored!, 'alice').toString()).toBe('hello');
  });

  it('collapses a burst of edits into one write', async () => {
    // A keystroke does not deserve its own write; encoding a document is not free.
    const doc = new Doc('alice');
    const h = harness(doc);

    for (const char of 'typing quickly') {
      doc.insert(doc.length, char);
      h.persistence.schedule();
    }
    expect(h.pendingTimers()).toBe(1);

    h.runTimers();
    await h.persistence.flush();
    expect(h.store.writes).toHaveLength(1);
  });

  it('writes immediately when flushed, without waiting for the debounce', async () => {
    // What a closing tab does: it has milliseconds, not the debounce interval.
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'about to close');

    h.persistence.schedule();
    await h.persistence.flush();

    expect(h.store.writes).toHaveLength(1);
    expect(h.pendingTimers()).toBe(0);
  });

  it('captures edits made since the last write', async () => {
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'first');
    h.persistence.schedule();
    h.runTimers();

    doc.insert(5, ' second');
    h.persistence.schedule();
    await h.persistence.flush();

    const stored = await h.store.load('doc:alice');
    expect(stored).not.toBeNull();
    expect(Doc.decodeState(stored!, 'alice').toString()).toBe('first second');
  });

  it('does nothing when flushed with nothing to write', async () => {
    // The page flushes on every visibilitychange, and most of those follow no edit.
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'written once');
    h.persistence.schedule();
    await h.persistence.flush();

    await h.persistence.flush();
    await h.persistence.flush();

    expect(h.store.writes).toHaveLength(1);
  });

  it('stops writing once disposed', async () => {
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'gone');

    h.persistence.dispose();
    h.persistence.schedule();
    await h.persistence.flush();

    expect(h.store.writes).toHaveLength(0);
    expect(h.pendingTimers()).toBe(0);
  });

  it('survives a store that refuses to write', async () => {
    // Private browsing and quota errors are normal. Losing the offline copy is bad;
    // taking the editor down with it is worse.
    const doc = new Doc('alice');
    doc.insert(0, 'unstorable');
    const persistence = new DocumentPersistence({
      store: refusingStore(),
      key: 'doc:alice',
      encode: () => doc.encodeState(),
    });

    persistence.schedule();
    await expect(persistence.flush()).rejects.toThrow(/storage refused/);

    // …and the next attempt is not poisoned by the previous rejection.
    doc.insert(0, 'more ');
    persistence.schedule();
    await expect(persistence.flush()).rejects.toThrow(/storage refused/);
    expect(doc.toString()).toBe('more unstorable');
  });

  it('encodes lazily, so a write that never happens costs nothing', () => {
    const encode = vi.fn(() => new Uint8Array([1]));
    const persistence = new DocumentPersistence({
      store: memoryStore(),
      key: 'k',
      encode,
      setTimer: () => 1,
    });

    persistence.schedule();
    expect(encode).not.toHaveBeenCalled();
  });
});

describe('replicaKey', () => {
  it('keeps each replica of each document separate', () => {
    // Two tabs are two replicas. Sharing a key would have them overwrite each other's
    // state, and a replica that adopts another's operations breaks its own seq counter.
    expect(replicaKey('doc-1', 'alice')).not.toBe(replicaKey('doc-1', 'bob'));
    expect(replicaKey('doc-1', 'alice')).not.toBe(replicaKey('doc-2', 'alice'));
    expect(replicaKey('doc-1', 'alice')).toBe(replicaKey('doc-1', 'alice'));
  });
});

describe('DocumentPersistence.flushSync', () => {
  it('writes the journal synchronously, before any promise can settle', () => {
    // The point of the whole mechanism: an unloading page never gets a microtask, so a
    // write that is not finished by the time the call returns did not happen.
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'online. ');
    h.persistence.schedule();

    h.persistence.flushSync();

    const journalled = h.journal.entries.get('doc:alice');
    expect(journalled).toBeDefined();
    expect(Doc.decodeState(journalled!, 'alice').toString()).toBe('online. ');
  });

  it('does nothing when there is nothing to write', () => {
    const h = harness(new Doc('alice'));
    h.persistence.flushSync();
    expect(h.journal.entries.size).toBe(0);
  });

  it('clears the journal once the real write has caught up', async () => {
    const doc = new Doc('alice');
    const h = harness(doc);
    doc.insert(0, 'online. ');
    h.persistence.schedule();

    h.persistence.flushSync();
    expect(h.journal.entries.size).toBe(1);

    await h.persistence.flush();
    await h.persistence.flush();

    expect(h.journal.entries.size).toBe(0);
    expect(h.store.writes).toHaveLength(1);
  });

  it('does not let an older write clear a newer journal', async () => {
    // Writes are chained, so the one already in flight when the page went away stores
    // less than the journal does. If finishing were enough to clear the journal, the
    // last keystrokes would be dropped by the very mechanism meant to save them.
    const doc = new Doc('alice');
    const store = memoryStore();
    const journal = memoryJournal();
    const gates: (() => void)[] = [];

    const persistence = new DocumentPersistence({
      store: {
        ...store,
        save: async (key, bytes) => {
          await new Promise<void>((resolve) => gates.push(resolve));
          await store.save(key, bytes);
        },
      },
      journal,
      key: 'doc:alice',
      encode: () => doc.encodeState(),
    });

    doc.insert(0, 'online');
    persistence.schedule();
    const older = persistence.flush();
    // Let that write encode and reach the store before anything else is typed. Without
    // this it would encode afterwards and there would be no older write to speak of.
    await vi.waitFor(() => {
      expect(gates).toHaveLength(1);
    });

    doc.insert(6, '. ');
    persistence.schedule();
    persistence.flushSync();

    // Only the first write is allowed to finish; the second stays in flight, exactly as
    // it would when the page is torn down.
    gates[0]!();
    await older;

    expect(store.writes).toHaveLength(1);
    expect(Doc.decodeState(store.writes[0]!, 'alice').toString()).toBe('online');
    expect(journal.entries.size).toBe(1);
    expect(Doc.decodeState(journal.entries.get('doc:alice')!, 'alice').toString()).toBe('online. ');
  });
});
