import { describe, expect, it } from 'vitest';

import { Doc, STATE_FORMAT_VERSION } from './index.js';

describe('@tandem/crdt public surface', () => {
  it('exports a usable Doc', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    expect(doc.toString()).toBe('hello');
  });

  it('exposes the snapshot format version', () => {
    // Phase 3 stores snapshots in Postgres and Phase 6 replaces JSON with a binary
    // format; the reader needs this to tell the two apart.
    expect(STATE_FORMAT_VERSION).toBe(0);
  });
});
