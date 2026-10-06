# ADR-0020 — The anti-entropy cursor must be a contiguous watermark

## Context

ADR-0019 added `WorkspaceRoom.repair()`: on bus reconnect, each room re-reads
`store.operationsSince(fileId, slot.lastOpCounter)` and re-applies everything
past its cursor. That is correct **only if the cursor is a true watermark** —
only if the room has applied every op with a counter at or below it. ADR-0019
assumed that held and advanced the cursor casually, including straight from a
local write's returned counter in `#flushFile`.

It does not hold under concurrent cross-instance writes during a bus outage.

The per-file `op_counter` is a single shared sequence, bumped inside the write
transaction (`UPDATE workspace_files SET op_counter = op_counter + n RETURNING`),
so it is gapless and in commit order across the whole cluster. During a Redis
outage two instances keep writing to the same file and the counter keeps
advancing for both, but neither hears the other:

| op        | author     | counters |
| --------- | ---------- | -------- |
| `linked-` | instance-1 | 1–7      |
| `A` (×5)  | instance-1 | 8–14     |
| `B` (×5)  | instance-2 | 15–21    |

instance-2 commits `B` at 15–21 and advances its cursor to 21 — but it never
saw 8–14, because instance-1's broadcast was lost to the dead bus. On reconnect
its repair runs `operationsSince(21)`, which queries `op_counter > 21` and
returns nothing. 8–14 sit **below** the cursor and are never read again.
instance-2 — and every client it serves — is left permanently missing an edit
that was acknowledged as durable on instance-1. This is the exact
`global_seq`-does-not-imply-causal-order failure flagged in the project plan's
Phase 3 review.

The bug is that `slot.lastOpCounter` conflated two different numbers: _the
highest counter this instance has written or seen_ and _the highest counter
below which this instance has applied everything_. They are equal on a single
instance; they diverge the moment a peer commits a lower-numbered op this
instance has not applied.

A second, independent fix shipped alongside this one (keeping `bus.publish` off
the flush/ack path) is what lets the acks in the scenario above land at all
while Redis is down; it is not part of this decision but the two were found
together.

## Decision

`slot.lastOpCounter` is defined as the **contiguous-applied watermark**: the
instance has applied every op with counter ≤ it. It advances only in ways that
preserve that meaning.

1. **`WorkspaceFileStore.persist` returns `firstOpCounter`**, the lowest counter
   it reserved for the write (it already computed it). The caller needs it to
   judge contiguity.
2. **`#flushFile` advances the cursor only when the write is contiguous** —
   `firstOpCounter === slot.lastOpCounter + 1`. Then the write's own ops are the
   next run and the cursor may move to `lastOpCounter`.
3. **On a gap** — `firstOpCounter > slot.lastOpCounter + 1`, meaning another
   instance committed the counters in between and we have not applied them — the
   flush calls `#catchUpFile(slot)` instead: `operationsSince(cursor)` reads the
   whole run above the cursor in order, applies it through the idempotent
   `applyRemoteFileOps`, and advances the cursor to the top. Because the read
   covers _everything_ above the old cursor, the watermark meaning is preserved.
4. **`repair()` is expressed in terms of the same `#catchUpFile`** — it was
   already doing exactly this per file; the shared helper makes the invariant
   one piece of code.

Broadcasts (`applyRemoteFileOps` on the bus path) still do not touch the cursor,
exactly as ADR-0019 had it: a broadcast carries no first-counter, so it cannot
prove contiguity, and the CRDT merge keeps the doc live regardless. The cursor
catches up to those ops on the next contiguous read (a gapped local write, or
the reconnect repair).

## Consequences

- The cross-instance divergence is closed: an outage-era edit committed on a
  peer is pulled in by the first gapped local write or the reconnect repair,
  whichever comes first, and the replicas converge.
- Snapshot bounds inherit the fix for free: `#maybeSnapshotFile` writes `upTo =
slot.lastOpCounter`, and now that counter never claims ops the snapshot's doc
  does not actually contain, so a reload can never skip them either.
- A gapped flush pays one extra `operationsSince` round trip. Gaps only happen
  after a bus disruption, so the steady-state flush is unchanged; the catch-up
  query returns a short run and is on the per-file flush chain, which is already
  serialized.
- The cursor can lag the doc between a write and the next contiguous read (the
  doc has ops the watermark has not certified). That is safe in both directions:
  a snapshot taken there is conservative, and `operationsSince` from a lower
  cursor only re-reads ops the CRDT then no-ops. It is never unsafe, only
  occasionally redundant.
- Regression coverage: `e2e/chaos.spec.ts` "redis outage" drives the exact
  table above against the three-instance compose stack and asserts both
  replicas end with every marker character. Before the fix it failed roughly one
  run in three (whenever Caddy split the two clients across instances); after,
  it is green across repeated runs, and the anti-entropy counter steps by the
  repaired op count on the cross-instance runs.

## Alternatives considered

- **Thread `firstOpCounter` through the bus broadcast** so a broadcast can
  advance the cursor when it happens to be contiguous. A wire-format change for
  a latency optimization on a path that is already correct via catch-up; not
  worth widening the protocol. Revisit only if snapshot cadence during heavy
  concurrent editing shows up in a bench.
- **A per-slot buffer of applied ranges** that coalesces into the watermark as
  ranges connect. Strictly more precise, but it keeps cluster state the DB
  already holds, and `operationsSince` from the watermark reconstructs the same
  answer on demand. Not worth the extra moving part.
- **Never advance the cursor from a local write; rely only on a periodic
  catch-up.** Correct, but it stalls the watermark (and therefore snapshot
  compaction) for the whole catch-up interval even in the common contiguous
  case. Advancing on contiguous writes keeps the hot path moving.
