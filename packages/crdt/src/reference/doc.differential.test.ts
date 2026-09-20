import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { ClientId, Patch, Update } from '../types.js';
import {
  applyCommand,
  at,
  editCommand,
  fuzzRuns,
  isEmpty,
  type EditCommand,
} from './doc.testkit.js';
import { Doc } from './doc.js';

/**
 * Differential testing infrastructure.
 *
 * Phase 6 replaces the flat array with run-length blocks (v1) and then an
 * order-statistic tree (v2). Those are the changes most likely to introduce a subtle
 * convergence bug, and the defence is this: run the new implementation and v0 through
 * the *same* sequence of edits and deliveries, and require them to agree at every step.
 *
 * The harness is built now, while v0 is the only implementation, so that Phase 6 starts
 * with the safety net already in place rather than writing it under time pressure.
 */

/** What every version of the CRDT must implement to be comparable against v0. */
export interface SequenceCrdt {
  readonly length: number;
  readonly pendingCount: number;
  insert(index: number, text: string): Update;
  delete(index: number, length: number): Update;
  applyUpdate(update: Update): Patch[];
  toString(): string;
  versionVector(): Record<ClientId, number>;
  updateSince(since: Record<ClientId, number>): Update;
}

export interface Implementation {
  readonly name: string;
  create(clientId: ClientId): SequenceCrdt;
}

const referenceImpl: Implementation = {
  name: 'v0 (reference)',
  create: (clientId) => new Doc(clientId),
};

type Step =
  | { readonly kind: 'edit'; readonly replica: number; readonly command: EditCommand }
  | { readonly kind: 'deliver'; readonly from: number; readonly to: number };

const step = fc.oneof(
  fc.record({
    kind: fc.constant('edit' as const),
    replica: fc.nat({ max: 8 }),
    command: editCommand,
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    from: fc.nat({ max: 8 }),
    to: fc.nat({ max: 8 }),
  }),
);

/**
 * Drives one implementation through a script and reports the resulting texts.
 *
 * The script is the *same* for every implementation, which is what makes the comparison
 * meaningful: any difference in the output is a difference in the implementation, not in
 * the workload.
 */
function run(impl: Implementation, replicas: number, steps: readonly Step[]): string[] {
  const docs = Array.from({ length: replicas }, (_, i) => impl.create(String.fromCharCode(65 + i)));
  const logs: Update[][] = docs.map(() => []);

  for (const current of steps) {
    if (current.kind === 'edit') {
      const index = current.replica % replicas;
      const update = applyCommand(at(docs, index), current.command);
      if (!isEmpty(update)) at(logs, index).push(update);
    } else {
      const from = current.from % replicas;
      const to = current.to % replicas;
      if (from !== to) for (const update of at(logs, from)) at(docs, to).applyUpdate(update);
    }
  }

  for (let to = 0; to < replicas; to += 1) {
    for (let from = 0; from < replicas; from += 1) {
      if (from !== to) for (const update of at(logs, from)) at(docs, to).applyUpdate(update);
    }
  }

  return docs.map((doc) => doc.toString());
}

/** Asserts that a candidate implementation behaves identically to the reference. */
export function expectMatchesReference(
  candidate: Implementation,
  replicas: number,
  steps: readonly Step[],
): void {
  expect(run(candidate, replicas, steps), `${candidate.name} diverged from the reference`).toEqual(
    run(referenceImpl, replicas, steps),
  );
}

describe('differential harness', () => {
  it('finds no difference between the reference and itself', () => {
    // With v0 as the only implementation this mainly exercises the harness. It becomes
    // the real gate in Phase 6, when v1 and v2 arrive.
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.array(step, { maxLength: 40 }),
        (replicas, steps) => {
          expectMatchesReference(referenceImpl, replicas, steps);
        },
      ),
      { numRuns: fuzzRuns(200) },
    );
  });

  it('detects an implementation that is subtly wrong', () => {
    // A harness that has never caught anything is not known to work. This one is given
    // a deliberately broken implementation — it drops the last character of any insert
    // longer than two — and must notice.
    const broken: Implementation = {
      name: 'deliberately broken',
      create: (clientId) => {
        const doc = new Doc(clientId);
        return {
          get length() {
            return doc.length;
          },
          get pendingCount() {
            return doc.pendingCount;
          },
          insert: (index, text) => doc.insert(index, text.length > 2 ? text.slice(0, -1) : text),
          delete: (index, length) => doc.delete(index, length),
          applyUpdate: (update) => doc.applyUpdate(update),
          toString: () => doc.toString(),
          versionVector: () => doc.versionVector(),
          updateSince: (since) => doc.updateSince(since),
        };
      },
    };

    const steps: Step[] = [
      { kind: 'edit', replica: 0, command: { kind: 'insert', at: 0, text: 'hello' } },
      { kind: 'deliver', from: 0, to: 1 },
      { kind: 'edit', replica: 1, command: { kind: 'insert', at: 0, text: 'world' } },
      { kind: 'deliver', from: 1, to: 0 },
    ];

    expect(() => {
      expectMatchesReference(broken, 2, steps);
    }).toThrow(/diverged from the reference/);
  });
});
