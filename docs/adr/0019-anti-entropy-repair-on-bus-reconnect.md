# ADR-0019 — Anti-entropy repair on bus reconnect

## Context

The workspace gateway subscribes to a Redis pub/sub channel for every workspace
it holds in memory. Publish is at-most-once: if the subscriber is disconnected
when a publish arrives, the message is gone. In practice that happens whenever
Redis restarts, whenever the network partitions between an instance and Redis,
or whenever the subscriber client hits its retry backoff. The `WorkspaceBus`
implementation exposes `onReconnect` for exactly this case, but before this ADR
the gateway only logged the event — no repair fired.

Postgres is authoritative for both content ops and tree ops. Every op has a
monotonic per-file `op_counter` (content) or per-workspace `op_counter` (tree),
and every room keeps a cursor into each. That gives us the shape of a very
simple repair: on reconnect, re-read forward from the cursor and re-apply.

Phase 5's DoD depends on this: "After a Redis outage, all instances converge
via anti-entropy." Without it, a keystroke that fired mid-outage stays
invisible on peer instances until either the file is closed and reopened or the
whole room is evicted and reloaded — neither of which is a guarantee, and
neither of which is a bounded time.

## Decision

Add `WorkspaceRoom.repair()` and call it from the gateway's `onReconnect`
handler for every loaded room.

The repair, per room:

1. **Tree ops.** `repository.readTreeOpsSince(workspaceId, #lastTreeCounter)`
   returns everything past our cursor, in commit order. Feed the payloads
   through the existing `applyRemoteTreeOps` path — same integration, same
   fanout to every member of the room, same cursor advance.
2. **File ops for loaded files.** For each `FileSlot` in `#files`,
   `store.operationsSince(fileId, slot.lastOpCounter)` returns an aggregated
   `Update`. Feed it through `applyRemoteFileOps` — same integration and
   fanout — and advance `slot.lastOpCounter` locally, since `applyRemoteFileOps`
   itself doesn't (broadcasts don't carry a cursor for it).
3. Return `{ tree, file }` counts. The gateway logs a non-zero repair and
   swallows errors: a failed repair on one room does not stop repairs on the
   others, and the subscriber callback ioredis runs us on must not block.

Files that are not currently loaded are skipped. Someone opening one later
takes the normal cold path — `WorkspaceFileStore.load` reads the snapshot and
replays operations forward — which already produces a fully caught-up doc.
Loading a file just so we can integrate an op nobody here is watching turns
every instance into a mirror of every workspace, which is precisely what
holding rooms in memory is for.

CRDT semantics do the heavy lifting: re-applying an op we already have is a
no-op (the RGA integrator drops a duplicate item by id/seq, and the file-tree
LWW keeps the higher lamport). This means we don't need to filter out our own
writes before repairing, and it means the same repair path is safe to call as
many times as we like.

## Consequences

- The cost of a repair is one `readTreeOpsSince` (one `SELECT` over a small
  ordered range) plus one `operationsSince` per loaded file. Under steady
  state, all three cursors are already at the head and the queries return
  nothing.
- The fanout on repair sends every replayed op to every current opener, even
  ops that opener originally authored. Client-side integration is idempotent,
  so this costs bandwidth but does not confuse the editor. If it becomes
  measurable, threading the origin `clientId` through the broadcast would let
  us skip the author on the fanout; deferred until we have a bench number that
  says it matters.
- A room evicted while the bus is down loses its cursors; the next join
  reloads it and the cold path replays everything from Postgres, so the
  outcome is the same as a repair. No extra work needed there.
- File ops persisted while the file is _not_ loaded are not repaired
  immediately. That is intentional (see above) and does not violate the DoD —
  a client opening the file gets the current state either way.

## Alternatives considered

- **Replay from the bus itself** (buffered publish). Would require Redis
  streams and per-instance consumer groups, changing the wire and the ops
  layer for a case the DB already covers.
- **On-demand repair per open** rather than on reconnect. Would leave clients
  with stale in-memory rooms until they touched a file, which is the exact
  window this repair closes.
- **Full room reload** on reconnect. Simpler code, but every workspace on
  every instance takes the cold path on every Redis blip. Repair is a
  strictly cheaper way to arrive at the same state.
