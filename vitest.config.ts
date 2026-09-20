import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{packages,apps,bench}/*/src/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['packages/crdt/src/**/*.ts'],
      exclude: ['**/*.test.ts'],
      // The plan's Phase 1 gate. Kept at 0 until there is real CRDT code to cover;
      // raising it is part of the Phase 1 Definition of Done.
      thresholds: { lines: 0, functions: 0, branches: 0, statements: 0 },
    },
  },
});
