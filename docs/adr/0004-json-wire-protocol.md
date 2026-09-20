# ADR-0004: A versioned JSON wire protocol, validated with zod on both sides

- **Status:** accepted
- **Date:** 2026-09-20

## Context

Client and server exchange CRDT operations over a WebSocket. Two things had to be
decided before writing either side: how the messages are encoded, and how each side
knows that what arrived is what the other side meant to send.

Encoding matters for throughput — a keystroke produces a message — and JSON is verbose,
repeating every field name on every operation. A binary format would be smaller.

Validation matters because a WebSocket is open to anyone who can reach the port. Every
frame is untrusted input, including frames that claim to be from a well-behaved client.

## Decision

**JSON, with a protocol version in the handshake, validated by zod schemas that both
sides import from `@tandem/protocol`.**

1. **JSON for v0.** It can be read in a browser's network panel without tooling, which
   is worth more during the phases where the bugs are in the _logic_ than the bytes it
   would save.
2. **A `v` field in `join`.** The plan versioned the snapshot format but not the wire
   format. Adding it costs one integer.
3. **Types derived from schemas**, never declared alongside them: `z.infer` means the
   validator and the TypeScript types cannot disagree.
4. **One package, imported by both sides.** The client cannot send a message shape the
   server does not accept, because there is only one definition of the shape.
5. **Limits are data** (`LIMITS`), used by the schemas _and_ by the `ws` server's
   `maxPayload`, so the size a frame may be is written down once.

### Why not a binary format now

The plan lists a binary format as a post-MVP item, and the measurement that would
justify it does not exist yet — Phase 6 is where the benchmark harness lands. Choosing
a binary encoding now would mean optimising a throughput number nobody has looked at,
while making every bug in Phases 3 to 5 harder to see.

The `v` field is what keeps that decision reversible. A server that speaks version 2 can
accept version 1 clients; without the field, changing the format means a flag day.

### Why validate on the client too

The obvious argument is that the server is the untrusted party from the client's point
of view. The real reason is narrower: a client that silently accepts a malformed message
turns a server bug into a corrupted local document, which the user then syncs back. It
is cheaper to reject the frame and reconnect.

### Where the limits are enforced

| Limit                  | Enforced by                                   |
| ---------------------- | --------------------------------------------- |
| frame size             | `ws` `maxPayload`, before our code sees bytes |
| operations per message | the `update` schema, counting both arrays     |
| single insert length   | the `insertOp` schema                         |
| message rate           | a token bucket per connection                 |
| pending operations     | the connection, against `Doc.pendingCount`    |

Counting inserts and deletes **together** against the per-message limit is deliberate:
checking the arrays separately would let a client send twice the intended number of
operations by splitting them across both.

The `color` field in an awareness message is constrained to a hex colour rather than
left as a string. It is rendered into the page, and "any string" there is a styling
injection waiting to happen.

## Consequences

- Messages are larger than they need to be. This is a known, measured-later cost, not an
  oversight; `docs/BENCHMARKS.md` in Phase 6 is where it gets a number.
- `@tandem/protocol` depends on `@tandem/crdt` for the operation types, and a test
  asserts at compile time that the schemas parse into values the CRDT accepts. The
  schemas are hand-written, so that assertion is what stops them drifting.
- Adding a message type means touching one file, and both sides get it.
- The protocol has no authentication in Phase 2 — anyone who can reach `/ws` can edit
  any document id. Phase 3 adds the WebSocket ticket and the membership check; until
  then the server is not safe to expose.
