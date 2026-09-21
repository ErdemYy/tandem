import { SequenceDoc } from '@tandem/crdt';
import { ChangeSet, EditorState } from '@codemirror/state';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { applyChangeSet, patchesToChanges } from './changes.js';

/**
 * The editor binding, tested without an editor.
 *
 * `EditorState` and `ChangeSet` are pure data structures — no DOM required — so the
 * only interesting part of the binding, the index arithmetic, can be tested directly.
 * A failure here names the off-by-one; the same bug found through a browser test names
 * "the two tabs showed different text".
 */

/** Applies a transaction to a state and mirrors it into the CRDT. Returns both. */
function edit(state: EditorState, doc: SequenceDoc, changes: ChangeSet): EditorState {
  applyChangeSet(doc, changes);
  return state.update({ changes }).state;
}

function stateOf(text: string): EditorState {
  return EditorState.create({ doc: text });
}

describe('local editor changes → CRDT', () => {
  it('mirrors a simple insertion', () => {
    const state = stateOf('');
    const doc = new SequenceDoc('a');
    const next = edit(state, doc, ChangeSet.of({ from: 0, insert: 'hello' }, 0));

    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('hello');
  });

  it('mirrors a replacement as a delete followed by an insert', () => {
    const state = stateOf('hello world');
    const doc = new SequenceDoc('a');
    doc.insert(0, 'hello world');

    const next = edit(state, doc, ChangeSet.of({ from: 6, to: 11, insert: 'there' }, 11));

    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('hello there');
  });

  it('accounts for the shift when one transaction carries several changes', () => {
    // This is the case the offset exists for. Without it the second change lands in the
    // wrong place, and it only shows up once a transaction touches two spots at once —
    // which is exactly what a multi-cursor edit or a find-and-replace does.
    const state = stateOf('one two three');
    const doc = new SequenceDoc('a');
    doc.insert(0, 'one two three');

    const changes = ChangeSet.of(
      [
        { from: 0, to: 3, insert: 'ONE!' },
        { from: 8, to: 13, insert: 'THREE' },
      ],
      13,
    );
    const next = edit(state, doc, changes);

    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('ONE! two THREE');
  });

  it('handles a multi-line paste', () => {
    const state = stateOf('start\nend');
    const doc = new SequenceDoc('a');
    doc.insert(0, 'start\nend');

    const next = edit(state, doc, ChangeSet.of({ from: 6, insert: 'middle\nmore\n' }, 9));

    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('start\nmiddle\nmore\nend');
  });

  it('handles emoji as the two code units they are', () => {
    const state = stateOf('');
    const doc = new SequenceDoc('a');
    let next = edit(state, doc, ChangeSet.of({ from: 0, insert: 'a😀b' }, 0));
    expect(doc.toString()).toBe(next.doc.toString());
    expect(next.doc.length).toBe(4);

    // Deleting the emoji means deleting two code units, which is how CodeMirror
    // reports it too.
    next = edit(next, doc, ChangeSet.of({ from: 1, to: 3 }, 4));
    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('ab');
  });

  it('handles a composition replacing what it had already inserted', () => {
    // What an IME produces: provisional text, then a replacement of that exact range.
    const state = stateOf('say ');
    const doc = new SequenceDoc('a');
    doc.insert(0, 'say ');

    let next = edit(state, doc, ChangeSet.of({ from: 4, insert: 'ni' }, 4));
    next = edit(next, doc, ChangeSet.of({ from: 4, to: 6, insert: 'に' }, 6));
    next = edit(next, doc, ChangeSet.of({ from: 5, insert: 'ho' }, 5));
    next = edit(next, doc, ChangeSet.of({ from: 5, to: 7, insert: 'ほん' }, 7));

    expect(doc.toString()).toBe(next.doc.toString());
    expect(doc.toString()).toBe('say にほん');
  });

  it('ignores a transaction that changes nothing', () => {
    const doc = new SequenceDoc('a');
    doc.insert(0, 'abc');
    expect(applyChangeSet(doc, ChangeSet.empty(3))).toEqual([]);
  });
});

describe('CRDT patches → editor changes', () => {
  it('applies a single insert', () => {
    const changes = patchesToChanges([{ type: 'insert', index: 0, text: 'hi' }], 0);
    expect(changes.apply(stateOf('').doc).toString()).toBe('hi');
  });

  it('applies patches in sequence, not in parallel', () => {
    // Each patch index is valid only after the previous one has landed. Treating them
    // as positions in the original document would put the second insert in the wrong
    // place — and it would still look almost right, which is the dangerous kind of bug.
    const changes = patchesToChanges(
      [
        { type: 'insert', index: 0, text: 'abc' },
        { type: 'insert', index: 3, text: 'def' },
      ],
      0,
    );
    expect(changes.apply(stateOf('').doc).toString()).toBe('abcdef');
  });

  it('applies patches that arrive out of index order', () => {
    // Inserts are emitted as operations integrate, and integration follows causality
    // rather than position, so a later patch can name an earlier index.
    const changes = patchesToChanges(
      [
        { type: 'insert', index: 3, text: 'X' },
        { type: 'insert', index: 0, text: 'Y' },
      ],
      5,
    );
    expect(changes.apply(stateOf('abcde').doc).toString()).toBe('YabcXde');
  });

  it('applies a mix of inserts and deletes', () => {
    const changes = patchesToChanges(
      [
        { type: 'delete', index: 1, length: 2 },
        { type: 'insert', index: 1, text: 'XY' },
      ],
      5,
    );
    expect(changes.apply(stateOf('abcde').doc).toString()).toBe('aXYde');
  });
});

describe('round trip', () => {
  it('keeps the editor and the CRDT identical through any sequence of edits', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            at: fc.nat({ max: 200 }),
            remove: fc.nat({ max: 5 }),
            insert: fc.string({ maxLength: 6 }),
          }),
          { maxLength: 40 },
        ),
        (edits) => {
          let state = stateOf('');
          const doc = new SequenceDoc('a');

          for (const step of edits) {
            const length = state.doc.length;
            const from = length === 0 ? 0 : step.at % length;
            const to = Math.min(length, from + step.remove);
            state = edit(state, doc, ChangeSet.of({ from, to, insert: step.insert }, length));
            // Checked every step: a divergence caught late is a divergence whose cause
            // is already buried under thirty more edits.
            expect(doc.toString()).toBe(state.doc.toString());
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('a remote replica applying the patches sees the same document', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            at: fc.nat({ max: 200 }),
            remove: fc.nat({ max: 5 }),
            insert: fc.string({ maxLength: 6 }),
          }),
          { maxLength: 30 },
        ),
        (edits) => {
          let state = stateOf('');
          const local = new SequenceDoc('a');
          const remote = new SequenceDoc('b');
          let remoteState = stateOf('');

          for (const step of edits) {
            const length = state.doc.length;
            const from = length === 0 ? 0 : step.at % length;
            const to = Math.min(length, from + step.remove);
            const changes = ChangeSet.of({ from, to, insert: step.insert }, length);
            const updates = applyChangeSet(local, changes);
            state = state.update({ changes }).state;

            for (const update of updates) {
              const patches = remote.applyUpdate(update);
              remoteState = remoteState.update({
                changes: patchesToChanges(patches, remoteState.doc.length),
              }).state;
            }
          }

          expect(remote.toString()).toBe(local.toString());
          expect(remoteState.doc.toString()).toBe(local.toString());
        },
      ),
      { numRuns: 500 },
    );
  });
});
