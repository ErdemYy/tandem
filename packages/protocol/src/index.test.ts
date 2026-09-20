import { describe, expect, it } from 'vitest';

import { LIMITS, PROTOCOL_VERSION } from './index.js';

describe('@tandem/protocol scaffolding', () => {
  it('pins a protocol version for the join handshake', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('keeps a single insert smaller than a whole message', () => {
    expect(LIMITS.maxInsertLength).toBeLessThan(LIMITS.maxMessageBytes);
  });
});
