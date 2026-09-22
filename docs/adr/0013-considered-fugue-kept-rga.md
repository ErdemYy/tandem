# ADR-0013: Considered Fugue, kept RGA

- **Status:** accepted
- **Date:** 2026-09-22
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md)

## Context

[ADR-0002](0002-rga-sequence-crdt.md) chose RGA over Fugue with two commitments: that
the interleaving cost would be _measured_ rather than argued about, and that Fugue
would be revisited once the test suite that guards convergence existed. It does now, so
Fugue was revisited.

[Weidner, Nicolaescu and Kleppmann (2023)][fugue] describe Fugue as _maximally
non-interleaving_ — when two writers type at the same anchor at the same time, each
writer's run stays whole rather than being spliced character-by-character into the
other's. The paper does not claim RGA is wrong, only that it is not maximally
non-interleaving. The question this ADR answers is how big the gap is _on the scripts
this project cares about_, and whether closing it is worth changing the algorithm.

[fugue]: https://arxiv.org/abs/2305.00583

## What was measured

A minimal Fugue reference lives at `packages/crdt/src/fugue-compare/fugue.ts`. It is
O(N²) on purpose and shares nothing with the shipping RGA except the `OpId` type: it
carries `(parent, side)` on every character instead of RGA's single `origin`, keeping
left-children and right-children of a parent separate, and its integration walks the
tree in that shape. It converges under a 200-run property test on two and three
replicas with adversarial delivery, so what the comparison measures is Fugue's actual
behaviour rather than a bug in the harness.

The comparison runs both algorithms through identical edit scripts (see
`packages/crdt/src/fugue-compare/interleaving.compare.test.ts`) and scores each
outcome. **Interleaving score** = the number of maximal same-writer runs the final
text contains. Two writers who each contribute one intact block score 2. Two writers
whose ten characters alternate perfectly score 10. The score is bounded above by the
total number of characters written and below by the number of writers.

### The three cases

| Scenario                                                        | RGA output       | Fugue output                     | RGA score | Fugue score |
| --------------------------------------------------------------- | ---------------- | -------------------------------- | --------- | ----------- |
| Two writers, forward typing at the same anchor (5 chars each)   | `<bravoALPHA>`   | `<ALPHAbravo>` or `<bravoALPHA>` | 2         | 2           |
| Two writers, **backward** typing at the same anchor (5 each)    | `<oAvHaPrLbA>`   | `<AHPLAovarb>` or `<ovarbAHPLA>` | **10**    | **2**       |
| Three writers, one-shot inserts at the same anchor (3 each)     | `xcccbbbaaay`    | `x…y` (chains intact)            | 3         | 3           |
| Two writers, backward typing at the same anchor (10 chars each) | fully alternated | two whole runs                   | **20**    | **2**       |

The numbers say what the ADR-0002 measurement already said in prose: **the only case
Fugue meaningfully wins is backward typing at a shared anchor.** Forward typing does
not interleave in either algorithm, because a run's characters form a chain and both
algorithms treat a chain as one subtree. The three-writer case with short runs happens
not to interleave in RGA either, because each chain roots at a distinct first
character rather than at a shared origin.

### The one case that matters

Backward typing at a shared anchor — two people, each typing a word right-to-left
into the same spot — is where the two algorithms diverge dramatically. RGA scores one
run per character; Fugue scores one run per writer. On the ten-character variant the
ratio is 20 to 2.

## Decision

**Keep RGA.** Do not switch to Fugue.

The score is a real difference, and it is honestly recorded in `docs/BENCHMARKS.md`
next to the throughput numbers. It is not the difference that decides an algorithm.
Three things make RGA the right choice for this project:

1. **The pathological case is unusual in the field.** Every editor this project cares
   about — CodeMirror, Monaco, ProseMirror — reports typing as forward inserts. The
   scenario Fugue wins requires two people to both decide to type right-to-left, or
   for both editors to keep re-issuing inserts at a fixed position. Neither is common;
   the second is a bug.
2. **The correctness argument for RGA fits in a paragraph and is a test.** The
   invariant "every element's Lamport timestamp is strictly greater than its origin's"
   is asserted directly in `packages/crdt/src/reference/doc.causality.test.ts`, and
   the integration rule that rides on it is fifteen lines. Fugue's invariant — that
   its side bit corresponds to a specific choice at insert time such that the tree's
   in-order traversal never interleaves runs — is stateable, but the four-arm case
   analysis at insert time (see `#chooseAnchor` in the reference) is harder to test
   for and easier to get wrong under tombstones. This ADR is being written after
   one such bug (the initial `#chooseAnchor` did not check whether the left neighbour
   already had a right subtree, and produced a broken tree when it did) which was
   caught by property tests within the same afternoon — but there are two more
   variants of that decision this file does not run through property tests, and every
   one of them is a place where RGA has nothing to get wrong.
3. **The delta is not worth the surface area.** Fugue changes the wire format: every
   `InsertOp` grows a `side` field, `Update.inserts` is now heterogeneous, and every
   replica in the world would have to be migrated in step. RGA's `origin` field is
   the smallest possible commitment the wire can make about ordering, and every ADR
   from 0004 onwards depends on it.

The score numbers above are the ones that would have to become _considerably_ worse
before this decision is worth revisiting. Ten Fugue points against two RGA points on
a scenario nobody has reported is not a reason to migrate. A user report that says
"my paragraph landed inside someone else's" is.

## Alternatives that were considered inside RGA

Before touching the algorithm, three RGA-only mitigations were considered:

- **Reject inserts that would interleave.** Refuse to integrate a remote character
  whose origin is currently sandwiched between another replica's characters, and
  send it back for re-integration. This trades convergence guarantees for a heuristic
  and does not survive network partitions.
- **Coalesce runs at integration time.** After integrating a remote character, sweep
  for adjacent same-client characters and reorder to keep them contiguous. Breaks the
  Lamport invariant that makes the scan sound. Rejected.
- **Detect the backward-typing pattern in the editor and pre-emptively rewrite as a
  forward insert with a shifted anchor.** The editor already knows the previous
  keystroke; it could pass `origin = the previous inserted char` explicitly. This is
  actually workable and is written up as a follow-up in `docs/BENCHMARKS.md`. It is
  not adopted here because it moves complexity from the CRDT into every client, and
  it does not help the second half of the scenario (someone else typing at the same
  spot), which is where the interleaving actually appears.

## Consequences

- **The comparison harness is kept.** `packages/crdt/src/fugue-compare/` is real code
  with real tests and will not be deleted. If Fugue ever becomes the right answer,
  the migration is a wire-format bump and a `Doc` swap, not a rewrite.
- **The measurement is reported honestly.** `docs/BENCHMARKS.md` grows an
  "Interleaving" section that says Fugue is 10× better on this specific scenario, and
  says why RGA is kept anyway. Nobody reading this repository has to take the choice
  on faith.
- **Backward-typing at a shared anchor still interleaves.** This is a defect and it
  is not being fixed. It is the smallest defect that fits the "measured, honestly
  reported, kept anyway" pattern the rest of this project uses for its own weak
  points.
