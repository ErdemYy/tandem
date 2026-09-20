import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Update } from '../types.js';
import { applyCommand, at, createReplicas, editCommand, fuzzRuns, isEmpty } from './doc.testkit.js';

/**
 * Convergence: the property the whole project rests on.
 *
 * Several replicas edit independently and exchange their operations in an arbitrary
 * order, with arbitrary duplication. Whatever route the operations take, every replica
 * must end up with the same text.
 *
 * The run count is 1,000 by default so CI stays fast. Set CRDT_FUZZ_RUNS for the long
 * profile:  CRDT_FUZZ_RUNS=100000 pnpm test
 */

const step = fc.oneof(
  fc.record({
    kind: fc.constant('edit' as const),
    replica: fc.nat({ max: 16 }),
    command: editCommand,
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    from: fc.nat({ max: 16 }),
    to: fc.nat({ max: 16 }),
  }),
);

describe('Doc — convergence', () => {
  it('converges for any interleaving and any amount of duplication', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }),
        fc.array(step, { maxLength: 60 }),
        (count, steps) => {
          const docs = createReplicas(count);
          // Each replica's own operations, kept so they can be replayed to anyone.
          const logs: Update[][] = docs.map(() => []);

          const deliver = (from: number, to: number): void => {
            if (from === to) return;
            for (const update of at(logs, from)) {
              at(docs, to).applyUpdate(update);
            }
          };

          for (const current of steps) {
            if (current.kind === 'edit') {
              const index = current.replica % count;
              const update = applyCommand(at(docs, index), current.command);
              if (!isEmpty(update)) at(logs, index).push(update);
            } else {
              deliver(current.from % count, current.to % count);
            }
          }

          // Everyone finally hears everything — twice, so duplicates must be harmless.
          for (let round = 0; round < 2; round += 1) {
            for (let to = 0; to < count; to += 1) {
              for (let from = 0; from < count; from += 1) deliver(from, to);
            }
          }

          expect(new Set(docs.map((doc) => doc.toString())).size).toBe(1);
          // Nothing may be left waiting: a stuck operation is silent data loss.
          expect(docs.map((doc) => doc.pendingCount)).toEqual(docs.map(() => 0));
          // Version vectors must agree too, or the next sync would ask for the wrong thing.
          const expected = at(docs, 0).versionVector();
          for (const doc of docs) expect(doc.versionVector()).toEqual(expected);
        },
      ),
      { numRuns: fuzzRuns(1000) },
    );
  });

  it('converges when replicas exchange state through updateSince', () => {
    // The handshake path from PROJECT_PLAN.md section 7, rather than raw operation logs.
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const docs = createReplicas(3);

        const sync = (from: number, to: number): void => {
          if (from === to) return;
          const target = at(docs, to);
          target.applyUpdate(at(docs, from).updateSince(target.versionVector()));
        };

        for (const current of steps) {
          if (current.kind === 'edit') {
            applyCommand(at(docs, current.replica % 3), current.command);
          } else {
            sync(current.from % 3, current.to % 3);
          }
        }

        for (let round = 0; round < 3; round += 1) {
          for (let to = 0; to < 3; to += 1) {
            for (let from = 0; from < 3; from += 1) sync(from, to);
          }
        }

        expect(new Set(docs.map((doc) => doc.toString())).size).toBe(1);
        expect(docs.map((doc) => doc.pendingCount)).toEqual([0, 0, 0]);
      }),
      { numRuns: fuzzRuns(500) },
    );
  });
});
