# ADR-0002: An RGA-based sequence CRDT, with deletes as a separate set

- **Status:** accepted
- **Date:** 2026-09-20

## Context

The core of Tandem is a sequence CRDT for plain text: a data structure that several
replicas can edit independently and that always converges to the same text, without a
central authority deciding the order. Everything else in the project — the server, the
protocol, the offline support — is plumbing around this one guarantee.

Three designs were realistic candidates.

**RGA (Replicated Growable Array).** Every character carries a unique id and remembers the
id of the character it was inserted after (its `origin`). Concurrent insertions after the
same origin are ordered by a timestamp. Conceptually a tree: each character is a child of
its origin, and the document is a pre-order traversal of that tree.

**YATA (the algorithm behind Yjs).** Like RGA, but each character remembers both a left and
a right origin. The extra bound lets YATA keep concurrently-inserted runs of text together
instead of letting them interleave character by character.

**Fugue.** A more recent design that proves a property called _maximal non-interleaving_:
when two people type whole words at the same position at the same time, the words stay
whole rather than being shuffled into each other. RGA has no such guarantee.

All three converge. They differ in how the text _reads_ after a concurrent edit, and in how
much machinery is needed to get there.

## Decision

**Use RGA**, with these specific choices:

1. **Identity.** `OpId = { client, seq }`, where `seq` is a gapless per-replica counter.
   Only inserts consume a `seq`.
2. **Ordering.** Each character carries a Lamport timestamp. Characters inserted
   concurrently after the same origin are ordered by `(lamport, client)` **descending** —
   the larger key goes to the left.
3. **Unit.** One CRDT element is one UTF-16 code unit.
4. **Deletion.** Deletes are not operations on the sequence; they are entries in a
   **delete set** of ids, held separately from the character list.

### Why RGA over YATA and Fugue

RGA's integration rule is roughly fifteen lines and its correctness argument fits in a
paragraph (below). YATA's is longer and famously subtle, and Fugue's is newer still. Since
the whole point of this project is to _prove_ convergence — property tests, a seeded
network simulator, a differential oracle — starting from the algorithm whose invariant can
actually be stated and tested is worth more than starting from the one with the nicest
concurrent-typing behaviour.

The accepted cost is that **RGA can interleave**, where YATA and Fugue give guarantees
against it. Rather than argue about how bad that is, Phase 1 measures it; the numbers are
in the last section, and they turned out to be narrower than expected — ordinary left-to-
right typing does not interleave at all. If the remaining case ever shows up in practice,
Fugue is the documented post-MVP upgrade, and by then the test suite that proves
convergence will already exist, which is exactly what makes swapping the algorithm safe.

### Why `(lamport, client)` descending, and why it is correct

When a remote insert arrives, we find its origin and then walk right, skipping every
element whose key is **greater** than the new element's, and insert before the first
element whose key is smaller.

The reason this simple scan is enough rests on one invariant:

> **Every element's Lamport timestamp is strictly greater than its origin's.**

This holds because a local insert always takes `lamport = (max lamport ever seen) + 1`, and
the clock is advanced on every remote operation received.

Given that invariant, walking right from the origin works out like this. The elements
following the origin are its children in descending key order, each immediately followed by
its own descendants. A child with a key _greater_ than the new element must be skipped —
and so must everything underneath it, which the scan gets for free, because every
descendant has a larger Lamport timestamp than that child and is therefore also greater
than the new element. The scan therefore never stops in the middle of a subtree.

It also cannot run past the end of the origin's subtree into the wrong place. Whatever
comes next is a later sibling of the origin or of one of its ancestors, and such an element
has a key smaller than the origin's, which is in turn smaller than the new element's. So
the scan stops exactly there, which is where a last child belongs.

Descending rather than ascending order is a convention, not a correctness requirement —
but it has to be a _total_ order, which is why the replica id breaks ties between equal
Lamport timestamps. Two replicas that both insert after the same character in the same
logical instant would otherwise have no agreed-upon answer.

### Why deletes do not consume a `seq`

A delete does not create anything, so it needs no identity of its own. It only names ids
that already exist. That makes deletion **idempotent and commutative for free**: "id _x_ is
deleted" is a fact, and learning it twice, or learning it before learning what _x_ is,
changes nothing.

