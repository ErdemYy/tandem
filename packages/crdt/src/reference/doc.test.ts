import { describe, expect, it } from 'vitest';

import { Doc } from './doc.js';

describe('Doc — local editing', () => {
  it('starts empty', () => {
    const doc = new Doc('A');
    expect(doc.toString()).toBe('');
    expect(doc.length).toBe(0);
  });

  it('inserts at the start, middle and end', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    doc.insert(5, ' world');
    doc.insert(0, '> ');
    doc.insert(7, ',');
    expect(doc.toString()).toBe('> hello, world');
    expect(doc.length).toBe(14);
  });

  it('deletes a range', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello world');
    doc.delete(5, 6);
    expect(doc.toString()).toBe('hello');
  });

  it('treats an empty insert and a zero-length delete as no-ops', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    expect(doc.insert(1, '')).toEqual({ inserts: [], deletes: [] });
    expect(doc.delete(1, 0)).toEqual({ inserts: [], deletes: [] });
    expect(doc.toString()).toBe('abc');
  });

  it('rejects out-of-range positions rather than clamping them', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    expect(() => doc.insert(4, 'x')).toThrow(RangeError);
    expect(() => doc.insert(-1, 'x')).toThrow(RangeError);
    expect(() => doc.delete(2, 2)).toThrow(RangeError);
    expect(() => doc.delete(-1, 1)).toThrow(RangeError);
  });

  it('keeps a surrogate pair together, so an emoji is never split by its own insert', () => {
    const doc = new Doc('A');
    doc.insert(0, 'a😀b');
    // One emoji is two UTF-16 code units, and therefore two CRDT elements.
    expect(doc.length).toBe(4);
    expect(doc.toString()).toBe('a😀b');
    doc.delete(1, 2);
    expect(doc.toString()).toBe('ab');
  });

  it('does not consume a seq for deletes', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    doc.delete(0, 3);
    const update = doc.insert(0, 'd');
    // Three characters used seqs 0..2; the delete used none, so the next insert is 3.
    expect(update.inserts[0]?.id).toEqual({ client: 'A', seq: 3 });
  });

  it('reports the version vector as the next expected seq', () => {
    const doc = new Doc('A');
    expect(doc.versionVector()).toEqual({});
    doc.insert(0, 'abc');
    expect(doc.versionVector()).toEqual({ A: 3 });
  });
});

describe('Doc — cursor anchoring', () => {
  it('maps a cursor position to the character on its left', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    expect(doc.idAt(0)).toBeNull();
    expect(doc.idAt(1)).toEqual({ client: 'A', seq: 0 });
    expect(doc.idAt(3)).toEqual({ client: 'A', seq: 2 });
  });

  it('maps an anchor back to an index, on either side of the character', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    const b = doc.idAt(2);
    expect(doc.indexOf(b, -1)).toBe(2);
    expect(doc.indexOf(b, 1)).toBe(1);
    expect(doc.indexOf(null, -1)).toBe(0);
  });

  it('keeps a cursor still when text is inserted after it', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    const anchor = doc.idAt(2); // cursor between 'e' and 'l'
    doc.insert(5, ' world');
    expect(doc.indexOf(anchor, -1)).toBe(2);
  });

  it('moves a cursor along when text is inserted before it', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    const anchor = doc.idAt(2);
    doc.insert(0, '>>> ');
    expect(doc.indexOf(anchor, -1)).toBe(6);
  });

  it('collapses a cursor onto the gap when its anchor is deleted', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abcdef');
    const anchor = doc.idAt(4); // after 'd'
    doc.delete(3, 1); // delete 'd'
    expect(doc.toString()).toBe('abcef');
    expect(doc.indexOf(anchor, -1)).toBe(3);
    expect(doc.indexOf(anchor, 1)).toBe(3);
  });

  it('reports an unknown anchor as -1 rather than guessing a position', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abc');
    // A peer that is ahead of us can send an anchor we have never seen. Returning 0
    // would silently park their cursor at the start of the document.
    expect(doc.indexOf({ client: 'Z', seq: 9 }, -1)).toBe(-1);
  });
});

describe('Doc — remote updates and patches', () => {
  it('applies a remote insert and reports it as a patch', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const update = a.insert(0, 'hello');

    const patches = b.applyUpdate(update);

    expect(b.toString()).toBe('hello');
    expect(patches).toEqual([{ type: 'insert', index: 0, text: 'hello' }]);
  });

  it('applies a remote delete and reports it as a patch', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'hello world'));

    const patches = b.applyUpdate(a.delete(5, 6));

    expect(b.toString()).toBe('hello');
    expect(patches).toEqual([{ type: 'delete', index: 5, length: 6 }]);
  });

  it('produces no patch for a character that arrives already deleted', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const insert = a.insert(0, 'gone');
    const remove = a.delete(0, 4);

    // b learns about the insert and the delete in the same batch.
    const patches = b.applyUpdate({
      inserts: insert.inserts,
      deletes: remove.deletes,
    });

    expect(b.toString()).toBe('');
    expect(patches).toEqual([]);
  });

  it('coalesces adjacent patches instead of emitting one per character', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'abcdef'));

    const patches = b.applyUpdate(a.delete(1, 3));

    expect(patches).toHaveLength(1);
    expect(patches[0]).toEqual({ type: 'delete', index: 1, length: 3 });
  });

  it('ignores a delete for a character it has never seen, then honours it on arrival', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    const insert = a.insert(0, 'abc');
    const remove = a.delete(1, 1);

    // The delete arrives first — it must not be buffered, just recorded.
    expect(b.applyUpdate({ inserts: [], deletes: remove.deletes })).toEqual([]);
    const patches = b.applyUpdate({ inserts: insert.inserts, deletes: [] });

    expect(b.toString()).toBe('ac');
    // 'b' is born deleted and produces no patch, so the two surviving characters
    // coalesce into a single insert.
    expect(patches).toEqual([{ type: 'insert', index: 0, text: 'ac' }]);
  });
});

describe('Doc — updateSince', () => {
  it('sends everything to a replica that knows nothing', () => {
    const a = new Doc('A');
    a.insert(0, 'hello');
    const b = new Doc('B');

    b.applyUpdate(a.updateSince(b.versionVector()));

    expect(b.toString()).toBe('hello');
  });

  it('sends only what the other side is missing', () => {
    const a = new Doc('A');
    const b = new Doc('B');
    b.applyUpdate(a.insert(0, 'hello'));
    a.insert(5, ' world');

    const update = a.updateSince(b.versionVector());

    expect(update.inserts.flatMap((op) => [...op.value]).join('')).toBe(' world');
  });

  it('always sends the complete delete set, because the version vector cannot track it', () => {
    const a = new Doc('A');
    a.insert(0, 'hello');
    a.delete(0, 1);
    const b = new Doc('B');
    b.applyUpdate(a.updateSince({}));

    // b is fully caught up, yet a still has to send its deletes.
    const update = a.updateSince(b.versionVector());
    expect(update.inserts).toEqual([]);
    expect(update.deletes).toEqual([{ client: 'A', seq: 0, len: 1 }]);
  });

  it('merges adjacent delete ranges', () => {
    const doc = new Doc('A');
    doc.insert(0, 'abcdef');
    doc.delete(1, 2);
    doc.delete(1, 2); // now removes what were originally characters 3 and 4

    expect(doc.updateSince({}).deletes).toEqual([{ client: 'A', seq: 1, len: 4 }]);
  });
});
