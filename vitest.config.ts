import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Property tests and the network simulator take their workload from the environment:
 * CRDT_FUZZ_RUNS scales fast-check runs, SIM_SEEDS scales simulator seeds. The time
 * limit has to scale with them, or the long profile fails as a timeout and looks like
 * a convergence bug — which is exactly the wrong signal from a fuzzing run.
 */
function workloadScale(): number {
  const factors = [process.env.CRDT_FUZZ_RUNS, process.env.SIM_SEEDS]
    .map((raw) => (raw === undefined ? Number.NaN : Number.parseInt(raw, 10)))
    .filter((value) => Number.isInteger(value) && value > 0)
    .map((value) => value / 1000);
  return Math.max(1, ...factors);
}

export default defineConfig({
  // Point workspace packages at their sources rather than their build output, so tests
  // never depend on a prior `pnpm build` — and so coverage measures the real files.
  resolve: {
    alias: {
      '@tandem/crdt': fileURLToPath(new URL('./packages/crdt/src/index.ts', import.meta.url)),
      '@tandem/protocol': fileURLToPath(
        new URL('./packages/protocol/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['{packages,apps,bench}/*/src/**/*.test.ts'],
    environment: 'node',
    testTimeout: Math.round(60_000 * workloadScale()),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['packages/crdt/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/*.testkit.ts'],
      // The Phase 1 gate from PROJECT_PLAN.md. The CRDT is the one package where a
      // gap in coverage is a gap in the convergence argument.
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
    },
  },
});
