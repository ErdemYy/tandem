# ADR-0006: Persist the replica's state locally, not a queue of unsent messages

- **Status:** accepted
- **Date:** 2026-09-21
- **Amends:** PROJECT_PLAN.md sections 10.1 and 10.4

## Context

The plan asks the client to keep two things in IndexedDB (section 10.4):

> `encodeState()` çıktısı, ack'lenmemiş outbox

— the encoded document state, and a queue of messages sent but not yet acknowledged, so
that a reload does not lose work.

Both are meant to answer the same question: **after a reload or a reconnection, what does
the server still need from me?**

## Decision

**Store only the encoded state. There is no separate outbox.**

The reason is that the handshake already answers the question, exactly and from first
principles. On connecting, the server replies to `join` with its own version vector, and
the client sends `doc.updateSince(serverSv)` — everything the server is missing,
computed from the document rather than remembered alongside it.

Since the document is what is persisted, and the document contains every operation this
replica has ever made, a restored replica asks for and sends precisely the right thing.
An outbox would have to arrive at the same answer by a different route.

Two mechanisms that must agree, and that are exercised in different circumstances, is
how a disagreement ships. The failure would not be loud: an outbox entry dropped one
step too early loses an edit silently, and only under the conditions that produced it —
a reload during a reconnection, say. That is the kind of bug this project is built to
avoid rather than to debug.

The plan itself makes the same argument one section earlier, about the handshake:

> Bu yapı yeniden bağlanmayı ve offline birleştirmeyi **aynı kod yolundan** geçirir;
> ayrı bir "offline modu" yoktur.

An outbox would be exactly the separate path that sentence rejects.

### What `mid` and `ack` are still for

They are kept, and they are not redundant: `ack` is the server's statement that an edit
is durable, which is what the "Saved" indicator reports. It is a fact about the server,
not a queue the client replays from.

### Alternatives considered

**Keep both, as written.** Rejected for the reason above: a redundant mechanism is a
liability unless it protects against something the primary one cannot.

**Keep only the outbox, not the state.** Rejected: it cannot work offline at all. A
reload with no stored document loses the text itself, not just the unsent part.

**Store nothing; rely on the server.** Rejected: offline editing is an MVP requirement
(section 2.1), and a replica with no local copy has nothing to edit while disconnected.

## Consequences

- One code path, tested in one place: the handshake decides what to send, whether the
  client has been offline for a second or a week.
- The stored object is a whole document rather than a delta, so the write is larger. It
  is debounced and written once edits settle, and the document is the same structure the
  snapshot format already encodes.
- Storage grows with the number of replicas: each browser tab is its own replica and
  stores its own copy. Phase 6 measures it, and the post-MVP "abandoned replica
  recovery" item is where a tab's replica can be reclaimed rather than accumulated.
- If IndexedDB is unavailable — private browsing, a quota error — the editor still
  works. It degrades to losing offline edits when the tab closes, which is why every
  storage call is allowed to fail rather than propagate.
