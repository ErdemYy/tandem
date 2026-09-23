# ADR-0017: Protocol v2 — workspaces on the wire

- **Status:** accepted
- **Date:** 2026-09-23
- **Builds on:** [ADR-0004](0004-json-wire-protocol.md), [ADR-0015](0015-workspaces-with-per-file-crdts.md), [ADR-0016](0016-file-tree-as-a-crdt.md)

## Context

The v1 protocol ([ADR-0004](0004-json-wire-protocol.md)) is scoped to a single
document: `join` names one `docId`, ops carry no file information, presence names
one cursor. Workspaces ([ADR-0015](0015-workspaces-with-per-file-crdts.md)) and the
file-tree CRDT ([ADR-0016](0016-file-tree-as-a-crdt.md)) need more than that on the
wire: several files per socket, tree operations alongside content ops, presence that
says which file a person is in.

The v1 protocol was called out as versioned specifically so this could happen
([ADR-0004](0004-json-wire-protocol.md) reserves the `v:` field for exactly this).

## Decision

**Bump `PROTOCOL_VERSION` to `2`. Rewrite the message set around workspaces. Break
v1 clients — there are no v1 clients in the wild.**

### The message set, in one page

Everything discriminated by `t:`. Every message carries `v: 2` implicitly (the
handshake asserts version once; every subsequent message inherits).

**Client → server**

| `t`              | Payload                                                   | Meaning                                                  |
| ---------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| `workspace.join` | `{ workspaceId, clientId, versionVector, openFileIds[] }` | Attach to a workspace                                    |
| `file.open`      | `{ fileId }`                                              | "I opened this file; send me what I'm missing"           |
| `file.close`     | `{ fileId }`                                              | "I closed this file; stop routing me its ops"            |
| `file.update`    | `{ fileId, inserts[], deletes[] }`                        | Content edits for one file                               |
| `tree.update`    | `{ ops[] }` (each op = `FileTreeOp`)                      | File-tree edits (create / rename / setLanguage / delete) |
| `awareness`      | `{ fileId?, state: AwarenessState }`                      | Presence; `fileId` omitted means "between files"         |
| `ping`           | `{ sv? }`                                                 | Keepalive, same as v1 with `sv` still optional           |

**Server → client**

| `t`              | Payload                                              | Meaning                                             |
| ---------------- | ---------------------------------------------------- | --------------------------------------------------- |
| `workspace.sync` | `{ workspaceId, role, files[], tree[], peers[] }`    | The reply to `workspace.join`                       |
| `file.snapshot`  | `{ fileId, snapshot, missingDeletes[] }`             | The reply to `file.open`                            |
| `file.update`    | `{ fileId, inserts[], deletes[], from: clientId }`   | Content update from another replica                 |
| `tree.update`    | `{ ops[], from: clientId }`                          | File-tree update from another replica               |
| `file.ack`       | `{ fileId, upTo: seq }`                              | "I've persisted your ops up to `seq` for this file" |
| `awareness`      | `{ fileId?, from: clientId, state: AwarenessState }` | Presence from another replica                       |
| `awareness.gone` | `{ from: clientId }`                                 | Peer left the workspace                             |
| `error`          | `{ code, message }`                                  | Same error taxonomy, extended for workspace scope   |

`AwarenessState` grows a `fileId` field so a cursor is anchored to a file. Same
`OpRef` inside, unchanged. A peer with no `fileId` has closed every file — the UI
shows them in the peer list but without a location.

### Why `openFileIds[]` on `workspace.join`

A client that just reloaded a tab is asking the server for two things at once: the
tree it already knows about (so it can catch up on renames it missed) and the files
it had open (so it can catch up on content edits). Batching both into the `join`
avoids a round-trip storm on reload — the server can pack the tree, the
per-file summaries, and even the peers into one `workspace.sync` reply.

The `versionVector` describes **workspace-wide** knowledge: every `seq` from every
client the caller has integrated across every file. That is the same VV the existing
protocol carries — this section only reiterates it for readers who did not read
[ADR-0015](0015-workspaces-with-per-file-crdts.md) first.

### Why per-file `file.snapshot` (not batched)

A workspace with 200 files, most of them not currently open, should not be
serialised on every join. The `workspace.sync` reply carries **summaries** (file id,
path, language, latest op counter) but not content. Content arrives file by file as
`file.snapshot` on `file.open`, which is what a code editor already asks for — it
does not read files it has not been asked to display.

### Why no changes to the JSON-vs-binary decision

The wire format stays JSON for the reasons in
[ADR-0004](0004-json-wire-protocol.md), even for the new envelopes. The binary
snapshot format ([ADR-0010](0010-binary-snapshot-format.md)) applies inside the
`file.snapshot` payload — that field is a Base64-encoded binary blob when the
server picks the binary format, or an escaped JSON string when it picks the JSON
format, chosen exactly as before.

### Errors

The v1 error taxonomy adds:

| code                | Meaning                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `workspaceNotFound` | The join names a workspace that does not exist or you can't see                                             |
| `fileNotFound`      | `file.open`/`file.update` names an unknown or deleted file                                                  |
| `fileCollision`     | A `tree.update` `create` had a client-supplied `fileId` collision (should not happen; kept as a safety net) |

Existing errors — `staleReplica` (ADR-0011), `unauthorized`, `protocolMismatch` —
carry over unchanged.

### Backwards compatibility

None. The `handshake` step (WebSocket ticket exchange, ADR-0003 style) asserts the
protocol version. A v1 client trying to reach a v2 server gets `protocolMismatch` on
its first message and closes. A v2 client hitting a v1 server would fail the same
way, but there are no v1 servers to hit.

The v1 code — the messages, the handlers, the WebSocket routes — is deleted rather
than deprecated. The reason is the same as ADR-0007's take on Redis: keeping two
codepaths alive for a portfolio piece is a maintenance liability nobody was going to
pay off.

## Consequences

- **Every mention of "document"** in the protocol becomes "workspace" or "file".
  Grep-and-replace catches most of it; the rest is per-file scoping in handlers.
- **Zod schemas.** `packages/protocol/src/messages.ts` grows a v2 section. All the
  new schemas are exported; the discriminated union is regenerated from them. Type
  inference gives the server and client an updated message tagged union with zero
  runtime cost.
- **Testing.** The differential harness for the sequence CRDT is untouched
  (per-file). The wire tests grow a workspace scenario:
  - Two clients, two files each, forward and backward typing, adversarial
    delivery.
  - Concurrent tree ops with concurrent content ops on the same files.
  - A `staleReplica` after a workspace is idle enough for tombstone collection
    on some files but not others.
- **Migration story.** No live deployment. The schema migration (see
  [ADR-0015](0015-workspaces-with-per-file-crdts.md)) is one script; the wire
  format changes atomically with the server deploy.
