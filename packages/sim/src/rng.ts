/**
 * mulberry32 — a small, fast, seedable PRNG.
 *
 * Deliberately not `Math.random`: a fuzz failure is only useful if the seed that
 * produced it replays the exact same run on another machine, months later. Every
 * random decision in the simulator comes from here.
 */
export interface Rng {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [0, bound). */
  int(bound: number): number;
  /** True with probability `p`. */
  chance(p: number): boolean;
  /** A uniformly chosen element. Throws on an empty array. */
  pick<T>(items: readonly T[]): T;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  return {
    next,
    int: (bound) => Math.floor(next() * bound),
    chance: (p) => next() < p,
    pick: (items) => {
      if (items.length === 0) throw new Error('pick() called on an empty array');
      return items[Math.floor(next() * items.length)]!;
    },
  };
}
