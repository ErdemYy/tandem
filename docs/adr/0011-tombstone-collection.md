# ADR-0011: Collecting tombstones, and the redirect that did not work

- **Status:** accepted
- **Date:** 2026-09-22
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md)

## Context

Deleted characters were kept for ever. Measured across the editing traces, that is not a
detail — it is most of the document:

| trace           | blocks | tombstone blocks | share |
| --------------- | ------ | ---------------- | ----- |
| sveltecomponent | 7,425  | 6,975            | 94%   |
| rustcode        | 15,956 | 13,537           | 85%   |
| automerge-paper | 83,218 | 77,463           | 93%   |

Tombstone blocks hold **one element each** on automerge-paper, so the run-length
representation does nothing for them: they are pure overhead, one object per deleted
character. This is why memory was the project's worst number against Yjs, four to eleven
times larger.

It is also why the per-document size limit added in Phase 7 was closer than it looked.
The full rustcode trace reaches 522,531 elements — **above the 500,000 limit** — with
only 65,218 of them visible. A real editing session of a source file would have been
refused.

## Decision

**Collect tombstoned blocks once every replica has them and has them deleted, and refuse
any operation that depends on one rather than guessing where it belongs.**

A block is collectable when it is entirely tombstoned and every id in it is strictly
below the causal stability frontier — the element-wise minimum of every replica's version
vector. At that point every replica holds the character and holds it deleted, and since
an origin is always a _visible_ character, no replica can ever create a new operation
that refers to it.

The delete records go with the characters. That turned out to be the larger half: the
delete set is one string key per deleted character, and leaving it behind capped the
saving at 11% on rustcode instead of 97%.

### What does not work, and why it is recorded here

The first design kept a **redirect index**: for each collected range, a pointer to the
surviving element on its left, so an operation arriving late with a collected origin
could still be placed. It was chosen deliberately, to protect the offline work of a
replica that had been away.

It is unsound, and a four-operation counterexample shows it:

```
A types "sx"                 →  s x
Z receives that, then leaves
Z inserts " " at the front   →  origin null
Z inserts "!" after "s"      →  origin s
A deletes "s", and collects it

without collecting:  " !x"
with collecting:     "! x"
```

When `s` is collected, the index records the survivor to its left — which at that moment
is the start of the document, because Z's space has not arrived yet. So `!` is redirected
to the front, and being higher-keyed than Z's space it lands **before** it.

The information lost is `s`'s position in the sibling order, and a left-neighbour pointer
cannot carry it, because the left neighbour is not fixed: an operation that arrives after
the collection can insert itself there. There is no pointer that survives this. The only
structure that would is the collected element itself, which is what collection removes.

So the redirect was not a bug to be fixed. It was an attempt to recover information that
had been deliberately discarded.

**An operation whose origin was collected is therefore refused**, with a distinct error
rather than an indefinite wait in the pending buffer — the two look the same from the
outside and call for opposite responses. Telling them apart is exact rather than a
heuristic: everything still alive below the frontier is present, so an origin that is
both absent and below it was collected.

### What happens to the replica that sent it

It reconciles at the level of text: it takes the server's state, compares it with its own,
and applies the difference as a **new** edit. The work is kept, no historical operation is
replayed, and collection stays safe.

This is not new machinery. Version restore already turns "make the text become this" into
an ordinary edit (`replacementFor`), and this is the same operation pointed the other way.

The trade is honest and worth stating: a replica that has been away long enough to be
left out of the frontier gets a coarse, text-level merge rather than a character-level
one. For work done days ago by somebody who has since been overwritten, that is the
right answer anyway.

### Alternatives considered

**Keep a marker per collected element.** Ordering would be exact, and it saves almost
nothing: tombstone blocks already hold one element each, so a marker is the same object
with a shorter string. Measured at 151 KB out of 22.9 MB — 0.7%.

**Force a full resync on a stale replica.** Simple and safe, and it throws away the
replica's offline work, which is the one thing this project promises not to do.

**Never evict, so every replica counts towards the frontier.** Correct, and it collects
nothing: replica ids are minted per browser tab, and one tab opened once six months ago
would hold the frontier at zero for ever.

### What this does not yet make safe: more than one server instance

Collection is correct for a single replica and for a set of replicas that exchange fully
before collecting, which is what the property test drives and what it verifies. Wiring it
into the cluster needs one more thing that does not exist yet.

The frontier is a version vector, and a version vector tracks **inserts**: deletes consume
no `seq` (ADR-0002). So an element can sit below the frontier while its deletion is a
second old and most replicas have not heard of it. A live replica may still be holding
that character visible and using it as an origin — which a property test showed in nine
cases the moment the rule was tightened to assume otherwise.

The consequence for a cluster is concrete. Instance A collects a character; instance B has
not swept yet, accepts an operation that originates at it from a client whose delete is
still in flight, and writes that operation to the log. A then reads the log and cannot
place it.

Two ways out, neither taken here:

- **Give deletes their own sequence numbers**, so the version vector covers them and
  "every replica has this deletion" becomes expressible. It is the real fix, and it
  changes the CRDT and the wire format.
- **Fall back on failure**: an instance that cannot place a logged operation reloads the
  document from the log without collecting. Cheap to write, correct, and it turns a
  correctness problem into a performance one.

Until one of them is in, `collect` is not called from the server. The measurements below
are the ceiling it makes available, not a saving the running system is taking.

## Consequences

Measured on the traces, collecting with a frontier that covers everything — an upper
bound, since a live frontier always lags:

| trace           | heap before | after      | encoded state   |
| --------------- | ----------- | ---------- | --------------- |
| sveltecomponent | 6.7 MB      | **0.3 MB** | 140 KB → 22 KB  |
| rustcode        | 27.9 MB     | **0.8 MB** | 619 KB → 87 KB  |
| automerge-paper | 22.8 MB     | **2.6 MB** | 281 KB → 155 KB |

The text is identical in every case, which is checked rather than assumed.

- **This inverts the project's worst number.** Memory was four to eleven times Yjs's; on
  these traces, collected, it is below Yjs's — which keeps its own tombstones and offers
  no equivalent. That comparison is not like-for-like and should not be quoted as though
  it were.
- **These are upper bounds, and nothing is taking them yet.** A real frontier lags behind
  live replicas, and the cluster caveat above means the server does not call `collect` at
  all. What the live saving is has to be measured once it does.
- **The size limit becomes reasonable.** 500,000 elements with collection is a limit on
  the living document rather than on its history.
- **A stale replica now has a path that loses nothing**, but it is a text-level merge and
  the user may see their offline paragraph land as one block rather than interleaved.
- **The property test caught itself being useless before it caught anything else.** Its
  first version clamped edit positions to the end of the document, so no delete ever
  removed anything, no tombstone was ever created, and it passed while exercising
  nothing. That is worth more than the bug it later found.
