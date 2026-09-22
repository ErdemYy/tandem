# ADR-0014: Orphaned-replica recovery with Web Locks

- **Status:** accepted
- **Date:** 2026-09-22
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md), [ADR-0008](0008-a-closing-page-cannot-finish-an-indexeddb-write.md)

## Context

Each browser tab is a full CRDT replica. Before this change, the rule was that every
tab generated a fresh `clientId` on load and kept it in `sessionStorage` so a reload
would keep the same replica identity. That was **correct**: two tabs sharing one id
would assign the same `seq` to different characters, which corrupts the document
rather than merely confusing it, so the strict "never share an id" rule prevented an
entire class of bug.

It had two operational costs, though.

1. **The version vector grew per tab open.** A busy user accumulates hundreds of
   replica ids over a month. The full VV goes down the wire on every reconnect and
   every restore, and long-lived documents were paying to enumerate replicas nobody
   uses any more.
2. **Orphaned offline work was invisible to a fresh tab.** If a tab crashed mid-
   session with unsynced offline edits still in its IndexedDB record, the next tab
   this user opened for the same document could not find them — it had a different
   id, so it looked at a different record. The localStorage journal (added in
   [ADR-0008](0008-a-closing-page-cannot-finish-an-indexeddb-write.md)) rescued
   graceful closes, because closing a page fires `pagehide` and the journal is
   synchronous. A crashed process does not fire `pagehide`.

Both problems are the same problem stated twice: the id is scoped to the tab, not to
the (user, document) pair, so **one user viewing one document from a normal browser
looks like N replicas** to everything downstream.

## Decision

**Use a Web Lock to guarantee at most one tab per (user, document) is the primary,
and give the primary a persistent id from `localStorage`. Non-primary tabs fall back
to the previous ephemeral-id behaviour, unchanged.**

The lock name is `tandem.replica.<userId>.<docId>`. The persistent id key is
`tandem.replica.persistent.<userId>.<docId>`. Both are scoped so two users sharing a
browser never share an id.

The lock is held for the lifetime of the page's replica setup — from the moment the
editor mounts to the moment it unmounts. `navigator.locks.request` with
`ifAvailable: true` gives a single-event-loop answer: either "you are primary" or
"someone else already is", never a wait. So a second tab never blocks; it simply
takes the ephemeral path, exactly as before.

### The two paths, side by side

| Tab     | `clientId` source                          | IndexedDB record              | On tab close                              |
| ------- | ------------------------------------------ | ----------------------------- | ----------------------------------------- |
| primary | `localStorage`, persistent across sessions | one record, reused every time | lock released; next tab of same user wins |
| shadow  | `sessionStorage`, new per tab              | new record per shadow         | record and id both discarded              |

The two paths converge on the CRDT: both are just replicas. Two tabs of one user
still edit through the socket like anyone else, and the server neither knows nor
cares which is primary. The primary's persistent id is what makes orphaned recovery
work; the ephemeral id path is what keeps a busy multi-tab user from stepping on
their own edits.

### Fallback

On a browser without Web Locks — very old Safari, some WebViews, private-browsing
modes that refuse `navigator.locks` outright — the function returns an ephemeral
lease immediately. The user gets the pre-ADR behaviour exactly, no error and no
banner: a fresh replica id per tab, `sessionStorage` for reload persistence.

### The stale-replica handler

The replica-lease change touches
[ADR-0011](0011-tombstone-collection.md)'s stale-replica path in one specific way.
When the server tells the client its ops are anchored to collected characters and
sends it back to start over, both storage entries have to be cleared — the ephemeral
one _and_ the persistent one — because the caller does not know which was in use. A
single `localStorage.removeItem` call handles the primary case; the pre-existing
`sessionStorage.removeItem` handles the shadow one.

## What was rejected

- **A `BroadcastChannel` proxy where the shadow tab ships its edits to the primary
  and shows the primary's state.** More faithful to the spirit of "one replica per
  user", but the additional message hop is a new source of latency, and the shadow
  tab becomes read-only or unresponsive if the primary is slow. The current CRDT
  already handles multiple concurrent replicas correctly, so a second replica is not
  incorrect — only slightly larger.
- **A single fixed id per user, ignoring the document.** Simpler and would also give
  orphaned recovery, but breaks the current "the server binds a replica id to a
  document" invariant — a user editing three documents with one id would have their
  operations for one collide with another across a reload.
- **A `beforeunload` handshake to serialise tab close.** Would let a graceful close
  hand the persistent id straight to another already-open tab. `beforeunload` is
  best-effort and does not fire on process crash, which is exactly the case this
  change exists to handle.

## Consequences

- **Same user, same document, reopened after a crash: the offline work is there.**
  The persistent id is stable, the IndexedDB record is keyed by it, and the next tab
  reads exactly what the previous one wrote. This is the "orphaned replica" recovery
  the plan called out.
- **Version vector growth is bounded per user per document, not per tab open.** One
  entry per user, per document, forever. Multi-tab users still contribute one
  ephemeral entry per concurrent tab, but those go away when their tabs do.
- **No wire-format change.** The server sees the persistent id the same way it saw
  ephemeral ones — a `clientId` string. The join handshake, the version vector, the
  `staleReplica` failure all continue to work byte for byte.
- **The lease is a real API surface.** It has an async `release()` because the tests
  need to be able to wait for the lock to actually be gone before asking for it
  again. React cleanup ignores the promise, which is fine.
- **A second concurrent tab is not different from before.** It uses a fresh
  ephemeral id, gets its own IndexedDB record, and merges normally. The change costs
  nothing here.
- **The rejected `BroadcastChannel` design is still on the table** if a future case
  wants strict "one replica per user" semantics — the lock is already in place to
  hand identity around, and the shadow tab would only need a proxy layer above it.
