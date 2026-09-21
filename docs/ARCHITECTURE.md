# Architecture

How a keystroke becomes durable text on everyone else's screen, and what happens when
each part of that path fails.

This document explains the system as it is. Why each choice was made — including the ones
that were made twice — is in the [ADRs](adr/), and they are linked from the places where
the reasoning matters.

## The shape of it

```mermaid
flowchart TB
    subgraph Browser["Browser tab — one replica"]
        CM[CodeMirror 6] <--> COLLAB[collab extension]
        COLLAB <--> DOC[("Doc (v2)<br/>in memory")]
        DOC --> IDB[(IndexedDB<br/>snapshot)]
        DOC <--> SYNC[SyncClient]
    end

    SYNC <-->|WebSocket, JSON| CADDY[Caddy<br/>least_conn]

    subgraph Cluster["Three instances, no shared memory"]
        CADDY --> S1[server-1]
        CADDY --> S2[server-2]
        CADDY --> S3[server-3]
    end

    S1 <--> REDIS{{Redis pub/sub<br/>one channel per document}}
    S2 <--> REDIS
    S3 <--> REDIS

    S1 --> PG[(Postgres)]
    S2 --> PG
    S3 --> PG
    PG -.->|anti-entropy, every 5s| S1
    PG -.-> S2
    PG -.-> S3
```

Each browser tab is a full replica: it holds the whole document as a CRDT and can edit it
with no server at all. Each server instance is also a replica of every document it is
currently serving, which is what lets it answer a reconnecting client precisely rather
than resending everything.

Nothing in the middle is authoritative over the text. Postgres is authoritative over
_what happened_ — the operation log — and the text is whatever those operations converge
to, which is the same everywhere by construction.

## The CRDT, in one page

Every character is an element with an identity: `(clientId, seq)`, a Lamport timestamp,
and an **origin** — the id of the character it was typed after. The document is those
elements in one agreed order.

Ordering rule, from [ADR-0002](adr/0002-rga-sequence-crdt.md): a new element goes
immediately after its origin, and is then pushed right past every sibling whose
`(lamport, clientId)` key is larger, stopping at the first smaller one. Because every
element's Lamport timestamp exceeds its origin's, skipping a larger sibling skips that
sibling's whole subtree, and the scan can never run past the end of the origin's subtree.
That is what makes the rule terminate and what makes it agree on every replica.

One element is **one UTF-16 code unit**, because that is what CodeMirror indexes with. A
surrogate pair is therefore two elements, and a concurrent insert can land between them —
which is why snapshots are WTF-8 rather than UTF-8 ([ADR-0010](adr/0010-binary-snapshot-format.md)).

**Deletes are a separate set.** A delete records ids, not positions, so it can always be
applied immediately: a character that has not arrived yet is simply born deleted. That
means a delete can never block, and it is why the delete set is sent in full on every
handshake — the version vector tracks inserts only.

The shipping implementation is `v2`: run-length blocks in an order-statistic tree. It is
checked against `v0`, the deliberately-simple reference, by driving both through the same
randomised scripts and requiring identical output. See [BENCHMARKS.md](BENCHMARKS.md).

## The write path

What happens between pressing a key and the character being durable:

```mermaid
sequenceDiagram
    participant U as You
    participant E as CodeMirror
    participant D as Doc (your replica)
    participant W as SyncClient
    participant S as server-N
    participant P as Postgres
    participant R as Redis
    participant O as Someone else

    U->>E: type "x"
    E->>D: insert(index, "x")
    D-->>E: applied locally, immediately
    Note over E: The editor never waits for the server
    D->>W: update { inserts: [...] }
    W->>S: {"t":"update","mid":7,...}
    S->>S: role check, own-clientId check, size check
    S->>S: apply to the room's replica
    S->>P: batched insert + counter bump, one transaction
    P-->>S: global_seq
    S-->>W: {"t":"ack","mid":7}
    S->>R: publish (with global_seq)
    R->>O: other instances apply to memory only
    O-->>U: appears on their screen
```

Three things in that diagram are load-bearing.

**The local edit does not wait.** The editor applies the change to its own replica and
renders it. Everything after that is replication, and it can be slow or fail without the
typing experience changing.

**The ack comes after the commit, not before.** A client treats an operation as unsent
until it is acknowledged, so an ack that arrived before the row was durable would let the
client forget work the server had not kept. The ack is the client's permission to stop
worrying.

**The broadcast carries `global_seq`.** Without it a receiving instance has the operations
but no way to know how far it has caught up, and re-reads them from Postgres on its next
sweep. See [ADR-0007](adr/0007-cluster-bus-and-anti-entropy.md).

Operations are batched — 20 ms or 100 operations, whichever comes first — so a burst of
typing is one transaction rather than one per keystroke.

## The handshake

