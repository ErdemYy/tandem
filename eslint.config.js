import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** Node built-ins that `@tandem/crdt` must never reach for: it runs in the browser too. */
const NODE_BUILTINS = [
  'assert',
  'buffer',
  'child_process',
  'crypto',
  'fs',
  'http',
  'https',
  'net',
  'os',
  'path',
  'process',
  'stream',
  'url',
  'util',
  'worker_threads',
  'zlib',
];

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', '**/playwright-report/**'],
  },

  js.configs.recommended,

  // Typed linting for everything under src/. The project used here is
  // tsconfig.check.json, which — unlike the build configs — also covers tests.
  {
    files: ['**/src/**/*.ts', '**/src/**/*.tsx'],
    extends: [tseslint.configs.recommendedTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.check.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // A dropped promise on the write path silently loses a user's edit.
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },

  // The CRDT package is the one piece of code that has to run unchanged in both
  // the browser and Node. Nothing platform-specific may leak into it, and it must
  // stay dependency-free — both are load-bearing for the benchmarks in Phase 6.
  {
    files: ['packages/crdt/src/**/*.ts'],
    ignores: ['packages/crdt/src/**/*.test.ts', 'packages/crdt/src/**/*.testkit.ts'],
    languageOptions: {
      globals: {}, // neither Node nor browser globals are in scope
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: '@tandem/crdt must run in the browser: no Node built-ins.',
            },
            {
              // Anything that does not start with a dot is a package, and this package
              // has none. A glob would also catch '../types.js'; a regex draws the line
              // exactly where it belongs.
              regex: '^[^.]',
              message: '@tandem/crdt has zero dependencies: only relative imports are allowed.',
              allowTypeImports: false,
            },
          ],
          paths: NODE_BUILTINS.map((name) => ({
            name,
            message: '@tandem/crdt must run in the browser: no Node built-ins.',
          })),
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'No Node globals in @tandem/crdt.' },
        { name: 'Buffer', message: 'No Node globals in @tandem/crdt.' },
        { name: 'window', message: 'No DOM globals in @tandem/crdt.' },
        { name: 'document', message: 'No DOM globals in @tandem/crdt.' },
      ],
    },
  },

  {
    files: ['apps/server/src/**/*.ts', 'bench/src/**/*.ts', 'scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },

  {
    files: ['apps/web/src/**/*.ts', 'apps/web/src/**/*.tsx'],
    languageOptions: { globals: globals.browser },
  },

  {
    files: ['**/*.test.ts', '**/*.test.tsx', '**/*.testkit.ts'],
    languageOptions: { globals: globals.node },
  },

  // Config files and plain scripts: no type information available, so keep the
  // untyped rule set rather than pretending otherwise.
  {
    // The k6 load scripts. They run inside k6's own runtime, which supplies these two
    // globals and resolves the `k6/...` imports itself, so they are declared rather than
    // the whole directory being excluded — they are real code and deserve the linter.
    files: ['deploy/k6/**/*.js'],
    languageOptions: {
      globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly', console: 'readonly' },
    },
  },
  {
    files: [
      '*.js',
      '*.mjs',
      'scripts/**/*.mjs',
      // The task classifier is a real program that runs on every request, so it is
      // linted like one rather than hidden behind an ignore.
      '.claude/hooks/*.mjs',
      '*.config.ts',
      'apps/web/vite.config.ts',
    ],
    // `base` supplies the TypeScript parser without any rules; `disableTypeChecked`
    // switches off the rules that need type information, which is not available here.
    extends: [tseslint.configs.base, tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  prettier,
);
