# Tandem

A real-time collaborative text editor built on a sequence CRDT written from scratch —
no Yjs, no Automerge in the core. Multiple people edit the same document at the same
time, keep working offline, and every replica converges on the same text.

> **Status: Phase 6 of 7.** The editor works offline, shows where everyone else's
> cursor is, keeps a version history, and runs as three instances behind a load balancer
> with metrics and structured logs. The CRDT has been optimised twice and measured
> against Yjs on real editing traces. What is left is hardening and presentation. The
> full roadmap is in [`docs/PROJECT_PLAN.md`](docs/PROJECT_PLAN.md).

## Why this exists

Conflict-free replicated data types are easy to describe and hard to get right. This
project builds one properly: an RGA-based sequence CRDT verified with property-based
tests and a deterministic, seeded network simulator, then measured honestly against Yjs
on real editing traces.

Where that stands today: 100,000 runs per property, 20,500 simulator seeds with 20%
message loss, reordering, duplication and replicas dropping offline — no divergence.
See [`packages/crdt`](packages/crdt) and [`packages/sim`](packages/sim).

It is also measured. Replaying real editing traces, the optimised implementation is
between parity and five times faster than Yjs on time, within 3× on snapshot size, and
**five to eleven times worse on memory** — which is written down in
[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) rather than left out.

## Quick start

Requires **Node 22+**, **pnpm 12+**, and **Docker Desktop** for the backing services.

```bash
pnpm install
cp .env.example .env
docker compose up -d postgres redis
pnpm dev
```

`pnpm dev` starts the Fastify server on <http://localhost:3001> and the Vite client on
<http://localhost:5173>. Open the client, create an account, and start a document.
Migrations run automatically when the server starts.

Postgres must be running for `pnpm test` as well: the integration tests create their own
throwaway databases and drop them afterwards.

## Commands

| Command                             | What it does                                          |
| ----------------------------------- | ----------------------------------------------------- |
| `pnpm dev`                          | Server and web client in watch mode                   |
| `pnpm test`                         | Unit and property tests (Vitest)                      |
| `pnpm test:e2e`                     | End-to-end tests (Playwright, from Phase 2)           |
| `pnpm typecheck`                    | Type-check every package                              |
| `pnpm lint`                         | ESLint, including the `packages/crdt` isolation rules |
| `pnpm format` / `pnpm format:check` | Prettier                                              |
| `pnpm build`                        | Build every package                                   |
| `pnpm bench`                        | CRDT benchmarks (from Phase 6)                        |

## Workspace layout

```
apps/
  server/     Fastify HTTP + WebSocket server
  web/        React + Vite + CodeMirror client
packages/
  crdt/       The sequence CRDT. Zero dependencies, no Node or DOM APIs.
  protocol/   Message types and zod schemas shared by client and server
  sim/        Deterministic, seeded network simulator and fuzz harness
bench/        CRDT benchmarks, including the Yjs comparison
deploy/       Compose stack, Dockerfiles, Caddy, Prometheus and Grafana
docs/
  PROJECT_PLAN.md   The full seven-phase plan
  BENCHMARKS.md     Measured results, including the unflattering ones
  adr/              Architecture Decision Records
```

`packages/crdt` is deliberately the most constrained package in the repository: zero
runtime dependencies and no platform-specific APIs, so the exact same code runs in the
browser and on the server. ESLint enforces this, and the rules are covered by CI.

## Roadmap

| Phase | Subject                                               | Status  |
| ----- | ----------------------------------------------------- | ------- |
| 0     | Repository skeleton, CI, dev environment              | ✅ done |
| 1     | CRDT core (v0) plus test and simulator infrastructure | ✅ done |
| 2     | Protocol, minimal server, editor, first live sync     | ✅ done |
| 3     | Auth, documents, authorization, Postgres persistence  | ✅ done |
| 4     | Offline, presence, version history, undo              | ✅ done |
| 5     | Horizontal scaling, observability, deployment         | ✅ done |
| 6     | Performance (v1/v2), benchmarks, load testing         | ✅ done |
| 7     | Hardening, documentation, demo                        | next    |

## Running the whole stack

Three server instances behind Caddy, with Postgres, Redis, Prometheus and Grafana:

```bash
docker compose -f deploy/compose.yml up --build
```

The client is then on <http://localhost> and Grafana on <http://localhost:3000>.
Three instances is not decoration: each one holds its own in-memory replica of every
document it serves, so a single server would never exercise the cluster bus or the
anti-entropy sweep that repairs what the bus drops. See
[ADR-0007](docs/adr/0007-cluster-bus-and-anti-entropy.md).

The end-to-end suite can be pointed at that stack instead of the dev servers, which is
how the cluster is actually verified:

```bash
E2E_BASE_URL=http://localhost pnpm test:e2e
```

## Benchmarks and load tests

```bash
pnpm bench            # CRDT against Yjs on real editing traces
```

Traces are downloaded on first use. The load tests need the compose stack running and
are described in [`deploy/k6/README.md`](deploy/k6/README.md); results from both are in
[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

## License

MIT — see [LICENSE](LICENSE).
