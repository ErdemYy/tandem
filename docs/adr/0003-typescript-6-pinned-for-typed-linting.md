# ADR-0003: Pin TypeScript to 6.0.x until typescript-eslint supports TypeScript 7

- **Status:** accepted
- **Date:** 2026-09-20

## Context

At the time Phase 0 was set up, `npm` resolved `typescript@latest` to **7.0.2**, the
native (Go) port of the compiler. `typescript-eslint@8.70.0` — the current stable
release — declares a peer range of `>=4.8.4 <6.1.0` and there is no stable release that
supports TypeScript 7; only canary builds exist.

Installing TypeScript 7 left the workspace with an unmet peer dependency and no
guarantee that type-aware lint rules would keep working. Those rules are not cosmetic
here: `@typescript-eslint/no-floating-promises` guards the server's write path, where a
dropped promise means a user's edit is silently lost, and the `packages/crdt` isolation
rules are what keep the CRDT runnable in both the browser and Node.

## Decision

Pin TypeScript to `~6.0.3`, the newest release inside `typescript-eslint`'s supported
range.

Alternatives considered:

- **Run TypeScript 7 and accept the peer warning.** Rejected: typed linting drives the
  TypeScript compiler API hard, and an unsupported combination would fail in ways that
  are tedious to distinguish from real lint findings. A quality gate that might be lying
  is worse than a slightly older compiler.
- **Run TypeScript 7 and drop typed lint rules.** Rejected: it trades a permanent loss of
  correctness checks for a temporary build-speed gain, in a project whose whole premise
  is correctness.
- **Use a `typescript-eslint` canary build.** Rejected: an unstable linter in a CI gate
  produces failures that are not about the code under review.

## Consequences

- The workspace forgoes the compile-speed improvements of the native port. At the current
  repository size this is not measurable; it may matter once `packages/crdt` and the
  benchmarks grow.
- This pin is temporary and should be revisited as soon as `typescript-eslint` ships
  stable TypeScript 7 support. When that happens, unpin, run `pnpm typecheck` and
  `pnpm lint`, and supersede this ADR.
- `tsconfig.base.json` sets `erasableSyntaxOnly`, so no TypeScript-only runtime syntax
  (enums, namespaces, parameter properties) can enter the codebase. Sources therefore
  stay strippable by Node directly, which keeps the eventual move to the native port and
  to `node --experimental-strip-types` cheap.
