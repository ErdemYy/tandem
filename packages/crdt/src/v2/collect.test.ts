import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { fuzzRuns } from '../reference/doc.testkit.js';
import type { Update, VersionVector } from '../types.js';
import { CollectedOriginError, DocV2 } from './doc.js';

/**
 * Tombstone collection.
 *
 * This is the most dangerous change that can be made to a CRDT, and it fails quietly:
 * collect too early and two replicas read different documents for ever while every
 * component reports itself healthy. So nothing here is argued — a replica that collects
 * is checked against one that does not and is therefore known to be right.
 *
 * The design is narrower than the one attempted first, and ADR-0011 records why.
 * Briefly: a collected character cannot be redirected anywhere sensible, because what
 * collection discards is precisely its place in the sibling order. An operation that
 * depends on one is therefore refused rather than guessed at, and the replica that sent
 * it reconciles at the level of text instead.
 */

/** Everything every replica has, which is what makes an element collectable. */
function frontier(docs: readonly DocV2[]): VersionVector {
  const clients = new Set<string>();
  for (const doc of docs) {
    for (const client of Object.keys(doc.versionVector())) clients.add(client);
  }

  const stable: VersionVector = {};
  for (const client of clients) {
    stable[client] = Math.min(...docs.map((doc) => doc.versionVector()[client] ?? 0));
  }
  return stable;
}

