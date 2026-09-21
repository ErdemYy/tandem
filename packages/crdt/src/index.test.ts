import { describe, expect, it } from 'vitest';

import { Doc, STATE_FORMAT_BINARY, STATE_FORMAT_JSON } from './index.js';

describe('@tandem/crdt public surface', () => {
  it('exports a usable Doc', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    expect(doc.toString()).toBe('hello');
  });

  it('exposes both snapshot format numbers', () => {
    // Snapshots live in Postgres and in IndexedDB, written by one release and read by
    // the next. The reader tells the formats apart by these; a change to either value
    // would make old data unreadable, so they are pinned here rather than assumed.
    expect(STATE_FORMAT_JSON).toBe(0);
    expect(STATE_FORMAT_BINARY).toBe(1);
  });

  it('reads back what it writes', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello world');
    doc.delete(5, 6);

    const restored = Doc.decodeState(doc.encodeState(), 'B');
    expect(restored.toString()).toBe('hello');
  });
});
