import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { FileTreeReference } from './reference.js';
import { applyCommand, canonical, editCommand, fuzzRuns, idFactory } from './tree.testkit.js';
import type { FileTreeOp } from './types.js';

/**
 * Convergence: the property the file-tree CRDT rests on.
 *
 * Several replicas edit independently and exchange operations in an arbitrary
 * order, with arbitrary duplication. Whatever route the operations take, every
 * replica must end up with the same records — same visible paths, same deleted
 * flags, same LWW winners, exactly the same tombstones.
 *
 * The run count is 200 by default so CI stays fast. Set CRDT_FUZZ_RUNS for the
 * long profile:  CRDT_FUZZ_RUNS=10000 pnpm test
 */

/** A step in a driven scenario: either a replica edits, or a delivery hops. */
const step = fc.oneof(
  fc.record({
    kind: fc.constant('edit' as const),
    replica: fc.nat({ max: 2 }),
    command: editCommand,
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    from: fc.nat({ max: 2 }),
    to: fc.nat({ max: 2 }),
  }),
);

describe('FileTreeReference — convergence', () => {
  it('two replicas exchanging updates in any order agree on the tree', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            replica: fc.nat({ max: 1 }),
            command: editCommand,
          }),
          { maxLength: 40 },
        ),
        (script) => {
          const replicas = [new FileTreeReference('A'), new FileTreeReference('B')];
          const idsFor = [idFactory('A'), idFactory('B')];
          const inbox: FileTreeOp[][] = [[], []];

          for (const stepData of script) {
            const op = applyCommand(
              replicas[stepData.replica]!,
              stepData.command,
              idsFor[stepData.replica]!,
            );
            if (op !== null) inbox[1 - stepData.replica]!.push(op);
          }
          for (let i = 0; i < replicas.length; i += 1) replicas[i]!.applyAll(inbox[i]!);

          expect(canonical(replicas[0]!)).toEqual(canonical(replicas[1]!));
        },
      ),
      { numRuns: fuzzRuns(200) },
    );
  });

  it('three replicas with adversarial delivery still converge', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 80 }), (script) => {
        const replicas = [
          new FileTreeReference('A'),
          new FileTreeReference('B'),
          new FileTreeReference('C'),
        ];
        const idsFor = [idFactory('A'), idFactory('B'), idFactory('C')];
        // Per pair, a FIFO queue of ops not yet delivered.
        const outbox: FileTreeOp[][] = [[], [], []];

        for (const s of script) {
          if (s.kind === 'edit') {
            const op = applyCommand(replicas[s.replica]!, s.command, idsFor[s.replica]!);
            if (op !== null) {
              for (let i = 0; i < replicas.length; i += 1) {
                if (i !== s.replica) outbox[i]!.push(op);
              }
            }
          } else if (s.from !== s.to) {
            // Deliver everything queued for the target replica right now.
            const queue = outbox[s.to]!;
            const drained = queue.slice();
            outbox[s.to] = [];
            replicas[s.to]!.applyAll(drained);
          }
        }
        // Final flush: everything undelivered is delivered.
        for (let i = 0; i < replicas.length; i += 1) {
          replicas[i]!.applyAll(outbox[i]!);
          outbox[i] = [];
        }
        const shape = canonical(replicas[0]!);
        expect(canonical(replicas[1]!)).toEqual(shape);
        expect(canonical(replicas[2]!)).toEqual(shape);
        for (const r of replicas) expect(r.pendingCount).toBe(0);
      }),
      { numRuns: fuzzRuns(200) },
    );
  });

  it('applying the same op twice is a no-op (idempotence)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            replica: fc.nat({ max: 1 }),
            command: editCommand,
          }),
          { maxLength: 30 },
        ),
        (script) => {
          const source = new FileTreeReference('A');
          const target = new FileTreeReference('B');
          const ids = idFactory('A');
          const ops: FileTreeOp[] = [];
          for (const s of script) {
            const op = applyCommand(source, s.command, ids);
            if (op !== null) ops.push(op);
          }
          // Deliver everything once.
          target.applyAll(ops);
          const once = canonical(target);
          // And again.
          target.applyAll(ops);
          const twice = canonical(target);
          expect(twice).toEqual(once);
        },
      ),
      { numRuns: fuzzRuns(200) },
    );
  });

  it('shuffled delivery order does not change the final tree', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            replica: fc.nat({ max: 1 }),
            command: editCommand,
          }),
          { maxLength: 30 },
        ),
        fc.integer({ min: 0, max: 0xffff_ffff }),
        (script, seed) => {
          const source = new FileTreeReference('A');
          const ids = idFactory('A');
          const ops: FileTreeOp[] = [];
          for (const s of script) {
            const op = applyCommand(source, s.command, ids);
            if (op !== null) ops.push(op);
          }
          // Two receivers see the same ops in different orders.
          const inOrder = new FileTreeReference('B');
          const shuffled = new FileTreeReference('C');
          inOrder.applyAll(ops);
          shuffled.applyAll(shuffle(ops, seed));
          expect(canonical(inOrder)).toEqual(canonical(shuffled));
        },
      ),
      { numRuns: fuzzRuns(200) },
    );
  });

  it('a delete tombstone is monotonic — a later rename never resurrects it', () => {
    // The property under test is that once `deleted` is true it never becomes
    // false again, no matter what order the ops arrive in.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            replica: fc.nat({ max: 1 }),
            command: editCommand,
          }),
          { maxLength: 30 },
        ),
        (script) => {
          const a = new FileTreeReference('A');
          const b = new FileTreeReference('B');
          const idsA = idFactory('A');
          const idsB = idFactory('B');
          const opsA: FileTreeOp[] = [];
          const opsB: FileTreeOp[] = [];
          for (const s of script) {
            const source = s.replica === 0 ? a : b;
            const ids = s.replica === 0 ? idsA : idsB;
            const sink = s.replica === 0 ? opsA : opsB;
            const op = applyCommand(source, s.command, ids);
            if (op !== null) sink.push(op);
          }
          a.applyAll(opsB);
          b.applyAll(opsA);
          // Once tombstoned on either side, tombstoned on both.
          for (const record of a.raw()) {
            if (record.deleted) {
              expect(b.get(record.id)?.deleted).toBe(true);
            }
          }
        },
      ),
      { numRuns: fuzzRuns(200) },
    );
  });
});

/** A seeded shuffle. Fisher-Yates with a small linear-congruential generator. */
function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = items.slice();
  let state = seed >>> 0;
  const rand = (): number => {
    // Numerical Recipes LCG constants — good enough for tests, not for anything else.
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = rand() % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}
