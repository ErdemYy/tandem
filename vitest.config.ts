import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{packages,apps,bench}/*/src/**/*.test.ts'],
    environment: 'node',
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
