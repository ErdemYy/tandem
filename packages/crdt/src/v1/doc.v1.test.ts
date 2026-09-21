import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { fuzzRuns } from '../reference/doc.testkit.js';
import { Doc } from '../reference/doc.js';
import { DocV1 } from './doc.js';

/**
 * v1 against v0.
 *
 * The block representation is an optimisation and nothing else: for any sequence of
 * edits and deliveries the two implementations must produce the same document. That is
 * checked here by the differential property, and the rest of the file pins the specific
 * situations where a run-length representation is most likely to be wrong — a concurrent
 * insert landing inside a run, a delete cutting one in half, and a run arriving in
 * pieces.
 */

interface Api {
  readonly length: number;
  insert(index: number, text: string): ReturnType<Doc['insert']>;
  delete(index: number, length: number): ReturnType<Doc['delete']>;
  applyUpdate(update: ReturnType<Doc['insert']>): unknown;
  toString(): string;
  versionVector(): Record<string, number>;
  updateSince(since: Record<string, number>): ReturnType<Doc['insert']>;
  idAt(index: number): ReturnType<Doc['idAt']>;
  indexOf(id: ReturnType<Doc['idAt']>, assoc: -1 | 1): number;
}

const implementations: readonly { name: string; create: (clientId: string) => Api }[] = [
  { name: 'v0', create: (clientId) => new Doc(clientId) },
  { name: 'v1', create: (clientId) => new DocV1(clientId) },
];

function both<T>(run: (create: (clientId: string) => Api) => T): [T, T] {
  return [run(implementations[0]!.create), run(implementations[1]!.create)];
}

describe('v1 run-length blocks', () => {
  it('agrees with v0 on a concurrent insert landing inside a run', () => {
    // The case the whole representation has to survive: A types a word as one run, B
    // inserts into the middle of it, and the run has to come apart at exactly the place
    // v0 would have put the character.
    const [a, b] = both((create) => {
      const left = create('A');
      const right = create('B');
      const typed = left.insert(0, 'abcdef');
      right.applyUpdate(typed);
      const middle = right.insert(3, 'XY');
      left.applyUpdate(middle);
      return [left.toString(), right.toString()] as const;
    });

    expect(a).toEqual(b);
    expect(a[0]).toBe(a[1]);
  });

  it('agrees with v0 when a delete cuts a run in half', () => {
    const [a, b] = both((create) => {
      const doc = create('A');
      doc.insert(0, 'hello world');
      doc.delete(2, 5);
      return doc.toString();
    });

    expect(a).toBe(b);
    expect(a).toBe('heorld');
  });

  it('agrees with v0 when a run arrives in two pieces', () => {
    // A peer replaying from a stale version vector sends characters the receiver already
    // has. The overlap must be skipped, not re-integrated.
    const [a, b] = both((create) => {
      const source = create('A');
      const target = create('B');
      const first = source.insert(0, 'abc');
      target.applyUpdate(first);
      source.insert(3, 'def');
      target.applyUpdate(source.updateSince({}));
      return target.toString();
    });

    expect(a).toBe(b);
    expect(a).toBe('abcdef');
  });

  it('agrees with v0 on cursor anchors either side of a split', () => {
    const [a, b] = both((create) => {
      const doc = create('A');
      doc.insert(0, 'abcdef');
      const anchor = doc.idAt(3);
      doc.insert(3, 'XY');
      return [doc.indexOf(anchor, -1), doc.indexOf(anchor, 1), doc.toString()] as const;
    });

    expect(a).toEqual(b);
  });

  it('counts tombstones the same way v0 does', () => {
    const [a, b] = both((create) => {
      const doc = create('A');
      doc.insert(0, 'abcdefgh');
      doc.delete(1, 3);
      doc.delete(2, 2);
      return doc.toString();
    });

    expect(a).toBe(b);
  });

  it('matches v0 over random scripts of edits and deliveries', () => {
    const command = fc.oneof(
      fc.record({
        kind: fc.constant('insert' as const),
        at: fc.nat({ max: 30 }),
        text: fc.string({ minLength: 1, maxLength: 6 }),
      }),
      fc.record({
        kind: fc.constant('delete' as const),
        at: fc.nat({ max: 30 }),
        length: fc.integer({ min: 1, max: 6 }),
      }),
    );

    const step = fc.oneof(
      fc.record({ kind: fc.constant('edit' as const), replica: fc.nat({ max: 3 }), command }),
      fc.record({
        kind: fc.constant('deliver' as const),
        from: fc.nat({ max: 3 }),
        to: fc.nat({ max: 3 }),
      }),
    );

    type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

    const drive = (
      create: (clientId: string) => Api,
      replicas: number,
      steps: Step[],
    ): string[] => {
      const docs = Array.from({ length: replicas }, (_, i) => create(String.fromCharCode(65 + i)));
      const logs: ReturnType<Doc['insert']>[][] = docs.map(() => []);

      for (const current of steps) {
        if (current.kind === 'edit') {
          const index = current.replica % replicas;
          const doc = docs[index]!;
          const command = current.command;
          // Clamped rather than skipped, so both implementations see the same edit even
          // when the arbitrary produced an index past the end.
          if (command.kind === 'insert') {
            const at = Math.min(command.at, doc.length);
            logs[index]!.push(doc.insert(at, command.text));
          } else {
            const at = Math.min(command.at, doc.length);
            const length = Math.min(command.length, doc.length - at);
            if (length > 0) logs[index]!.push(doc.delete(at, length));
          }
        } else {
          const from = current.from % replicas;
          const to = current.to % replicas;
          if (from !== to) for (const update of logs[from]!) docs[to]!.applyUpdate(update);
        }
      }

      for (let to = 0; to < replicas; to += 1) {
        for (let from = 0; from < replicas; from += 1) {
          if (from !== to) for (const update of logs[from]!) docs[to]!.applyUpdate(update);
        }
      }

      return docs.map((doc) => doc.toString());
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.array(step, { maxLength: 40 }),
        (replicas, steps) => {
          const v0 = drive(implementations[0]!.create, replicas, steps);
          const v1 = drive(implementations[1]!.create, replicas, steps);
          expect(v1, 'v1 diverged from v0').toEqual(v0);
          // And every replica of v1 agrees with every other, which is the property that
          // matters even before the comparison.
          expect(new Set(v1).size, 'v1 replicas did not converge').toBe(1);
        },
      ),
      { numRuns: fuzzRuns(300) },
    );
  });

  it('round-trips a snapshot', () => {
    const doc = new DocV1('A');
    doc.insert(0, 'hello world');
    doc.delete(5, 1);

    const restored = DocV1.decodeState(doc.encodeState(), 'B');
    expect(restored.toString()).toBe(doc.toString());
    expect(restored.versionVector()).toEqual(doc.versionVector());
  });

  it('stores a typed run as a single block', () => {
    // The point of v1. Not asserted through a private field but through what it implies:
    // the encoded state of a thousand sequential characters is one insert, not a
    // thousand.
    const doc = new DocV1('A');
    for (let i = 0; i < 1000; i += 1) doc.insert(i, 'x');

    expect(doc.updateSince({}).inserts).toHaveLength(1);
    expect(doc.toString()).toBe('x'.repeat(1000));
  });
});
