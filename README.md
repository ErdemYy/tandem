# Tandem

A real-time collaborative text editor built on a sequence CRDT written from scratch — no
Yjs, no Automerge in the core. Several people edit one document at once, keep working
with the network down, and every replica converges on the same text.

> **Status: complete through Phase 7 of 7.** There is no hosted demo: the deployment
> workflow is written and the stack runs locally under `docker compose`, but no server
> has ever been deployed to, so nothing in this README claims a live URL. Run it in four
> commands below — it takes about five minutes on a clean machine.

## What it does

- **Real-time editing** — several writers per document, merged without a central
  arbiter. Measured at 1,000 concurrent connections across 500 documents.
- **Offline editing** — the whole document lives in the tab. Close the laptop mid-
  sentence, reopen it tomorrow, and the work merges.
- **Presence** — you can see where everyone else's cursor is, anchored to characters
  rather than positions, so a remote edit above your caret does not move it.
- **Version history** — named and automatic snapshots, restorable as an ordinary edit
  that other people simply see happen.
- **Comments** — anchored to the characters rather than to offsets, so a note stays on
  its words while the document is edited around it. Viewers can comment too.
- **Accounts and sharing** — owner, editor and viewer roles, enforced on the socket and
  not only in the UI.
- **Runs as a cluster** — three instances behind a load balancer, Prometheus metrics,
  structured logs, and a repair path for when the message bus drops something.

## Try it

Requires **Node 22+**, **pnpm 12+** and **Docker Desktop**.

```bash
git clone <this repository> && cd tandem
pnpm install
cp .env.example .env
docker compose up -d postgres redis
pnpm dev
```

That takes about a minute from a clean checkout — `pnpm dev` compiles the workspace
libraries before starting the watchers, so there is no separate build step to forget.

The client is on <http://localhost:5173>. Register an account, create a document, then
open the same URL in a second browser (or a private window), register again, and share
the document with the second account from the toolbar. Type in both.

To see it behave like a real deployment — three instances, a load balancer, metrics —
use the compose stack instead:

```bash
docker compose -f deploy/compose.yml up --build
```

That serves the client on <http://localhost> and Grafana on <http://localhost:3000>.
Then take an instance away while you type in two windows and watch nothing break:

```bash
./deploy/chaos.sh kill-instance
```

A walkthrough with a preloaded document is in [`docs/DEMO.md`](docs/DEMO.md).

## How it works

```mermaid
flowchart LR
    subgraph Tab["Browser tab — a full replica"]
        CM[CodeMirror] <--> DOC[("CRDT")]
        DOC --> IDB[(IndexedDB)]
    end
    DOC <-->|WebSocket| LB[Caddy]
    LB --> S1[server-1] & S2[server-2] & S3[server-3]
    S1 & S2 & S3 <--> R{{Redis}}
    S1 & S2 & S3 --> PG[(Postgres)]
    PG -.->|anti-entropy| S1 & S2 & S3
```

Every character is an element with an identity and an **origin** — the character it was
typed after. Elements are ordered by a rule that every replica applies identically, so
there is no central arbiter and no transformation of one edit against another. Deletes
are a separate set of ids, so they can always be applied immediately, even for characters
that have not arrived yet.

The browser tab is a full replica and never waits for the server to show you your own
typing. Each server instance is also a replica of the documents it is serving, which is
what lets it answer a reconnecting client with exactly what it is missing.

Redis carries edits between instances for latency; the Postgres operation log is what
makes them correct, because pub/sub is at-most-once and every room re-reads the log every
five seconds.

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) has the write path, the handshake and the
failure table.

## Is it correct?

That is the question the project is really about, so it is answered with evidence rather
than assertion:

- **Property-based tests** — 100,000 runs per property: convergence, idempotence, causal
  delivery, and an oracle comparison against plain string operations.
- **A deterministic network simulator** — 20,500 seeds with 20% message loss,
  reordering, duplication and replicas dropping offline. No divergence.
- **Differential testing** — the optimised implementation that ships is driven through
  the same randomised scripts as the deliberately-simple reference one, and must produce
  identical output. 200,000 scripts.
- **End-to-end tests** — 22 Playwright specs, including two that kill a server instance
  and stop Redis underneath a live editing session.

## Is it fast?

Replaying real editing traces against Yjs, which is the mature library this does not use:

| trace                      | Tandem   | Yjs      |
| -------------------------- | -------- | -------- |
| automerge-paper (260k ops) | 1,233 ms | 1,181 ms |
| seph-blog1 (138k ops)      | 188 ms   | 456 ms   |
| rustcode (40k ops)         | 317 ms   | 140 ms   |

