# Tandem — Claude Code rules

## Project

Real-time collaborative text editor built on a custom sequence CRDT (RGA-based).
Monorepo: pnpm workspaces. TypeScript everywhere (strict). Full plan: `docs/PROJECT_PLAN.md`.

## Commands

- `pnpm install` install deps
- `pnpm dev` run server + web in watch mode
- `pnpm test` unit, property and integration tests (vitest; needs Postgres running)
- `pnpm test:e2e` Playwright end-to-end tests (needs `pnpm exec playwright install chromium` once).
  The v1 suite was removed in Tur 3e-2; the workspace-flow suite is a follow-up.
- `pnpm lint` / `pnpm typecheck` / `pnpm format` / `pnpm format:check`
- `pnpm routing:test` self-test for the task classifier in `.claude/hooks/`
- `pnpm build` build every package
- `pnpm bench` CRDT benchmarks against Yjs on real editing traces (`bench/`). Traces are
  downloaded on first use into `bench/traces/`, which is git-ignored.
- `docker compose up -d postgres redis` local backing services
- `docker compose -f deploy/compose.yml up --build` the full stack: three server
  instances behind Caddy, plus Prometheus and Grafana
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
- Performance claims must be backed by a reproducible benchmark in `bench/`, and the
  result goes in `docs/BENCHMARKS.md` as measured — including when it is unflattering.
- `packages/crdt` has three implementations: `reference/` (v0) is the slow, obviously
  correct one, and `v1/` and `v2/` are optimisations of it. Any change to an optimised
  version must still pass `optimised.testkit.ts`, which drives it and v0 through the same
  script and requires identical output. Never "fix" a divergence by changing v0.
- Ask before changing the CRDT algorithm, the wire protocol, or the DB schema after Phase 3.
- Frontend work — any new page, dialog, panel or visible component in `apps/web` —
  starts by reading `docs/design-refs/README.md` and the one reference file it names
  for that surface. Pull palette/typography tokens from the reference into CSS
  variables in `apps/web/src/styles.css`; do not hard-code hex values in components.

## Model routing

Every request is classified by `.claude/hooks/classify-task.mjs` (a UserPromptSubmit
hook) as **BASİT**, **ORTA** or **KARMAŞIK**, and the result arrives as context before
the reply. State the level and what you chose to do with it, in one line, before starting.

| Level    | Work                                                          | Where it runs                |
| -------- | ------------------------------------------------------------- | ---------------------------- |
| BASİT    | typo, rename, wording, styling, a comment, a log line         | `simple-task` agent (Haiku)  |
| ORTA     | a component, an endpoint, a query, test coverage, a bug fix   | `medium-task` agent (Sonnet) |
| KARMAŞIK | CRDT, protocol, schema, auth, cluster, refactors, hard debugs | this session, high effort    |

Delegate to the agent **only when the task is self-contained** — when it can be stated in
full in the prompt you write, and needs nothing from the conversation so far. A subagent
starts cold, and re-deriving this repository's context costs more than a cheaper model
saves. When the work depends on what has already been established here, do it in the
session and keep the effort proportionate to the level instead.

A classification is a default, not an instruction. Override it when the request is
plainly something else, and say that you did. Never route CRDT, protocol, schema, auth
or cluster work to a cheaper model, whatever the classifier said.

The session's own model cannot be changed from inside it — the app refuses to let a
session re-price its own turns. Only the model picker does that.

## Quality gates (CI must pass)

- typecheck, lint, format check
- unit + property tests; `packages/crdt` coverage >= 90% lines (enforced from Phase 1)
- build of all packages and Docker images
