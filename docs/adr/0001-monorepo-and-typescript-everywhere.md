# ADR-0001: Monorepo with TypeScript everywhere

- **Status:** accepted
- **Date:** 2026-09-20

## Context

The core of this project is a sequence CRDT. That CRDT has to run in two places at once:
in the browser, where a user's keystrokes are turned into operations, and on the server,
where those operations are integrated, persisted and rebroadcast. Both sides must reach
byte-identical state — that is the entire correctness claim of the project.

The obvious alternative was a Go server with a TypeScript client. Go is attractive for a
WebSocket fan-out service and would have been a stronger line on a CV aimed at backend
roles.

## Decision

One language, TypeScript, across client, server, CRDT, simulator and benchmarks, in a
single pnpm workspace monorepo.

Alternatives considered:

- **Go server + TypeScript client.** Rejected: the CRDT would have to be written twice,
  and keeping two independent implementations convergent is a harder problem than the one
  the project set out to solve. Any divergence would show up as silent data corruption in
  a user's document, which is the worst possible failure mode here.
- **Rust core compiled to WebAssembly, consumed by both sides.** Rejected for now: it
  solves the duplication problem, but it adds a build toolchain, a serialization boundary
  and a debugging story that would dominate the early phases. Worth reconsidering if the
  Phase 6 benchmarks show JavaScript is the bottleneck.
- **Separate repositories per package.** Rejected: `crdt` and `protocol` are edited
  together with their consumers in almost every change. Cross-repo version bumps would be
  pure overhead at this size.

## Consequences

- The CRDT is written once and both sides import the same compiled artifact. Convergence
  between client and server is a property of the code, not of a synchronization process.
- `packages/crdt` pays for this by being the most constrained package in the repository:
  zero runtime dependencies and no Node or DOM APIs. ESLint enforces both, and CI runs it.
- Performance is bounded by what JavaScript can do. The Phase 6 benchmarks against Yjs
  will say how much that costs; the plan explicitly commits to reporting that honestly
  rather than to beating Yjs.
- A Go rewrite of the server remains available as a post-MVP "v2" story. It would have to
  consume the CRDT over a stable wire format rather than reimplementing it.
