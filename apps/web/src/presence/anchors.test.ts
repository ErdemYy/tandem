import { SequenceDoc } from '@tandem/crdt';
import type { AwarenessState } from '@tandem/protocol';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { colorFor, refsToSelection, resolvePeers, selectionToRefs } from './anchors.js';

/**
 * Cursor anchoring.
 *
 * The property that matters: a cursor sent by one replica lands in the right place on
 * another, no matter what either of them has typed since. An index cannot do that; the
 * whole point of anchoring to a character is that it can.
 */

function awareness(doc: SequenceDoc, at: number, name = 'Peer'): AwarenessState {
  return {
    user: { name, color: '#ff8800' },
    cursor: selectionToRefs(doc, { anchor: at, head: at }),
  };
}

describe('selectionToRefs / refsToSelection', () => {
  it('round-trips a caret position within one replica', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'hello world');

    for (let at = 0; at <= doc.length; at += 1) {
      const refs = selectionToRefs(doc, { anchor: at, head: at });
      expect(refsToSelection(doc, refs)).toEqual({ anchor: at, head: at });
    }
  });

  it('round-trips a selection range', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'hello world');
    const refs = selectionToRefs(doc, { anchor: 2, head: 7 });
    expect(refsToSelection(doc, refs)).toEqual({ anchor: 2, head: 7 });
  });

  it('keeps a peer’s cursor still when text is inserted after it', () => {
    const alice = new SequenceDoc('alice');
    const bob = new SequenceDoc('bob');
    bob.applyUpdate(alice.insert(0, 'hello'));

    const refs = selectionToRefs(alice, { anchor: 2, head: 2 });
    bob.applyUpdate(alice.insert(5, ' world'));

    expect(refsToSelection(bob, refs)).toEqual({ anchor: 2, head: 2 });
  });

  it('moves a peer’s cursor along when text is inserted before it', () => {
    const alice = new SequenceDoc('alice');
    const bob = new SequenceDoc('bob');
    bob.applyUpdate(alice.insert(0, 'hello'));

    const refs = selectionToRefs(alice, { anchor: 2, head: 2 });
    bob.applyUpdate(alice.insert(0, '>>> '));

    expect(refsToSelection(bob, refs)).toEqual({ anchor: 6, head: 6 });
  });

  it('collapses onto the gap when the anchored character is deleted', () => {
    const alice = new SequenceDoc('alice');
    const bob = new SequenceDoc('bob');
    bob.applyUpdate(alice.insert(0, 'abcdef'));

    const refs = selectionToRefs(alice, { anchor: 4, head: 4 });
    bob.applyUpdate(alice.delete(3, 1));

    expect(refsToSelection(bob, refs)).toEqual({ anchor: 3, head: 3 });
  });

  it('reports nothing for an anchor this replica has not seen', () => {
    // A peer that is ahead of us. Drawing nothing is honest; guessing a position is not.
    const alice = new SequenceDoc('alice');
    const bob = new SequenceDoc('bob');
    alice.insert(0, 'only alice has this');

    expect(refsToSelection(bob, selectionToRefs(alice, { anchor: 3, head: 3 }))).toBeNull();
  });

  it('treats the start of the document as a real position, not a missing one', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'abc');
    const refs = selectionToRefs(doc, { anchor: 0, head: 0 });
    expect(refs.anchor.id).toBeNull();
    expect(refsToSelection(doc, refs)).toEqual({ anchor: 0, head: 0 });
  });

  it('clamps a position past the end instead of throwing', () => {
    // A stale selection can outlive the text it pointed at, and a thrown RangeError in
    // a presence broadcast would take the editor down with it.
    const doc = new SequenceDoc('a');
    doc.insert(0, 'abc');
    expect(() => selectionToRefs(doc, { anchor: 99, head: -4 })).not.toThrow();
    expect(refsToSelection(doc, selectionToRefs(doc, { anchor: 99, head: -4 }))).toEqual({
      anchor: 3,
      head: 0,
    });
  });

  it('places a cursor correctly whatever either side has typed since', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 4 }), { maxLength: 8 }),
        fc.nat({ max: 50 }),
        fc.array(fc.string({ minLength: 1, maxLength: 4 }), { maxLength: 8 }),
        (before, at, after) => {
          const alice = new SequenceDoc('alice');
          const bob = new SequenceDoc('bob');
          for (const word of before) bob.applyUpdate(alice.insert(alice.length, word));

          const position = alice.length === 0 ? 0 : at % (alice.length + 1);
          // The character the caret sits after — what the anchor must still find later.
          const marker = alice.idAt(position);
          const refs = selectionToRefs(alice, { anchor: position, head: position });

          for (const word of after) bob.applyUpdate(alice.insert(0, word));

          const resolved = refsToSelection(bob, refs);
          expect(resolved).not.toBeNull();
          expect(resolved?.anchor).toBe(bob.indexOf(marker, -1));
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('resolvePeers', () => {
  it('resolves every peer it can place', () => {
    const alice = new SequenceDoc('alice');
    const bob = new SequenceDoc('bob');
    bob.applyUpdate(alice.insert(0, 'shared text'));

    const peers = resolvePeers(bob, { alice: awareness(alice, 4, 'Alice') });
    expect(peers).toEqual([
      { clientId: 'alice', name: 'Alice', color: '#ff8800', selection: { anchor: 4, head: 4 } },
    ]);
  });

  it('drops a peer whose anchor is unknown rather than misplacing them', () => {
    const alice = new SequenceDoc('alice');
    alice.insert(0, 'unseen');
    expect(resolvePeers(new SequenceDoc('bob'), { alice: awareness(alice, 3) })).toEqual([]);
  });

  it('drops a peer with no cursor at all', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'text');
    const idle: AwarenessState = { user: { name: 'Idle', color: '#000000' }, cursor: null };
    expect(resolvePeers(doc, { idle })).toEqual([]);
  });

  it('orders peers stably, so decorations do not flicker', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'text');
    const peers = { zoe: awareness(doc, 1, 'Zoe'), amy: awareness(doc, 2, 'Amy') };
    expect(resolvePeers(doc, peers).map((p) => p.clientId)).toEqual(['amy', 'zoe']);
  });
});

describe('colorFor', () => {
  it('gives the same name the same colour every time', () => {
    // Across reloads and across everyone else's screens.
    expect(colorFor('alice')).toBe(colorFor('alice'));
    expect(colorFor('alice')).not.toBe(colorFor('bob'));
  });

  it('always produces a colour the awareness schema accepts', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (seed) => {
        expect(colorFor(seed)).toMatch(/^#[0-9a-f]{6}$/);
      }),
      { numRuns: 1000 },
    );
  });
});
