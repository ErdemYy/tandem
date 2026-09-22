# ADR-0010: A binary snapshot format, with the JSON one still readable

- **Status:** accepted
- **Date:** 2026-09-21
- **Supersedes the format chosen in:** [ADR-0004](0004-json-wire-protocol.md)

## Context

A snapshot is the whole document as one update: `encodeState()`. It is written to
Postgres by the server and to IndexedDB by every browser tab, and until now it was
`JSON.stringify`.

That was the right choice in Phase 1. The algorithm was still being argued about, and a
format you can read with `cat` is worth a great deal while the question is whether the
document is correct rather than whether it is small.

Phase 6 measured what it costs. Replaying 20,000 patches of each trace:

| trace           | JSON snapshot | Yjs   |
| --------------- | ------------- | ----- |
| sveltecomponent | 707 KB        | 98 KB |
| automerge-paper | 127 KB        | 32 KB |

Almost all of the difference is structure repeated per operation. One insert is written
as `{"id":{"client":"kg2QmNramH","seq":4821},"lamport":4822,"origin":{"client":"kg2QmNramH","seq":4820},"value":"x"}`
— about 110 bytes to say what eight can. The replica id alone appears three times, and
it appears in every operation.

This matters beyond disk. The snapshot is what a reconnecting client downloads and what
a browser holds per document per tab, so it is bandwidth and memory as much as storage.

## Decision

**Write format 1, binary. Keep reading format 0, JSON, forever.**

Three ideas, and nothing cleverer than them:

- **A client table.** Replica ids are written once and referenced by index afterwards.
- **LEB128 varints.** Sequence numbers, lamports and lengths are small numbers stored in
  a byte or two rather than as decimal text.
- **Deltas.** Operations come out in document order, where a replica's sequence numbers
  are mostly consecutive, so each is stored as a difference from the one before. Origins
  get the same treatment more aggressively: an origin pointing at the character
  immediately before the run — which is what nearly all of them do — is a single flag
  byte with no client or sequence at all.

Measured on the same traces: 707 KB → 143 KB and 127 KB → 25.5 KB, both about five times
smaller. Against Yjs that is 1.5× on sveltecomponent and **0.8× on automerge-paper**, so
ADR-0009's target of staying within 3× is met and in one case beaten.

### WTF-8, and why UTF-8 would have been a bug

The document holds one element per UTF-16 code unit, so a surrogate pair is two elements
and a concurrent insert can land between them. A block's text can therefore contain an
unpaired surrogate — which is not representable in UTF-8 at all, and `encodeUtf8` throws
on it deliberately rather than writing a replacement character into somebody's document.

The JSON format never had to face this: `JSON.stringify` escapes such a code unit as
`\uD83D` long before the encoder sees it. A binary format writing the string directly
has no such escape hatch, and writing one would have meant the first document containing
a split emoji failing to save.

So the strings are WTF-8: UTF-8 in every respect except that a surrogate code point is
encoded in its three-byte form instead of rejected. Text that is well-formed UTF-16
encodes to exactly the bytes UTF-8 would produce; only the otherwise-impossible case
differs. `encodeUtf8` keeps its strictness and its tests; this is a second function, not
a relaxation of the first.

### Alternatives considered

**MessagePack or CBOR.** Both would have been a dependency, and `packages/crdt` has none
by rule. Both would also still write field names per operation unless a schema were
layered on top, which is most of the work done here anyway.

**Compressing the JSON with gzip.** No new format, and it would help — the repetition is
exactly what a dictionary coder eats. Rejected because it compresses the symptom: the
decoder still allocates and parses megabytes of JSON, and the in-memory cost, which is
the larger problem, does not move at all.

**Keeping JSON on the wire and using binary only at rest.** Considered and deliberately
not done, but note the scope: this ADR changes `encodeState` only. The WebSocket protocol
is still JSON (ADR-0004), because its messages are individual operations where the
per-message overhead is a few bytes and inspectability is worth more.

### Format 2: the collected ranges

Added with tombstone collection ([ADR-0011](0011-tombstone-collection.md)). Collection
removes characters outright, which leaves a hole in the removing replica's sequence
numbers; causal delivery requires those to be contiguous, so a snapshot that did not name
the collected ids could not be reloaded — every operation after the hole would wait for a
character that was never coming. Format 2 appends those ranges and nothing else.

Format 1 is still read and simply has nothing collected, which keeps the rule this ADR
started with: the version is the first byte, and old snapshots outlive the code that
wrote them.

## Consequences

- **Verified against real stored data, not only in tests.** After this change the
  deployed cluster's database held 521 snapshots: 520 written as JSON by earlier
  releases and one written as binary by this one. The end-to-end suite passes against
  that mixture, so the compatibility claim is not a unit test's opinion of itself.
- **Reading both formats is permanent, not transitional.** Snapshots outlive the code
  that wrote them: they sit in Postgres rows and in every browser's IndexedDB, including
  browsers that will not be opened for months. There is no migration and no flag day;
  `decodeAnyState` dispatches on the first byte, and a JSON snapshot starts with `{`,
  which is 0x7b and cannot collide with a binary version number for the next 121 format
  versions.
- **The database schema does not change.** The column was already `bytea`, and its
  comment already said snapshots would be binary from Phase 6.
- **A rolling deploy across this change is one-way.** This release reads both formats and
  writes the new one, so an instance still on the previous release cannot read what this
  one writes. Phase 5 restarts instances one at a time, which means a fleet running both
  releases at once has a window where the older instances fail on new snapshots. The safe
  order is to deploy a read-both release everywhere first; since no release before this
  one can read binary, upgrading directly from the previous one requires taking the fleet
  down rather than rolling it. There is no production deployment to protect today, and
  saying so is better than implying a migration path that has not been exercised.
- **Snapshots are no longer readable with `cat`.** That is a real loss for debugging, and
  it is mitigated by `encodeJsonState` still existing and being exercised by tests.
