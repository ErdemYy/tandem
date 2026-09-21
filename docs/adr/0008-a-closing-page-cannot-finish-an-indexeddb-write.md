# ADR-0008: A closing page cannot finish an IndexedDB write

- **Status:** accepted
- **Date:** 2026-09-21
- **Builds on:** [ADR-0006](0006-local-state-instead-of-an-outbox.md)

## Context

The replica is written to IndexedDB on a 100 ms debounce, and the page flushes on
`pagehide` and `visibilitychange` so that a tab which is going away does not take the
last interval's keystrokes with it. That flush was written as an ordinary asynchronous
write, with a comment claiming a closing tab has milliseconds to spare.

It does not. `pagehide` returns immediately, and the page is torn down with its pending
IndexedDB transactions still in flight. The flush starts a write that never commits, and
nothing reports a failure — `save` resolves, the page is gone, and the data is not there.

This was found by the end-to-end suite, running against the deployed cluster. The test
types `online. `, waits for the document to be acknowledged by the server, reloads with
the connection blocked, and expects the text back from local storage. It failed roughly
half the time, one character short.

Measuring it made the shape clear. Sampling the stored replica at the instant the UI
reports "Saved":

```
at-saved="online."   after-400ms="online. "
at-saved="online. "  after-400ms="online. "
at-saved="online"    after-400ms="online. "
```

Two things are true at once, and only their combination loses data. "Saved" is about the
server, so it says nothing about the local write — the snapshot trails by up to a
debounce interval, which is by design. And the flush meant to close that gap does not
survive the unload. Either alone is harmless; together they lose the last keystrokes of
a tab that is closed right after typing.

That window is narrow, and while the connection is up the server holds the same edits, so
a reconnecting client repairs itself. It matters because of exactly the case this whole
subsystem exists for: **edits made offline, where the local copy is the only copy.**

## Decision

**Keep IndexedDB as the store, and add a synchronous `localStorage` journal for the
moment the page is going away.**

`localStorage` is the only storage a browser offers that has either happened or not by
the time the call returns. It is unsuitable as the primary store — 5 MB shared across
the origin, string-only, and it blocks the main thread — so it holds only what the
debounce has not written yet, as base64.

On load both sources are read, and **both are merged**. There is deliberately no rule
for deciding which is newer: merging two states of the same CRDT is commutative, so the
result holds whatever either of them survived with, and being wrong about the order is
not a failure mode that exists. This is the one place where the cost of writing a CRDT
by hand pays for itself in a way a timestamp comparison never could.

The journal is cleared by the next IndexedDB write that is at least as new as it. That
comparison is not free: writes are chained, so a write already encoded and in flight can
finish _after_ a later journal write and must not clear it. A revision counter, read at
encode time rather than at call time, decides. `does not let an older write clear a newer
journal` pins it.

### Alternatives considered

**Shorten the debounce.** Narrows the window, never closes it, and spends an encode per
keystroke to do it. The failure would become rarer and therefore harder to find.

**`navigator.sendBeacon` to the server.** Wrong direction: it needs a network, and the
case that matters is the one with no network.

**Block in `pagehide` until the write resolves.** Not possible — there is no synchronous
IndexedDB, and busy-waiting does not let its callbacks run.

**Accept the loss and change the test.** The test asserts the product's central promise,
that offline work survives. It was right to fail.

## Consequences

- Durability no longer depends on the page getting time it does not have. The remaining
  exposure is a `localStorage` write that throws — quota, or private browsing — which
  returns the behaviour to what it was before rather than making anything worse.
- A large document may not fit the quota. The write fails quietly and costs the last
  debounce interval; it is not worth failing a page load over.
- Restoring from a journal schedules an immediate write, so the snapshot catches up and
  the journal is cleared. Without that the same keystrokes would be carried forward,
  re-merged on every load, for the life of the replica.
- Two storage mechanisms now hold replica state, which is the kind of duplication
  ADR-0006 argued against for the outbox. The difference is that these two cannot
  disagree: one is a strict fallback for the other and the merge is exact.
