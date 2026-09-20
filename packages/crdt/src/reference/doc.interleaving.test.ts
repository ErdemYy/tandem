import { describe, expect, it } from 'vitest';

import { Doc } from './doc.js';

/**
 * How much does RGA interleave in practice?
 *
 * This test measures it rather than assuming it, and pins the answers as exact
 * strings. A future change to the integration rule — including a move to Fugue — then
 * shows up as a visible diff instead of as a silent change in what users see.
 *
 * The measured answer, which is better than the reputation suggests: ordinary typing
 * does **not** interleave. Each keystroke is inserted after the previous one, so a
 * replica's characters form a chain, and the integration scan skips a whole chain at
 * once. Interleaving needs characters that share an origin, which happens when
 * insertions repeatedly land at the *same* index — typing right to left, for instance.
 *
 * Results are summarised in docs/adr/0002-rga-sequence-crdt.md.
 */
describe('Doc — interleaving under concurrent typing', () => {
  it('does not interleave when two replicas type a word left to right', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'start end'));

    // One insert per keystroke, which is what an editor actually produces, with the
    // cursor advancing as you type.
    const fromA = [];
    const fromB = [];
    for (let i = 0; i < 5; i += 1) {
      fromA.push(a.insert(6 + i, 'alpha'[i]!));
      fromB.push(b.insert(6 + i, 'bravo'[i]!));
    }

    for (const update of fromB) a.applyUpdate(update);
    for (const update of fromA) b.applyUpdate(update);

    expect(a.toString()).toBe(b.toString());
    expect(a.toString()).toBe('start bravoalphaend');
  });

  it('does not interleave when each replica types its word in one insert', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'start end'));

    const fromA = a.insert(6, 'alpha');
    const fromB = b.insert(6, 'bravo');
    a.applyUpdate(fromB);
    b.applyUpdate(fromA);

    expect(a.toString()).toBe(b.toString());
    // Same result as keystroke-by-keystroke: run-length encoding changes the size of
    // the message, never the outcome.
    expect(a.toString()).toBe('start bravoalphaend');
  });

  it('interleaves character by character when the insertions share an origin', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'start end'));

    // Every keystroke goes to the same index, so all ten characters are siblings of
    // one origin and are ordered purely by (lamport, client). This is what typing
    // right to left looks like — and it is where RGA's reputation comes from.
    const fromA = [];
    const fromB = [];
    for (let i = 0; i < 5; i += 1) {
      fromA.push(a.insert(6, 'alpha'[i]!));
      fromB.push(b.insert(6, 'bravo'[i]!));
    }

    for (const update of fromB) a.applyUpdate(update);
    for (const update of fromA) b.applyUpdate(update);

    expect(a.toString()).toBe(b.toString());
    // Each replica alone would read 'ahpla' and 'ovarb'; together they alternate.
    expect(a.toString()).toBe('start oavhaprlbaend');
  });

  it('orders three concurrent runs by replica id, without splitting any of them', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const c = new Doc('C');
    const initial = a.insert(0, 'xy');
    b.applyUpdate(initial);
    c.applyUpdate(initial);

    const updates = [a.insert(1, 'aaa'), b.insert(1, 'bbb'), c.insert(1, 'ccc')];
    for (const doc of [a, b, c]) {
      for (const update of updates) doc.applyUpdate(update);
    }

    expect(a.toString()).toBe(b.toString());
    expect(b.toString()).toBe(c.toString());
    // Descending by client id, because the Lamport timestamps tie.
    expect(a.toString()).toBe('xcccbbbaaay');
  });
});
