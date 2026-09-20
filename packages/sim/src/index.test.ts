import { describe, expect, it } from 'vitest';

import { createRng } from './index.js';

describe('@tandem/sim scaffolding', () => {
  it('replays the same sequence for the same seed', () => {
    const a = createRng(42);
    const b = createRng(42);
    const left = Array.from({ length: 16 }, () => a());
    const right = Array.from({ length: 16 }, () => b());
    expect(left).toEqual(right);
  });

  it('produces different sequences for different seeds', () => {
    const a = createRng(1);
    const b = createRng(2);
    expect(a()).not.toBe(b());
  });

  it('stays inside [0, 1)', () => {
    const rng = createRng(7);
    for (let i = 0; i < 1000; i += 1) {
      const value = rng();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
