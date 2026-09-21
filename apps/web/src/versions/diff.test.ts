import { Doc } from '@tandem/crdt';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { replacementFor } from './diff.js';

/** Applies the replacement the way the editor does, so the test proves the real path. */
function apply(current: string, target: string): string {
  const change = replacementFor(current, target);
  if (change === null) return current;
  return current.slice(0, change.at) + change.insert + current.slice(change.at + change.remove);
}

describe('replacementFor', () => {
  it('reports nothing when the text already matches', () => {
    expect(replacementFor('same', 'same')).toBeNull();
    expect(replacementFor('', '')).toBeNull();
  });

  it('describes an insertion in the middle', () => {
    expect(replacementFor('ac', 'abc')).toEqual({ at: 1, remove: 0, insert: 'b' });
  });

  it('describes a deletion in the middle', () => {
    expect(replacementFor('abc', 'ac')).toEqual({ at: 1, remove: 1, insert: '' });
  });

  it('describes a replacement, keeping the common ends', () => {
    // The point of the prefix/suffix scan: only the part that changed is touched, so
    // the surrounding characters keep their CRDT identities and anchors survive.
    expect(replacementFor('hello world', 'hello there')).toEqual({
      at: 6,
      remove: 5,
      insert: 'there',
    });
  });

  it('handles emptying and filling a document', () => {
    expect(replacementFor('gone', '')).toEqual({ at: 0, remove: 4, insert: '' });
    expect(replacementFor('', 'new')).toEqual({ at: 0, remove: 0, insert: 'new' });
  });

  it('never splits a surrogate pair', () => {
    // Cutting between the halves of an emoji produces two lone surrogates: each is a
    // valid code unit, and together they are not the character anyone typed.
    const change = replacementFor('a😀b', 'a😀c');
    expect(change).not.toBeNull();
    expect(apply('a😀b', 'a😀c')).toBe('a😀c');
    // Whatever boundary it chose, it is not inside the pair.
    const boundary = change?.at ?? 0;
    expect(boundary).not.toBe(2);
  });

  it('turns any text into any other text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (current, target) => {
        expect(apply(current, target)).toBe(target);
      }),
      { numRuns: 2000 },
    );
  });

  it('turns any text into any other text, emoji included', () => {
    const withEmoji = fc.string({
      unit: fc.constantFrom('a', 'b', '\n', 'é', '😀', '👍', '€'),
      maxLength: 16,
    });
    fc.assert(
      fc.property(withEmoji, withEmoji, (current, target) => {
        expect(apply(current, target)).toBe(target);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('restoring through the CRDT', () => {
  it('restores a version as an ordinary edit that everyone converges on', () => {
    // The restore is not a rewind. It is an edit, so it merges with whatever the other
    // replica was doing at the same time.
    const alice = new Doc('alice');
    const bob = new Doc('bob');
    bob.applyUpdate(alice.insert(0, 'the original text'));
    const saved = alice.toString();

    const edited = alice.insert(alice.length, ' plus some later work');
    bob.applyUpdate(edited);

    const change = replacementFor(alice.toString(), saved);
    expect(change).not.toBeNull();
    if (change === null) return;

    const updates = [];
    if (change.remove > 0) updates.push(alice.delete(change.at, change.remove));
    if (change.insert.length > 0) updates.push(alice.insert(change.at, change.insert));
    for (const update of updates) bob.applyUpdate(update);

    expect(alice.toString()).toBe(saved);
    expect(bob.toString()).toBe(saved);
  });

  it('merges a restore with a concurrent edit rather than discarding it', () => {
    const alice = new Doc('alice');
    const bob = new Doc('bob');
    bob.applyUpdate(alice.insert(0, 'start'));
    const saved = alice.toString();

    bob.applyUpdate(alice.insert(5, ' and more'));

    // Alice restores while Bob, who has not heard yet, types at the front.
    const change = replacementFor(alice.toString(), saved);
    const removal = alice.delete(change!.at, change!.remove);
    const bobsEdit = bob.insert(0, 'BOB: ');

    bob.applyUpdate(removal);
    alice.applyUpdate(bobsEdit);

    expect(alice.toString()).toBe(bob.toString());
    // Bob's concurrent work survives the restore; it was never part of the old version.
    expect(alice.toString()).toContain('BOB: ');
  });

  it('restores any past text from any later text', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 8 }),
        fc.nat({ max: 20 }),
        (words, cut) => {
          const alice = new Doc('alice');
          const bob = new Doc('bob');
          const cutAfter = cut % words.length;
          let saved = '';

          for (const [i, word] of words.entries()) {
            bob.applyUpdate(alice.insert(alice.length, word));
            if (i === cutAfter) saved = alice.toString();
          }

          const change = replacementFor(alice.toString(), saved);
          if (change !== null) {
            if (change.remove > 0) bob.applyUpdate(alice.delete(change.at, change.remove));
            if (change.insert.length > 0) bob.applyUpdate(alice.insert(change.at, change.insert));
          }

          expect(alice.toString()).toBe(saved);
          expect(bob.toString()).toBe(saved);
        },
      ),
      { numRuns: 500 },
    );
  });
});