This is why the delete set is kept **separate from the character list** rather than as a
flag on each character:

- A delete can always be applied immediately, even for characters this replica has never
  seen. There is no such thing as a causally-blocked delete, and therefore no
  pending-delete buffer to get wrong. When the character eventually arrives, it is simply
  born deleted.
- Re-applying a delete is a no-op on a set.

The price is that deletes are invisible to the version vector, which tracks `seq` values
and therefore only tracks inserts. A replica cannot ask "which deletes am I missing?", so
**every sync carries the whole delete set**. Yjs makes the same trade and absorbs it by
compressing the set into ranges; Tandem does the same from v0 (`DeleteRange` carries a
`len`, and adjacent ranges are merged on the way out). This is a growth curve that has to
be _measured_ in Phase 6, not assumed to be fine — a long-lived document accumulates delete
ranges forever, and every reconnect pays for them.

### Why one UTF-16 code unit

CodeMirror indexes text in UTF-16 code units and so does every JavaScript string method.
Choosing anything else — code points, grapheme clusters — means converting on every single
edit, and a conversion bug in that path corrupts documents silently.

The consequence is that an emoji is two elements, not one. A single `insert` call keeps a
surrogate pair together, so a user can never split one by typing. A _concurrent_ insert can
still land between the two halves, and then `toString()` returns text containing separated
surrogates. This is not corruption — both halves are still present and every replica agrees
— but it does mean the CRDT can produce strings that are not well-formed UTF-16. The
snapshot encoder has to survive that, which it does: `JSON.stringify` escapes lone
surrogates rather than emitting them, so the bytes written to disk are always valid UTF-8.

## Consequences

- The integration rule is small enough to verify by hand, and the Lamport invariant above
  is asserted directly in the test suite rather than being left as a comment.
- Deletion cannot be a source of convergence bugs, because set union is commutative,
  associative and idempotent. This removes an entire class of failure that a
  flag-on-the-character design would have to defend against with tests.
- Tombstones are never reclaimed in the MVP. Memory grows with the number of characters
  ever typed, not with document length. The tombstone ratio is exported as a metric in
  Phase 5 so the cost is visible; garbage collection is explicitly post-MVP because it
  requires knowing that _every_ replica has seen a delete, which offline replicas make
  hard.
- The full delete set on every sync is the known scaling weakness of this design. It is
  measured in Phase 6.
- RGA can interleave, but only when concurrent insertions share an origin. Ordinary
  left-to-right typing is unaffected. Measurements below.

## Measured: interleaving behaviour

The interleaving cost was measured rather than assumed, and the result is better than
RGA's reputation suggests. `packages/crdt/src/reference/doc.interleaving.test.ts` pins each
case as an exact expected string, so a future change to the integration rule — including a
move to Fugue — shows up as a visible diff rather than a silent change in what users see.

Two replicas start from `"start end"` and both type a five-letter word at index 6.

| Scenario                                      | Result                | Interleaved? |
| --------------------------------------------- | --------------------- | ------------ |
| Each types left to right, one insert per key  | `start bravoalphaend` | **no**       |
| Each types its word in a single insert        | `start bravoalphaend` | **no**       |
| Every keystroke lands at the _same_ index     | `start oavhaprlbaend` | yes, fully   |
| Three replicas, each typing `aaa`/`bbb`/`ccc` | `xcccbbbaaay`         | **no**       |

**Ordinary typing does not interleave.** Each keystroke is inserted after the previous one,
so a replica's characters form a chain — a subtree in RGA's terms — and the integration
scan skips a whole chain in one step. The two words stay whole and are ordered by
`(lamport, client)`, which is why `bravo` (replica B) precedes `alpha` (replica A).

Interleaving needs characters that share an **origin**, which happens when insertions
repeatedly land at the same index: typing right to left, or an editor that reports each
character at a fixed position. In that case the ten characters are all siblings of one
origin, ordered purely by `(lamport, client)`, and they alternate perfectly.

This narrows the problem considerably. The case that actually hurts — two people typing a
word at the same spot — is already handled, and the remaining case is unusual enough that
Fugue stays a post-MVP item rather than a Phase 1 blocker. Run-length encoding is also
confirmed to be a pure size optimisation: one insert of five characters and five inserts of
one character produce the identical document.
