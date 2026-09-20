import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Update } from '../types.js';
import { applyCommand, editCommands, fuzzRuns, isEmpty, mergeUpdates } from './doc.testkit.js';
import { Doc } from './doc.js';

/**
 * Idempotence.
 *
 * The client retransmits everything it has not seen acknowledged after a reconnect, and
 * a server instance can hear the same operation from a peer and from the database. If
 * applying an update twice were not a no-op, every reconnect would corrupt a document.
 */
describe('Doc — idempotence', () => {
  it('applying the same update twice changes nothing', () => {
    fc.assert(
      fc.property(editCommands(40), (commands) => {
        const source = new Doc('A');
        const updates: Update[] = [];
        for (const command of commands) {
          const update = applyCommand(source, command);
          if (!isEmpty(update)) updates.push(update);
        }

        const target = new Doc('B');
        for (const update of updates) target.applyUpdate(update);
        const text = target.toString();
        const vector = JSON.stringify(target.versionVector());

        for (const update of updates) {
          expect(target.applyUpdate(update)).toEqual([]);
        }
        expect(target.toString()).toBe(text);
        expect(JSON.stringify(target.versionVector())).toBe(vector);
      }),
      { numRuns: fuzzRuns(1000) },
    );
  });

  it('is a no-op when a replica is told about its own operations', () => {
    fc.assert(
      fc.property(editCommands(30), (commands) => {
        const doc = new Doc('A');
        const updates: Update[] = [];
        for (const command of commands) {
          const update = applyCommand(doc, command);
          if (!isEmpty(update)) updates.push(update);
        }
        const text = doc.toString();

        // This happens for real: the server echoes an update back to its sender.
        for (const update of updates) {
          expect(doc.applyUpdate(update)).toEqual([]);
        }
        expect(doc.toString()).toBe(text);
      }),
      { numRuns: fuzzRuns(1000) },
    );
  });

  it('tolerates an update that overlaps what it already has', () => {
    // updateSince normally sends only the missing tail, but a peer replaying from a
    // stale version vector will resend runs that partially overlap.
    const a = new Doc('A');
    a.insert(0, 'abcdef');
    const whole = a.updateSince({});

    const b = new Doc('B');
    b.applyUpdate(a.updateSince({ A: 4 })); // only the tail 'ef' is applicable at first
    expect(b.pendingCount).toBe(1);

    b.applyUpdate(whole); // full history, overlapping what is already buffered
    expect(b.toString()).toBe('abcdef');
    expect(b.pendingCount).toBe(0);

    b.applyUpdate(whole);
    expect(b.toString()).toBe('abcdef');
  });

  it('merges concurrent deletes of the same characters without double-counting', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'abcdef'));

    const fromA = a.delete(1, 3);
    const fromB = b.delete(2, 3); // overlaps A's range

    a.applyUpdate(fromB);
    b.applyUpdate(fromA);

    expect(a.toString()).toBe(b.toString());
    expect(a.toString()).toBe('af');
    expect(a.applyUpdate(mergeUpdates([fromA, fromB]))).toEqual([]);
  });
});
