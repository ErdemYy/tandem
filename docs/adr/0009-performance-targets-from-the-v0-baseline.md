# ADR-0009: Performance targets, set from the v0 baseline

- **Status:** accepted
- **Date:** 2026-09-21
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md)

## Context

The project plan is explicit that a target must not be invented before the first
measurement. So this ADR could not be written until `bench/` existed and v0 had been run
against real editing traces with Yjs beside it.

That has now happened. Replaying 20,000 patches from each of the four traces, on Node
24, median of three runs, every run verified against a plain-string oracle:

| trace           | v0 vs Yjs, time | encoded size | retained heap |
| --------------- | --------------- | ------------ | ------------- |
| sveltecomponent | 54× slower      | 7.2× larger  | 16.8× larger  |
| rustcode        | 128× slower     | 4.5× larger  | 15.5× larger  |
| seph-blog1      | 22× slower      | 5.0× larger  | 9.2× larger   |
| automerge-paper | 12× slower      | 4.0× larger  | 10.2× larger  |

Two results shape everything below.

**The spread is the finding, not the average.** 12× to 128× across four traces of the
same kind means the cost is not a constant factor — it is a complexity difference that
each trace exercises to a different degree. v0 stores one item per UTF-16 code unit in a
flat array, so both `insert` and `#integrate` scan. rustcode is worst because it edits
deep inside a large document most often.

**v0 is not uniformly behind.** Merging 10,000 concurrent operations at the _same_
position takes v0 945 ms against Yjs's 8,548 ms — v0 is 9× faster in the adversarial
case. In the realistic case, two writers in different regions, it is the other way round
by four orders of magnitude (292 ms against 0.03 ms), because Yjs collapses a run of
sequential inserts into a single block and v0 integrates ten thousand separate items.

The second pair of numbers is the whole argument for v1. The first is a reminder that
the comparison is not a single axis, and that reporting only the trace table would
flatter Yjs the way reporting only the merge table would flatter this project.

## Decision

**Target: within 10× of Yjs on trace replay time, and within 3× on encoded size, after
v1 and v2. Convergence is not a target — it is a precondition.**

The target is deliberately not "beat Yjs". Yjs has had years of optimisation from people
who do this professionally; a hand-written CRDT in a portfolio project reaching the same
order of magnitude is the honest ambition, and claiming more would invite the reader to
check. 10× is chosen because it is roughly what closing the two known structural gaps
should be worth, not because it is comfortable:

- **v1, run-length blocks.** Typing is sequential, so consecutive code units from one
  replica share a run. This is what makes Yjs's separate-regions merge take 0.03 ms.
- **v2, O(log n) index↔item.** Removes the scan that makes the trace numbers quadratic.

If the target is missed, the number goes in `docs/BENCHMARKS.md` as measured, with the
reason. A missed target that is reported is a result; a target quietly revised afterwards
is not.

### What is explicitly not promised

- **No regression in correctness, for any workload.** v1 and v2 are checked against v0
  through the differential harness in `doc.differential.test.ts`, which drives both
  implementations through the same script of edits and deliveries and requires them to
  agree at every step. A faster implementation that diverges is not an optimisation, and
  this is the one line that does not move.
- **No claim about the adversarial merge case.** v0 already wins it. If v1 or v2 gives
  that up in exchange for the sequential case, the trade is reported rather than hidden.

## Consequences

- `bench/results/baseline-v0.json` is the recorded before-picture. Every later claim in
  BENCHMARKS.md is a diff against it, on the same machine and the same traces.
- The traces are capped at 20,000 patches by default because v0 is quadratic and the
  full automerge-paper trace would take hours. The cap is reported in every table. Once
  v2 lands, `--full` becomes affordable and the full-length numbers go in as well.
- The `ascii_only` trace variants are used because their positions are in code points
  while this CRDT addresses UTF-16 code units; in the ascii variants the two agree. This
  is a property of the benchmark, not of the CRDT, and it is stated in BENCHMARKS.md.
- Yjs is a development dependency of `bench/` only. It is never imported by
  `packages/crdt`, which keeps its zero-dependency rule.