Between parity and 2.4× faster, except rustcode where it is 2.3× slower. Snapshots are
0.92× to 2.56× Yjs's size. **Memory is four to eleven times worse**, which is the real
weak point and is written up rather than omitted.

Under load, 100 writers in one document propagate at p95 77 ms; 1,000 connections across
500 documents at p95 74 ms. Killing an instance mid-run loses nothing.

Everything, including the measurements that did not flatter the project and one
hypothesis that turned out to be wrong, is in
[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md).

## Design decisions

The interesting ones, with the reasoning and the alternatives that were rejected:

| ADR                                                                      | Decision                                                              |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| [0002](docs/adr/0002-rga-sequence-crdt.md)                               | RGA, one element per UTF-16 code unit, deletes as a separate set      |
| [0004](docs/adr/0004-json-wire-protocol.md)                              | JSON on the wire, and why it is still JSON                            |
| [0005](docs/adr/0005-per-document-operation-counter.md)                  | A per-document counter, because `bigserial` order is not commit order |
| [0006](docs/adr/0006-local-state-instead-of-an-outbox.md)                | Store the replica, not a queue of unsent messages                     |
| [0007](docs/adr/0007-cluster-bus-and-anti-entropy.md)                    | Pub/sub for latency, the operation log for correctness                |
| [0008](docs/adr/0008-a-closing-page-cannot-finish-an-indexeddb-write.md) | A closing page cannot finish an async write                           |
| [0009](docs/adr/0009-performance-targets-from-the-v0-baseline.md)        | Targets set after the first measurement, not before                   |
| [0010](docs/adr/0010-binary-snapshot-format.md)                          | Binary snapshots, and why the strings are WTF-8                       |

Several of these exist because the first attempt was wrong and a test said so. ADR-0005
and ADR-0008 in particular are corrections, and they are written that way.

## Commands

| Command                             | What it does                                          |
| ----------------------------------- | ----------------------------------------------------- |
| `pnpm dev`                          | Server and web client in watch mode                   |
| `pnpm test`                         | Unit, property and integration tests (needs Postgres) |
| `pnpm test:e2e`                     | End-to-end tests (Playwright)                         |
| `pnpm bench`                        | CRDT benchmarks against Yjs                           |
| `pnpm typecheck`                    | Type-check every package                              |
| `pnpm lint`                         | ESLint, including the `packages/crdt` isolation rules |
| `pnpm format` / `pnpm format:check` | Prettier                                              |
| `pnpm build`                        | Build every package                                   |

Postgres must be running for `pnpm test`: the integration tests create their own
throwaway databases and drop them afterwards. The end-to-end suite can be pointed at the
compose stack with `E2E_BASE_URL=http://localhost pnpm test:e2e`, which is how the
cluster behaviour is actually verified — several bugs only ever appeared with more than
one instance.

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
deploy/       Compose stack, Dockerfiles, Caddy, Prometheus, Grafana, k6
docs/
  ARCHITECTURE.md   Data flow, write path, handshake, failure modes
  BENCHMARKS.md     Measured results, including the unflattering ones
  BLOG-DRAFT.md     Write-up: the concepts, the mistakes, the numbers
  DEMO.md           A guided walkthrough and a screencast script
  PROJECT_PLAN.md   The original seven-phase plan
  adr/              Architecture Decision Records
```

`packages/crdt` is the most constrained package here on purpose: zero runtime
dependencies and no Node- or DOM-specific APIs, so the same code runs in the browser and
on the server. ESLint enforces both, and CI fails on a violation.

## Roadmap

| Phase | Subject                                              | Status  |
| ----- | ---------------------------------------------------- | ------- |
| 0     | Repository skeleton, CI, dev environment             | ✅ done |
| 1     | CRDT core plus test and simulator infrastructure     | ✅ done |
| 2     | Protocol, minimal server, editor, first live sync    | ✅ done |
| 3     | Auth, documents, authorization, Postgres persistence | ✅ done |
| 4     | Offline, presence, version history, undo             | ✅ done |
| 5     | Horizontal scaling, observability, deployment        | ✅ done |
| 6     | Performance (v1/v2), benchmarks, load testing        | ✅ done |
| 7     | Hardening, documentation, demo                       | ✅ done |

Since: tombstone collection ([ADR-0011](docs/adr/0011-tombstone-collection.md)),
comments ([ADR-0012](docs/adr/0012-comments-anchored-to-crdt-identities.md)), the
[Fugue interleaving comparison](docs/adr/0013-considered-fugue-kept-rga.md) — measured,
recorded, kept RGA — and [orphaned-replica recovery with Web Locks](docs/adr/0014-orphaned-replica-recovery-with-web-locks.md),
so a crashed tab's offline work reappears when the user next opens the document.

## License

MIT — see [LICENSE](LICENSE).
