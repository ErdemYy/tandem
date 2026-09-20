/**
 * @tandem/sim — deterministic network simulator for CRDT fuzzing.
 *
 * Phase 1 builds the real thing: message delay, reordering, loss with retransmit,
 * and replicas dropping off and rejoining — all driven from a single seed so that
 * any failure can be replayed exactly and pinned as a regression test.
 *
 * The seeded PRNG below is the one piece that must exist from day one, because
 * "reproducible from a seed" is what makes the whole fuzzing strategy worth doing.
 */

/**
 * mulberry32 — a small, fast, seedable PRNG.
 *
 * Deliberately not `Math.random`: a fuzz failure is only useful if the seed that
 * produced it replays the exact same run on another machine.
 */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
