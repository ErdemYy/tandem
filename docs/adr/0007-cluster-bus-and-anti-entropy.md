# ADR-0007: Redis pub/sub for the cluster, with the log as the safety net

- **Status:** accepted
- **Date:** 2026-09-21
- **Builds on:** [ADR-0005](0005-per-document-operation-counter.md)

## Context

Three server instances sit behind Caddy with no sticky routing, so two people editing
the same document routinely land on different servers. Each instance holds its own
in-memory replica of every document it is serving, which is what lets it answer a
reconnecting client's version vector precisely. Those replicas have to stay in step.

Redis pub/sub is the obvious channel, and it has one property that decides most of this
design: **it is at-most-once**. A message published while a subscriber is reconnecting
is simply gone. Nothing is told, nothing is retried, and neither the publisher nor the
subscriber can detect it.

## Decision

**Broadcast over Redis pub/sub for latency, and treat the operation log as the source of
truth that repairs whatever the broadcast loses.**

Five rules follow from that.

**One channel per document.** A single channel with the document id inside the payload
would be simpler, and it would deliver every document's traffic to every instance —
the opposite of what holding rooms in memory is for.

**Publish after the commit, and carry the `global_seq`.** An instance must never hear
about an operation that is not yet durable on the instance that took it. The plan's
section 8.2 does not carry the sequence number in the message; without it a receiver
has the operations but no way to know how far it has caught up, and re-reads them from
Postgres on its next sweep.

**A broadcast is applied to memory only.** The instance that took the edit from its
client has already written it. Writing it again would duplicate rows and, worse, spend
the document's counter on operations that already have numbers.

**Every room re-reads the log periodically, and after any reconnection.** This is the
part that makes losing a message survivable rather than permanent. It is only sound
because counter order is commit order (ADR-0005); with the plan's `bigserial` the read
could step over an operation that had not committed yet and never come back for it.

**Presence travels the same way, and nothing repairs it.** It is a second message kind
on the same channel. A lost cursor reappears on its owner's next heartbeat, and a cursor
that is ten seconds stale is worth nothing — so the safety net that operations need
would buy presence nothing at all.

### The cursor rule, which is subtler than it looks

The anti-entropy read asks for everything above a cursor, so the cursor must mean
**"everything at or below this has been applied"**. It is advanced _only_ by reading the
log — not by this instance's own writes, and not by what arrives on the bus.

That looks overcautious. It is not, and getting it wrong reintroduces exactly the bug
ADR-0005 was written to prevent, one layer up:

1. Instance A writes operation 5. The bus loses the message.
2. Instance B writes operation 6, and sets its cursor to 6.
3. B asks the log for everything above 6. Operation 5 is below it.
4. **B never sees operation 5.**

A cursor that tracked "the highest number I have seen" would do this, and the two
documents would differ permanently while every component reported itself healthy. The
cursor is therefore only ever set to the high-water mark of a _contiguous_ read.

The cost is that each repair re-reads this instance's own recent operations. Applying
them again is a no-op, the read is bounded by the repair interval, and the repair metric
counts only the operations that actually changed something — so it means "the bus
dropped this many" rather than "the log is busy".

This was found by a test, not by reasoning: `cluster.integration.test.ts` cuts the bus
while both instances are writing, which is the only arrangement that produces the
interleaving above.

### Alternatives considered

**Redis Streams instead of pub/sub.** At-least-once with replay, which would remove the
need for anti-entropy in the common case. Rejected: the operation log already provides
replay, and it is the authority on what happened. A second durable log would be a second
thing that can disagree with the first — the same objection as ADR-0006's outbox.

**Sticky sessions, so one document lives on one instance.** Simpler, and it trades the
whole problem for a worse one: a document becomes unavailable whenever its instance
restarts, and the balancer needs to understand document ids.

**Postgres `LISTEN`/`NOTIFY` as the bus.** One fewer moving part. Rejected: it couples
propagation latency to the database, has an 8 kB payload limit, and holds a connection
per instance for something Redis does better. Redis is in the plan's stack regardless.

## Consequences

- Latency in the good case is a Redis round trip; correctness in the bad case is the
  repair interval, currently five seconds. Those are separate numbers and should stay
  separate: making the bus more reliable would not remove the need for the read.
- `tandem_antientropy_repairs_total` is the honest signal for bus health. Non-zero is
  expected. A climbing rate means Redis is unhealthy, and the system is still correct.
- WebSocket tickets moved to Redis in this phase. Without sticky routing the socket
  lands on a different instance from the one that issued the ticket, so an in-process
  ticket store would refuse nearly every connection. Redemption is `GETDEL` — reading
  and then deleting would let two connections racing the same token both be admitted.
- Presence rides the same bus, as a second message kind. It is never persisted and has
  no anti-entropy: a lost cursor reappears on the sender's next heartbeat, ten seconds
  later at worst, and a cursor that is ten seconds stale is worth nothing anyway. The
  alternative — cursors that simply do not appear for anyone on another instance — is
  the kind of gap that looks like the feature is broken.