describe('collect', () => {
  it('frees tombstoned blocks and leaves the text alone', () => {
    const doc = new DocV2('A');
    doc.insert(0, 'hello cruel world');
    doc.delete(5, 6);

    const before = doc.blockCount;
    const freed = doc.collect(doc.versionVector());

    expect(doc.toString()).toBe('hello world');
    expect(freed.elements).toBe(6);
    expect(doc.blockCount).toBeLessThan(before);
    expect(doc.deletedCount).toBe(0);
  });

  it('collects nothing that any replica might still be holding', () => {
    // B has not seen A's characters at all, so none of them are stable and none may go,
    // however thoroughly A has deleted them.
    const a = new DocV2('A');
    const b = new DocV2('B');
    a.insert(0, 'abcdef');
    a.delete(0, 6);

    const freed = a.collect(frontier([a, b]));

    expect(freed.elements).toBe(0);
    expect(a.deletedCount).toBe(6);
  });

  it('refuses an operation whose origin has been collected', () => {
    // A replica that was offline while somebody else deleted the character it typed next
    // to. Its operation cannot be placed, and must not be placed approximately — which
    // is exactly what the first attempt at this did, and what ADR-0011 is about.
    const online = new DocV2('A');
    const offline = new DocV2('B');

    const seeded = online.insert(0, 'one two three');
    offline.applyUpdate(seeded);

    const late = offline.insert(7, 'X');

    online.delete(4, 4);
    expect(online.collect(online.versionVector()).elements).toBeGreaterThan(0);

    expect(() => online.applyUpdate(late)).toThrow(CollectedOriginError);
    // And the refusal does not leave the document half-changed.
    expect(online.toString()).toBe('one three');
  });

  it('still waits for an origin that has merely not arrived yet', () => {
    // The opposite case, and the one that must not be confused with it: a dependency
    // above the collection frontier is late, not gone, so the operation waits.
    const doc = new DocV2('A');
    doc.insert(0, 'seed');
    doc.collect(doc.versionVector());

    const orphan: Update = {
      inserts: [
        { id: { client: 'B', seq: 5 }, lamport: 50, origin: { client: 'B', seq: 4 }, value: 'x' },
      ],
      deletes: [],
    };

    expect(() => doc.applyUpdate(orphan)).not.toThrow();
    expect(doc.pendingCount).toBe(1);
  });

  it('agrees with a replica that never collects, on the same operations', () => {
    const collecting = new DocV2('A');
    const keeping = new DocV2('A');
    const source = new DocV2('B');

    const updates: Update[] = [];
    updates.push(source.insert(0, 'the quick brown fox'));
    updates.push(source.delete(4, 6));
    updates.push(source.insert(4, 'slow '));
    updates.push(source.delete(0, 4));

    for (const update of updates) {
      collecting.applyUpdate(update);
      keeping.applyUpdate(update);
      collecting.collect(collecting.versionVector());
    }

    expect(collecting.toString()).toBe(keeping.toString());
    expect(collecting.blockCount).toBeLessThan(keeping.blockCount);
  });

  it('round-trips a collected document through a snapshot', () => {
    // The test that was missing, and the bug it would have caught was found in a running
    // cluster instead: a collected document could not be reloaded at all. Surviving
    // blocks keep the origin they were created with, and after collection some of those
    // point at characters that are gone, so replaying the snapshot into a fresh replica
    // left operations it could never place.
    const doc = new DocV2('A');
    doc.insert(0, 'keep THROW-THIS-AWAY keep');
    doc.delete(4, 16);
    expect(doc.collect(doc.versionVector()).elements).toBe(16);

    const restored = DocV2.decodeState(doc.encodeState(), 'B');

    expect(restored.toString()).toBe(doc.toString());
    expect(restored.pendingCount).toBe(0);
  });

  it('round-trips a collected document that several replicas wrote', () => {
    const a = new DocV2('A');
    const b = new DocV2('B');
    const seeded = a.insert(0, 'one two three four');
    b.applyUpdate(seeded);
    a.applyUpdate(b.insert(7, 'AND '));
    b.applyUpdate(a.insert(0, 'X'));
    a.applyUpdate(b.delete(5, 6));
    b.applyUpdate({ inserts: [], deletes: [] });

    const stable = frontier([a, b]);
    a.collect(stable);

    const restored = DocV2.decodeState(a.encodeState(), 'C');
    expect(restored.toString()).toBe(a.toString());
    expect(restored.pendingCount).toBe(0);
  });

  it('never diverges from a replica that keeps everything', () => {
    // Three replicas edit, exchange and collect; three more see exactly the same
    // operations and collect nothing. They must read the same document.
    //
    // Collection runs only after a full exchange, which is the invariant the real system
    // has to preserve too: a frontier is only ever sent behind the operations it
    // certifies. Sending it earlier would make it a claim nobody had checked.
    const command = fc.oneof(
      fc.record({
        kind: fc.constant('insert' as const),
        at: fc.nat({ max: 40 }),
        text: fc.string({ minLength: 1, maxLength: 4 }),
      }),
      fc.record({
        kind: fc.constant('delete' as const),
        at: fc.nat({ max: 40 }),
        length: fc.integer({ min: 1, max: 5 }),
      }),
    );

    const step = fc.oneof(
      fc.record({ kind: fc.constant('edit' as const), replica: fc.nat({ max: 2 }), command }),
      fc.record({
        kind: fc.constant('deliver' as const),
        from: fc.nat({ max: 2 }),
        to: fc.nat({ max: 2 }),
      }),
      fc.record({ kind: fc.constant('settle' as const) }),
    );

    fc.assert(
      fc.property(fc.array(step, { maxLength: 50 }), (steps) => {
        const names = ['A', 'B', 'C'];
        const collecting = names.map((name) => new DocV2(name));
        const keeping = names.map((name) => new DocV2(name));
        const logs: Update[][] = names.map(() => []);

        const exchange = (): void => {
          for (let to = 0; to < names.length; to += 1) {
            for (let from = 0; from < names.length; from += 1) {
              if (from === to) continue;
              for (const update of logs[from]!) {
                collecting[to]!.applyUpdate(update);
                keeping[to]!.applyUpdate(update);
              }
            }
          }
        };

        for (const current of steps) {
          if (current.kind === 'edit') {
            const index = current.replica % names.length;
            const doc = collecting[index]!;
            const command = current.command;

            // Wrapped rather than clamped. Clamping sends every edit to the end of the
            // document, so deletes remove nothing, no tombstone is ever created, and the
            // whole property becomes a collection test with nothing to collect. It ran
            // that way at first and passed, which is the more instructive half.
            let update: Update | null = null;
            if (command.kind === 'insert') {
              const at = doc.length === 0 ? 0 : command.at % (doc.length + 1);
              update = doc.insert(at, command.text);
            } else if (doc.length > 0) {
              const at = command.at % doc.length;
              const length = Math.min(command.length, doc.length - at);
              if (length > 0) update = doc.delete(at, length);
            }
            if (update === null) continue;

            keeping[index]!.applyUpdate(update);
            logs[index]!.push(update);
          } else if (current.kind === 'deliver') {
            const from = current.from % names.length;
            const to = current.to % names.length;
            if (from === to) continue;
            for (const update of logs[from]!) {
              collecting[to]!.applyUpdate(update);
              keeping[to]!.applyUpdate(update);
            }
          } else {
            exchange();
            const stable = frontier(collecting);
            for (const doc of collecting) doc.collect(stable);
          }
        }

        exchange();

        const collectedTexts = collecting.map((doc) => doc.toString());
        const keptTexts = keeping.map((doc) => doc.toString());

        expect(new Set(keptTexts).size, 'the control replicas did not converge').toBe(1);
        expect(collectedTexts, 'collection changed the document').toEqual(keptTexts);
      }),
      { numRuns: fuzzRuns(300) },
    );
  });
});
