import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { decodeUtf8 } from '../utf8.js';
import { applyCommand, editCommands, fuzzRuns } from './doc.testkit.js';
import { Doc } from './doc.js';

describe('Doc — snapshots', () => {
  it('round-trips any document', () => {
    fc.assert(
      fc.property(editCommands(40), editCommands(40), (aCommands, bCommands) => {
        const a = new Doc('A');
        const b = new Doc('B');
        for (const command of aCommands) applyCommand(a, command);
        for (const command of bCommands) applyCommand(b, command);
        a.applyUpdate(b.updateSince(a.versionVector()));

        const restored = Doc.decodeState(a.encodeState(), 'C');

        expect(restored.toString()).toBe(a.toString());
        expect(restored.versionVector()).toEqual(a.versionVector());
        expect(restored.pendingCount).toBe(0);
      }),
      { numRuns: fuzzRuns(500) },
    );
  });

  it('a restored document still converges with the original', () => {
    fc.assert(
      fc.property(editCommands(30), editCommands(20), (history, later) => {
        const a = new Doc('A');
        for (const command of history) applyCommand(a, command);

        const restored = Doc.decodeState(a.encodeState(), 'B');
        for (const command of later) applyCommand(restored, command);

        a.applyUpdate(restored.updateSince(a.versionVector()));
        restored.applyUpdate(a.updateSince(restored.versionVector()));

        expect(a.toString()).toBe(restored.toString());
      }),
      { numRuns: fuzzRuns(500) },
    );
  });

  it('keeps tombstones, so a restored document does not resurrect deleted text', () => {
    const a = new Doc('A');
    a.insert(0, 'hello world');
    a.delete(5, 6);

    const restored = Doc.decodeState(a.encodeState(), 'B');
    expect(restored.toString()).toBe('hello');

    // The old delete must still be known, or replaying it would have no target.
    expect(restored.updateSince({}).deletes).toEqual([{ client: 'A', seq: 5, len: 6 }]);
  });

  it('resumes the same replica without reusing a seq', () => {
    // Phase 4 reloads a tab from IndexedDB with the same clientId. Reusing a seq would
    // give two different characters the same identity, which corrupts the document.
    const a = new Doc('A');
    a.insert(0, 'abc');

    const resumed = Doc.decodeState(a.encodeState(), 'A');
    const update = resumed.insert(3, 'd');

    expect(update.inserts[0]?.id).toEqual({ client: 'A', seq: 3 });
    expect(resumed.toString()).toBe('abcd');
  });

  it('writes a format version first, and refuses a version it does not understand', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hi');
    const header = JSON.parse(decodeUtf8(doc.encodeState())) as { v: number };
    expect(header.v).toBe(0);

    const bogus = new TextEncoder().encode(JSON.stringify({ v: 99, inserts: [], deletes: [] }));
    expect(() => Doc.decodeState(bogus, 'B')).toThrow(/version/i);
  });

  it('survives text whose UTF-16 is not well formed', () => {
    // Two replicas can insert between the halves of a surrogate pair, leaving the text
    // with separated surrogates. That is not corruption, and a snapshot must keep it.
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, '😀'));
    a.insert(1, 'x'); // lands between the high and low surrogate
    b.applyUpdate(a.updateSince(b.versionVector()));

    const restored = Doc.decodeState(b.encodeState(), 'C');
    expect(restored.toString()).toBe(b.toString());
    expect(restored.toString()).toHaveLength(3);
  });
});