A browser cannot set headers on a WebSocket, so the socket cannot carry the session
cookie's authority by itself.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as HTTP (any instance)
    participant W as WebSocket (any instance)

    C->>H: POST /ws-ticket  (cookie + Origin checked)
    H-->>C: { ticket }  — 30 seconds, single use, stored in Redis
    C->>W: open socket
    C->>W: join { v, docId, clientId, sv, ticket }
    W->>W: redeem ticket (GETDEL), check membership and role
    W->>W: check this clientId belongs to this user
    W-->>C: sync { role, update: everything you are missing, sv }
```

The ticket lives in Redis rather than in one process's memory because the socket usually
lands on a different instance from the one that issued it — there is no sticky routing.
Redemption is `GETDEL`, so two connections racing the same token cannot both be admitted.

`sv` is the client's version vector. The server answers with exactly what that vector is
missing, which is what makes reconnecting after an hour offline cheap rather than a full
download.

**The replica id is claimed.** A `clientId` is bound in `doc_replicas` to the first user
who used it, and a join presenting somebody else's is refused. Without that, one client
could forge operations under another's identity and corrupt that replica's sequence.

## Working offline

The whole document is in the tab, so editing offline is not a special mode — it is the
normal path with the network step failing.

The replica is written to IndexedDB on a 100 ms debounce. When the page goes away, it is
also written synchronously to `localStorage`, because an unloading page does not get to
finish an IndexedDB transaction and the asynchronous write dies with it
([ADR-0008](adr/0008-a-closing-page-cannot-finish-an-indexeddb-write.md)). On load both
sources are merged, and there is deliberately no rule for deciding which is newer:
merging two states of the same CRDT is commutative.

What is **not** stored is a queue of unsent messages. The version vector in the handshake
already tells the server exactly what it is missing, so an outbox would be a second
mechanism that can disagree with the first ([ADR-0006](adr/0006-local-state-instead-of-an-outbox.md)).

## Scaling

Three instances, no sticky routing, no shared memory. Two people editing the same
document routinely land on different servers, and each server holds its own replica of
every document it is serving.

Replication between them is Redis pub/sub, one channel per document. Pub/sub is
**at-most-once**: a message published while a subscriber is reconnecting is simply gone,
and neither side can detect it.

So the bus is for latency, and the operation log is the safety net. Every room re-reads
the log every five seconds and after any reconnection, and applies whatever it missed.
The cursor for that read is advanced **only by log reads** — never by the instance's own
writes — because advancing it locally lets an instance step over an operation another
instance committed below its high-water mark and never come back for it.

That last rule is subtle enough that it was found by a test rather than by reasoning, and
the test is still there: `cluster.integration.test.ts` cuts the bus while both instances
are writing.

Rooms are evicted when idle, which is what stops memory growing with the number of
documents ever opened rather than the number currently in use.

## Failure modes

| what fails                 | what happens                                                                         | what it costs                            |
| -------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------- |
| the network, from one tab  | editing continues locally; the client notices within 12 s via its own ping           | nothing, until the tab is closed         |
| a server instance          | Caddy takes it out of rotation in ~5 s; clients reconnect and resync from their `sv` | measured: no operations lost             |
| Redis                      | instances stop hearing each other; anti-entropy repairs from the log within 5 s      | latency, measured at p95 22 s under load |
| Postgres                   | writes fail, acks stop, clients keep their work and retry                            | no acknowledged work is lost             |
| a tab closed mid-keystroke | the synchronous journal carries the last edits                                       | nothing, unless storage refuses          |

The one that is not in the table is **two instances disagreeing permanently**. That is
the failure the design exists to prevent, and the reason the log is authoritative rather
than the bus.

## What is deliberately not here

- **No operational transformation.** The convergence argument is structural rather than a
  set of transformation cases that have to be complete.
- **No tombstone collection.** Deleted characters are kept for ever, which is why they
  count towards the document size limit. Collecting them safely needs causal stability
  and is the first thing worth building next.
- **No binary wire protocol.** Snapshots are binary; the WebSocket messages are still
  JSON, because they are individual operations where the per-message overhead is a few
  bytes and inspectability is worth more ([ADR-0004](adr/0004-json-wire-protocol.md)).
- **No rich text.** Plain text only. Attributes over a sequence CRDT are a different
  problem, not a bigger version of this one.

## Where to look in the code

| area                     | path                                 |
| ------------------------ | ------------------------------------ |
| the CRDT, reference      | `packages/crdt/src/reference/doc.ts` |
| the CRDT, what ships     | `packages/crdt/src/v2/`              |
| snapshot format          | `packages/crdt/src/binary/`          |
| wire protocol + limits   | `packages/protocol/src/`             |
| connection state machine | `apps/server/src/ws/connection.ts`   |
| a document in memory     | `apps/server/src/docs/room.ts`       |
| persistence              | `apps/server/src/docs/store.ts`      |
| cluster bus              | `apps/server/src/cluster/bus.ts`     |
| editor integration       | `apps/web/src/editor/collab.ts`      |
| offline storage          | `apps/web/src/offline/`              |
