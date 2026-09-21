# Tandem — Claude Code rules

## Project

Real-time collaborative text editor built on a custom sequence CRDT (RGA-based).
Monorepo: pnpm workspaces. TypeScript everywhere (strict). Full plan: `docs/PROJECT_PLAN.md`.

## Commands

- `pnpm install` install deps
- `pnpm dev` run server + web in watch mode
- `pnpm test` unit, property and integration tests (vitest; needs Postgres running)
- `pnpm test:e2e` Playwright end-to-end tests (needs `pnpm exec playwright install chromium` once)
- `pnpm lint` / `pnpm typecheck` / `pnpm format` / `pnpm format:check`
- `pnpm build` build every package
- `pnpm bench` CRDT benchmarks (`bench/`)
- `docker compose up -d postgres redis` local backing services
- `docker compose -f deploy/compose.yml up --build` the full stack: three server
  instances behind Caddy, plus Prometheus and Grafana
- `E2E_BASE_URL=http://localhost pnpm test:e2e` run the end-to-end suite against that
  stack instead of the dev servers. This is how cluster behaviour is verified; several
  bugs only ever appeared with more than one instance.
- `pnpm --filter @tandem/server db:generate` generate a migration after a schema change

## Environment

- Windows host, PowerShell is the primary shell. Do not assume POSIX paths or tools.
- `docker compose` needs Docker Desktop to be running. If the daemon is unreachable,
  ask the user to start it — never report a Docker step as passing when it did not run.
- From Phase 3, `pnpm test` includes integration tests that need Postgres. They create
  their own throwaway databases and drop them afterwards; they fail loudly rather than
  skipping when the database is unreachable.
- Local configuration lives in `.env` (git-ignored, copied from `.env.example`). The
  server's dev script reads it.
- TypeScript is pinned to 6.0.x on purpose: `typescript-eslint` does not support the
  TypeScript 7 native port yet, and typed linting is a CI gate. See ADR-0003.
- ADR number 0002 is reserved for the CRDT algorithm decision in Phase 1.
- The end-to-end suite needs Postgres too, because the whole stack runs against it.

## Rules

- Language: code, comments, commits, docs are English.
- Work phase by phase from `docs/PROJECT_PLAN.md`. Do not start the next phase before
  the current Definition of Done is green.
- The CRDT package (`packages/crdt`) is test-first: write the failing property/unit
  test, then the implementation.
- `packages/crdt` must have zero runtime dependencies and no Node/DOM-specific APIs
  (it runs in the browser and in Node). ESLint enforces both — do not weaken the rule.
- Never add a dependency without stating why in the commit message. Prefer the
  standard library.
- Every WebSocket message and REST body is validated with zod at the boundary.
- No secrets in the repo. Config via environment variables, documented in `.env.example`.
- Commits: Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `perf:`, `refactor:`,
  `chore:`). Small, focused commits; tests green before each commit.
- Significant design decisions get an ADR in `docs/adr/NNNN-title.md`
  (context, decision, consequences).
- Do not weaken or delete a failing test to make CI pass. If a test is wrong, explain
  why first.
- Performance claims must be backed by a reproducible benchmark in `bench/`.
- Ask before changing the CRDT algorithm, the wire protocol, or the DB schema after Phase 3.

## Quality gates (CI must pass)

- typecheck, lint, format check
- unit + property tests; `packages/crdt` coverage >= 90% lines (enforced from Phase 1)
- build of all packages and Docker images
