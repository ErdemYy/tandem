import { describe, expect, it } from 'vitest';

import { compareOpId, STATE_FORMAT_VERSION } from './index.js';

describe('@tandem/crdt scaffolding', () => {
  it('exposes a snapshot format version', () => {
    expect(STATE_FORMAT_VERSION).toBe(0);
  });

  it('orders operation ids by client then seq', () => {
    expect(compareOpId({ client: 'a', seq: 1 }, { client: 'b', seq: 0 })).toBeLessThan(0);
    expect(compareOpId({ client: 'a', seq: 2 }, { client: 'a', seq: 1 })).toBeGreaterThan(0);
    expect(compareOpId({ client: 'a', seq: 1 }, { client: 'a', seq: 1 })).toBe(0);
  });
});
