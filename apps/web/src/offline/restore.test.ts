import { Doc } from '@tandem/crdt';
import { describe, expect, it } from 'vitest';

import { restoreReplica } from './restore.js';

/**
 * Rebuilding a replica from what survived on disk.
 *
 * There are two sources and they routinely disagree, because the journal exists exactly
 * for the moments the snapshot is behind. What is tested here is that disagreeing costs
 * nothing: the merge is a CRDT merge, so neither source can lose to the other.
 */

function stateOf(text: string, clientId = 'alice'): Uint8Array {
  const doc = new Doc(clientId);
  doc.insert(0, text);
  return doc.encodeState();
}

describe('restoreReplica', () => {
  it('starts an empty replica when nothing was stored', () => {
    expect(restoreReplica('alice', [null, null]).toString()).toBe('');
  });

  it('restores a single source', () => {
    expect(restoreReplica('alice', [stateOf('hello'), null]).toString()).toBe('hello');
  });

  it('keeps the journal when the snapshot is behind it', () => {
    // The case this was all written for: the debounced write stored six characters and
    // the page went away before the seventh reached IndexedDB.
    const doc = new Doc('alice');
    doc.insert(0, 'online');
    const snapshot = doc.encodeState();
    doc.insert(6, '. ');
    const journal = doc.encodeState();

    expect(restoreReplica('alice', [snapshot, journal]).toString()).toBe('online. ');
  });

  it('does not care which source is newer', () => {
    const doc = new Doc('alice');
    doc.insert(0, 'online');
    const older = doc.encodeState();
    doc.insert(6, '. ');
    const newer = doc.encodeState();

    expect(restoreReplica('alice', [newer, older]).toString()).toBe('online. ');
    expect(restoreReplica('alice', [older, newer]).toString()).toBe('online. ');
  });

  it('keeps editing where the merged replica left off', () => {
    // The merged document must hand out sequence numbers above everything it absorbed,
    // or the next keystroke reuses an id and silently collides with an existing one.
    const doc = new Doc('alice');
    doc.insert(0, 'online');
    const snapshot = doc.encodeState();
    doc.insert(6, '. ');
    const journal = doc.encodeState();

    const restored = restoreReplica('alice', [snapshot, journal]);
    restored.insert(restored.length, 'offline.');

    expect(restored.toString()).toBe('online. offline.');
  });

  it('drops a source it cannot decode instead of losing the other one', () => {
    const corrupt = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    expect(restoreReplica('alice', [corrupt, stateOf('hello')]).toString()).toBe('hello');
    expect(restoreReplica('alice', [stateOf('hello'), corrupt]).toString()).toBe('hello');
    expect(restoreReplica('alice', [corrupt, corrupt]).toString()).toBe('');
  });
});
