# ADR-0015: Workspaces with per-file CRDTs

- **Status:** accepted
- **Date:** 2026-09-23
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md), [ADR-0005](0005-per-document-operation-counter.md)
- **Companion ADRs:** [ADR-0016](0016-file-tree-as-a-crdt.md), [ADR-0017](0017-protocol-v2.md)

## Context

Tandem shipped as a single-document collaborative text editor. The whole product —
schema, protocol, CRDT — is one `document`, one `SequenceDoc`, one WebSocket per open
tab. That was the right MVP shape and it delivered the properties the project was
about (a hand-written CRDT, convergence under adversarial delivery, offline editing).

The next iteration is different. The user wants to work on **a codebase**, not a
document — several files edited by several people at once, with the same live-cursor
guarantees the single document already has. That is a change in **what a user is
looking at** rather than in how the algorithm converges: the CRDT is fine, the
protocol handles it, the persistence handles it. What has to change is that a single
socket now has to carry ops for several files, and a single tab has to hold several
CRDT instances, and a single storage record has to describe more than one blob of
text.

## Decision

**A workspace is a container of files. Each file is its own CRDT sequence.**

Concretely:

1. The `documents` table becomes `workspaces`. Same columns, same auth model, same
   share and role semantics. Nothing about ownership changes.
2. A new `workspace_files` table names files by `(workspace_id, path, language)`
   with per-file bookkeeping (see below). File identity is a `file_id`, so a rename
   does not invalidate anything that points to it.
3. The `doc_ops` table becomes `file_ops` with a new `file_id` column. Every op is
   scoped to a file. The per-document operation counter from
   [ADR-0005](0005-per-document-operation-counter.md) becomes a **per-file** counter —
   same monotonic-commit-order guarantee, one counter per file rather than per
   workspace.
4. The `document_replicas` table becomes `workspace_replicas`. The version vector
   remains **per workspace**, not per file, because `seq` is per-client and
   file-independent. One VV entry per client, per workspace. Same growth curve as
   before.
5. Client-side, the tab holds a `Workspace` object that caches `SequenceDoc`
   instances by file id, on demand. Opening a new file allocates a doc; closing it
   optionally releases memory. Two files open at once are two live CRDT instances
   in the same tab.

### Why per-file rather than per-workspace CRDTs

A workspace has 20–200 files but any one edit only touches one of them. Wrapping the
whole workspace into a single CRDT would be operationally cheaper on the wire (one
socket, one stream) but would defeat the property most editors care about:

- A file's tombstone set grows only with edits to that file. Combined into a
  workspace, a busy `README.md` inflates the growth curve of the untouched
  `LICENSE`.
