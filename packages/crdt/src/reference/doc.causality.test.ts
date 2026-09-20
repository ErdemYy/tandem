import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Update } from '../types.js';
import { applyCommand, at, editCommands, fuzzRuns, isEmpty } from './doc.testkit.js';
import { Doc } from './doc.js';

/**
 * Causal delivery.
 *
 * An insert cannot be integrated before the character it was inserted after, nor before
 * the earlier operations of the same replica. The network guarantees none of that, so
 * the document buffers what it cannot yet apply and retries as dependencies arrive.
 *
 * A delete is different and must never be buffered: it names ids, and "this id is
 * deleted" is a fact that can be recorded before the id is known (ADR-0002).
 */
describe('Doc — causal delivery', () => {
  it('buffers an insert whose origin has not arrived yet', () => {
    const a = new Doc('A');
    const first = a.insert(0, 'hello');
    const second = a.insert(5, ' world');

    const b = new Doc('B');
    b.applyUpdate(second); // arrives first, depends on the other
    expect(b.toString()).toBe('');
    expect(b.pendingCount).toBe(1);

    const patches = b.applyUpdate(first);
    expect(b.toString()).toBe('hello world');
    expect(b.pendingCount).toBe(0);
    // Both the arriving update and the unblocked one are reported to the editor, and
    // because they end up adjacent they coalesce into a single patch.
    expect(patches).toEqual([{ type: 'insert', index: 0, text: 'hello world' }]);
  });

  it('buffers an insert whose own replica has a gap before it', () => {
    const a = new Doc('A');
    const first = a.insert(0, 'a');
    a.insert(1, 'b');
    const third = a.insert(2, 'c');

    const b = new Doc('B');
    b.applyUpdate(first);
    b.applyUpdate(third); // seq 2 arrives while seq 1 is still missing
    expect(b.toString()).toBe('a');
    expect(b.pendingCount).toBe(1);
  });

  it('never buffers a delete, even for a character it has never seen', () => {
    const a = new Doc('A');
    const insert = a.insert(0, 'abc');
    const remove = a.delete(0, 3);

    const b = new Doc('B');
    b.applyUpdate({ inserts: [], deletes: remove.deletes });
    expect(b.pendingCount).toBe(0);

    b.applyUpdate({ inserts: insert.inserts, deletes: [] });
    expect(b.toString()).toBe('');
  });

  it('applies everything eventually, whatever order the updates arrive in', () => {
    fc.assert(
      fc.property(editCommands(30), fc.array(fc.nat(), { maxLength: 30 }), (commands, shuffle) => {
        const source = new Doc('A');
        const updates: Update[] = [];
        for (const command of commands) {
          const update = applyCommand(source, command);
          if (!isEmpty(update)) updates.push(update);
        }

        // A deterministic, data-driven shuffle: fast-check can shrink the permutation
        // to the smallest reordering that still breaks things.
        const scrambled = [...updates];
        if (shuffle.length > 0) {
          for (let i = scrambled.length - 1; i > 0; i -= 1) {
            const j = at(shuffle, i % shuffle.length) % (i + 1);
            const tmp = at(scrambled, i);
            scrambled[i] = at(scrambled, j);
            scrambled[j] = tmp;
          }
        }

        const target = new Doc('B');
        for (const update of scrambled) target.applyUpdate(update);

        expect(target.toString()).toBe(source.toString());
        expect(target.pendingCount).toBe(0);
      }),
      { numRuns: fuzzRuns(1000) },
    );
  });

  it('holds the Lamport invariant every element depends on', () => {
    // Integration is only correct because every element's Lamport timestamp is strictly
    // greater than its origin's (ADR-0002). Checked through the public API: updateSince
    // reports every character with its timestamp and its origin.
    fc.assert(
      fc.property(editCommands(40), editCommands(40), (aCommands, bCommands) => {
        const a = new Doc('A');
        const b = new Doc('B');
        for (const command of aCommands) applyCommand(a, command);
        for (const command of bCommands) applyCommand(b, command);
        a.applyUpdate(b.updateSince(a.versionVector()));
        b.applyUpdate(a.updateSince(b.versionVector()));
        for (const command of aCommands) applyCommand(a, command);
        a.applyUpdate(b.updateSince(a.versionVector()));

        const lamportOf = new Map<string, number>();
        const ops = a.updateSince({}).inserts;
        for (const op of ops) {
          for (let k = 0; k < op.value.length; k += 1) {
            lamportOf.set(`${String(op.id.seq + k)}:${op.id.client}`, op.lamport + k);
          }
        }
        for (const op of ops) {
          if (op.origin === null) continue;
          const originLamport = lamportOf.get(`${String(op.origin.seq)}:${op.origin.client}`);
          expect(originLamport).toBeDefined();
          expect(originLamport!).toBeLessThan(op.lamport);
        }
      }),
      { numRuns: fuzzRuns(500) },
    );
  });
});
