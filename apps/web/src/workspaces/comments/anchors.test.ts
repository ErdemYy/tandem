import { SequenceDoc } from '@tandem/crdt';
import { describe, expect, it } from 'vitest';

import type { WorkspaceComment } from '../../api/client.js';
import { anchorForSelection, placeComments, resolveAnchor } from './anchors.js';

/**
 * Comment anchoring.
 *
 * The property that matters: a comment keeps its words while other people edit around
 * it. Offsets cannot do that, which is the entire reason comments are attached to CRDT
 * identities, so these tests mostly consist of editing elsewhere and checking that the
 * highlighted range still covers the same characters.
 */

function comment(anchor: WorkspaceComment['anchor'], quoted: string): WorkspaceComment {
  return {
    id: 'c1',
    fileId: 'file-a',
    body: 'a note',
    anchor,
    quoted,
    createdAt: new Date().toISOString(),
    resolved: false,
    authorId: 'u1',
    authorName: 'Someone',
  };
}

/** The text a range covers, which is what the highlight will actually draw over. */
function covered(doc: SequenceDoc, range: { from: number; to: number } | null): string | null {
  return range === null ? null : doc.toString().slice(range.from, range.to);
}

describe('comment anchors', () => {
  it('covers exactly the selected words', () => {
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');

    const anchor = anchorForSelection(doc, 4, 9)!;
    expect(covered(doc, resolveAnchor(doc, anchor))).toBe('quick');
  });

  it('keeps its words when text is inserted before them', () => {
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');
    const anchor = anchorForSelection(doc, 4, 9)!;

    doc.insert(0, 'well, ');

    expect(covered(doc, resolveAnchor(doc, anchor))).toBe('quick');
  });

  it('keeps its words when text is deleted before them', () => {
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');
    const anchor = anchorForSelection(doc, 10, 15)!;
    expect(covered(doc, resolveAnchor(doc, anchor))).toBe('brown');

    doc.delete(0, 4);

    expect(covered(doc, resolveAnchor(doc, anchor))).toBe('brown');
  });

  it('does not swallow text typed at its edges', () => {
    // Anchored to the characters inside the selection rather than the gaps either side,
    // so a word typed against the boundary belongs to whoever typed it.
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');
    const anchor = anchorForSelection(doc, 4, 9)!;

    doc.insert(9, 'est');

    expect(covered(doc, resolveAnchor(doc, anchor))).toBe('quick');
  });

  it('goes outdated when its words are deleted', () => {
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');
    const anchor = anchorForSelection(doc, 4, 9)!;

    doc.delete(4, 6);

    expect(resolveAnchor(doc, anchor)).toBeNull();
  });

  it('stays outdated once the deleted words have been collected', () => {
    // The permanent version of the case above. After collection the characters are gone
    // for good, `indexOf` cannot answer, and the comment lives on its quote.
    const doc = new SequenceDoc('A');
    doc.insert(0, 'the quick brown fox');
    const anchor = anchorForSelection(doc, 4, 9)!;
    doc.delete(4, 6);
    doc.collect(doc.versionVector());

    const placed = placeComments(doc, [comment(anchor, 'quick')]);

    expect(placed[0]?.range).toBeNull();
    expect(placed[0]?.comment.quoted).toBe('quick');
  });

  it('survives a concurrent edit from another replica', () => {
    const a = new SequenceDoc('A');
    const b = new SequenceDoc('B');
    b.applyUpdate(a.insert(0, 'the quick brown fox'));

    const anchor = anchorForSelection(a, 10, 15)!;
    a.applyUpdate(b.insert(0, 'so, '));

    expect(covered(a, resolveAnchor(a, anchor))).toBe('brown');
  });

  it('refuses to anchor an empty or backwards selection', () => {
    const doc = new SequenceDoc('A');
    doc.insert(0, 'hello');

    expect(anchorForSelection(doc, 3, 3)).toBeNull();
    expect(anchorForSelection(doc, 4, 2)).toBeNull();
    expect(anchorForSelection(doc, 0, 99)).toBeNull();
  });
});