- Version vectors become impossible to reason about ("this client last saw ops for
  which file?"), and the per-file `op_counter` we already know how to keep sound
  becomes shared across every file.
- A stale replica ([ADR-0011](0011-tombstone-collection.md)) is stale relative to a
  file, not to a workspace — collecting one file's tombstones does not stall
  another.

Per-file scoping keeps every property the single-document design proved out. Only
routing has to grow, not the algorithm.

### Why not one workspace-wide operation counter

`op_counter` was introduced in [ADR-0005](0005-per-document-operation-counter.md) to
give anti-entropy a monotonic-commit-order it could scan. That works because writes
that race the same document serialise on `UPDATE documents SET op_counter = op_counter + n`,
producing a gapless, commit-order sequence.

Sharing one counter across a whole workspace would serialise every write in the
workspace against every other, even when they touch different files. On a busy
workspace this is a serialisability bottleneck: two people typing in two different
files fight the same row. Per-file counters keep the same guarantee at file scope,
which is where anti-entropy runs anyway.

### Why not "one document, many named regions"

A single sequence CRDT with each file laid end-to-end and a table of contents at the
start looks tempting — no new tables, no protocol change. It fails on rename and
delete: moving a file around means moving an entire range of the sequence, which the
insert/delete alphabet cannot express. And a file with no visible characters
(a newly created empty one) does not exist in the sequence at all, which breaks the
"click on the file in the explorer, get an empty editor" flow.

Files are structurally different from ranges within one document. They need their own
identities, and per-file CRDTs give that.

### Why not a distributed VFS abstraction

Automerge and some Yjs setups offer document graphs where every node can hold any
data. That is the general solution. The specific one here — files each with a
sequence — is what an IDE actually uses; the general one is a Turing tarpit that
would double the complexity of the whole client.

## The concrete data model

### `workspaces`

Same as the current `documents` table, renamed:

```sql
CREATE TABLE workspaces (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id),
  title TEXT NOT NULL DEFAULT 'Untitled workspace',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

Members and share links move over unchanged, with tables renamed
(`document_members` → `workspace_members`, `document_share_links` →
`workspace_share_links`). Same columns.

### `workspace_files`

```sql
CREATE TABLE workspace_files (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  language TEXT,                     -- 'typescript', 'python', 'markdown', or NULL
  op_counter BIGINT NOT NULL DEFAULT 0,
  deleted_at TIMESTAMPTZ,            -- soft delete; see ADR-0016
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, path) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX ON workspace_files (workspace_id) WHERE deleted_at IS NULL;
```

The `DEFERRABLE INITIALLY DEFERRED` unique constraint is there so an atomic swap
(rename A → tmp; rename B → A; rename tmp → B) inside one transaction does not
trip on the intermediate state, which the file-tree CRDT relies on.

### `file_ops`

The current `doc_ops` renamed, with a `file_id`:

```sql
CREATE TABLE file_ops (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  file_id UUID NOT NULL REFERENCES workspace_files(id) ON DELETE CASCADE,
  op_counter BIGINT NOT NULL,
  client TEXT NOT NULL,
  seq BIGINT NOT NULL,
  kind SMALLINT NOT NULL,             -- 0 insert, 1 delete-range
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (file_id, op_counter)
);

CREATE INDEX ON file_ops (workspace_id, op_counter);
```

Two indexes matter. The primary key `(file_id, op_counter)` is what anti-entropy
scans per file. The secondary `(workspace_id, op_counter)` supports the
"give me every op in this workspace after global cursor X" query the cluster bus
falls back to when it wants a workspace-wide catch-up.

### `workspace_replicas`

Renamed from `document_replicas`. The `version_vector` column stays exactly the
same — a `Record<ClientId, number>` — but the vector now describes **every op the
replica has integrated across every file in this workspace**. That is fine: `seq` is
per-client, file-independent. If client A wrote seqs 0–10 across three files, the
VV entry `{"A": 11}` says "A has produced 11 ops in this workspace, we have them
all" whether they landed in one file or three.

### Anti-entropy sketch

The sweep loop becomes:

```
for each open file in this room:
    read file_ops WHERE file_id = X AND op_counter > cursor[file_id]
    replay them to the in-memory Doc for X
    persist the new cursor
```

The bus message ([ADR-0007](0007-cluster-bus-and-anti-entropy.md)) grows a `file_id`
so instances can route the update to the right in-memory Doc.

## Consequences

- **Correctness.** The property tests that guard convergence run per-file with no
  algorithmic changes. The differential harness (v0 vs v1 vs v2) runs per-file. The
  simulator runs per-file scenarios and can also be extended to cross-file drills,
  though nothing in the algorithm requires that — a file is an island.
- **Backwards compatibility.** None. The wire format changes, the DB schema changes,
  storage keys change. See [ADR-0017](0017-protocol-v2.md) for the protocol side
  and the migration story. Since the project has no live deployment, a clean cut is
  cheaper than a bridge.
- **Memory in a tab.** Each open file is one CRDT instance. A 200-file open workspace
  is 200 instances, which is not a scenario a portfolio piece needs to defend, but
  the design tolerates a soft cap ("keep the last 30 opened alive; discard the rest,
  reload from IndexedDB on next click"). This becomes a follow-up as soon as anyone
  reports it as a problem.
- **Presence** ([ADR-0004 continued]). The awareness state grows a `file_id`, so
  "who is where" now has enough information to say "Alice is in `src/App.tsx` at
  line 42". A peer with no `file_id` is between files.
- **Tombstone collection** ([ADR-0011](0011-tombstone-collection.md)) works file by
  file. `stability_frontier` becomes a per-file computation. Files a replica has
  never opened do not contribute a VV entry to any file's frontier — this is the
  same "no signal is still a signal" caveat that already applied at document scope.
- **Comments** ([ADR-0012](0012-comments-anchored-to-crdt-identities.md)) attach to
  a file, not a workspace. A cross-file thread is a product decision that this
  design does not preclude and does not build.
