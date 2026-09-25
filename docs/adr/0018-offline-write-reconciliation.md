# ADR-0018: Offline write reconciliation on file.snapshot

- **Status:** accepted
- **Date:** 2026-09-25

## Context

The v2 client keeps one `SequenceDoc` per open file. When the socket comes up
(or comes back up after a drop) the server sends a `file.snapshot` with the
authoritative bytes for each open file. The pre-Tur-5c handler replaced the
local doc outright:

```ts
const doc = SequenceDoc.decodeState(bytes, this.clientId);
this.#docs.set(fileId, doc);
```

Two properties of the existing design meant offline keystrokes went missing:

1. `WorkspaceClient.sendFileUpdate` drops updates while the socket is not
   `synced` (see `client.ts:238`). The comment there is honest: _"Dropped
   while offline — the update lives in the caller's SequenceDoc and the next
   handshake's `sv` will tell the server exactly what to catch us up on."_
   So the only place a local unacked op ever exists is the local doc.

2. `restore()` from Tur 5b rehydrates that doc from IndexedDB before the
   socket goes up, so a reload preserves offline text through to reconnect.

Together, this meant a real user could type into a file while offline (or
during the reconnect gap) and the text would show up on their screen, get
saved to IndexedDB, survive a refresh — then vanish the moment the socket
finished its handshake and the server's snapshot arrived.

## Decision

On every `file.snapshot`, if there is already a doc for that file, extract
the local ops the incoming snapshot does not know about and integrate them
into the fresh server doc before installing it. Then re-send those ops as a
`file.update` so the server converges too.

```ts
const nextDoc = SequenceDoc.decodeState(bytes, this.clientId);
const existing = this.#docs.get(fileId);
let reconciled: Update | null = null;
if (existing !== undefined) {
  const localOnly = existing.updateSince(nextDoc.versionVector());
  if (localOnly.inserts.length > 0 || localOnly.deletes.length > 0) {
    nextDoc.applyUpdate(localOnly);
    reconciled = localOnly;
  }
}
this.#docs.set(fileId, nextDoc);
options.onFileChange?.(fileId, []);
if (reconciled !== null) this.#client.sendFileUpdate(fileId, reconciled);
```

Nothing about the CRDT algorithm (ADR-0002) or the wire protocol (ADR-0017)
changes: `updateSince` and `applyUpdate` are the CRDT's own primitives, and
the re-sent update rides the existing `file.update` message.

### Alternatives considered

- **Buffer unacked ops in `WorkspaceClient` and resend on reconnect.** The
  buffer would duplicate what the local doc already holds and force us to
  version an "unacked queue" that survives page reloads (IndexedDB again).
  The doc already is that buffer, so the fix belongs where the merge does.
- **Change the server so `file.snapshot` is a delta relative to the client's
  `sv`.** This is a real wire-protocol change (ADR-0017) and needs the
  server to remember every past state per client. `updateSince` on the
  client is the same computation without any server change.
- **Do not reconcile; document that offline is read-only until the reply.**
  Contradicts the app's headline claim ("Runs offline. The tab is a full
  replica").

## Consequences

**Makes easier.** Typing during a reconnect gap now behaves as advertised.
The `restore()` docstring can finally say "offline writes are durable"
without a caveat. E2E tests can exercise the "type, disconnect, reconnect,
text stays" scenario deterministically.

**Makes harder.** The `#deleteRanges` returned by `updateSince` are the
doc's _full_ delete set, not just the local ones. Ops the server already
integrated may be replayed inside the outgoing `file.update`; the CRDT is
idempotent so this is correct but it is wire overhead. Left as a follow-up
(see below).

**Failure mode kept honest.** If a reconciled insert's origin has been
collected on the server (ADR-0011), `applyUpdate` throws
`CollectedOriginError`. That op is lost regardless — no data path preserves
it. The client swallows the throw so the reader keeps moving with server
truth instead of crashing the tab.

**Follow-ups.**

- ~~Filter the reconciled `Update` to _just this client's_ delete ranges, so
  reconnects do not resend history the server already has.~~ **Done.** The
  handler now narrows outgoing deletes to ranges with
  `client === this.clientId`; other peers' deletes stay in the local doc
  and reach the server through their own owners' reconciliation on their
  next reconnect. The insert side is already vv-filtered by `updateSince`
  itself, so it needs no extra pass.
- Consider a `file.reconcile.ack` (or reuse `file.ack`) to prove the server
  received the merged ops, so a persistent offline replica knows to stop
  resending them across sessions.
- If the offline set grows large enough that `updateSince` returns tens of
  thousands of ops, splitting the outgoing update across `file.update`
  frames will matter for latency.
