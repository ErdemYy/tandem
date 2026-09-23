# ADR-0016: The file tree is a CRDT

- **Status:** accepted
- **Date:** 2026-09-23
- **Builds on:** [ADR-0002](0002-rga-sequence-crdt.md), [ADR-0015](0015-workspaces-with-per-file-crdts.md)

## Context

[ADR-0015](0015-workspaces-with-per-file-crdts.md) says a workspace is a container
of files, each of which is its own sequence CRDT. That leaves the container itself
unspecified. Four people editing the file tree — creating, renaming, deleting files —
concurrently, offline, while a colleague is also creating a file with the same
intended name, needs a story that converges.

The two designs considered:

1. **REST + last-write-wins**: file tree operations go through HTTP, the server
   arbitrates, and concurrent renames to the same path get "already taken" back.
   A day of work, converges as long as everyone is online, has visible weirdness
   under a partition.
2. **The file tree is itself a CRDT**: file entries are records, each field is an
   LWW-register keyed by Lamport time, delete is a tombstone. Renames commute.
   Three days of work, converges under adversarial delivery, no server arbitration.

The project's principle throughout — [ADR-0002](0002-rga-sequence-crdt.md),
[ADR-0007](0007-cluster-bus-and-anti-entropy.md) — is that convergence is
non-negotiable and correctness under partition is not something to bolt on later.
Design 2 is what the rest of the codebase would want.

## Decision

**A workspace's file tree is a CRDT of file records. Each field on each record is an
LWW-register with a Lamport timestamp; deletion is a tombstone.**

### The shape

A file record:

```ts
interface FileRecord {
  readonly id: FileId; // stable, assigned at create time; never reused
  readonly createdBy: ClientId;
  path: LWWRegister<string>; // '/src/App.tsx'
  language: LWWRegister<string | null>;
  deleted: boolean; // once true, stays true
  deletedAt: Lamport | null;
}

interface LWWRegister<T> {
  value: T;
  lamport: number;
  client: ClientId; // tie-breaks equal lamports
}
```

`file_id` is opaque and assigned client-side at creation. It never changes — a rename
does not create a new file, a move does not create a new file. Anything that points
at a file (comments, presence, editor tabs, open editor tabs, the `file_ops` table)
holds the `file_id`, never the path.

### The operations

Four kinds. Each carries a Lamport timestamp from the same clock the sequence CRDT
uses, so a file-tree op ordered by Lamport interleaves correctly with content ops.

```ts
type FileTreeOp =
  | {
      t: 'file.create';
      id: FileId;
      path: string;
      language: string | null;
      lamport: number;
      client: ClientId;
    }
  | { t: 'file.rename'; id: FileId; path: string; lamport: number; client: ClientId }
  | {
      t: 'file.setLanguage';
      id: FileId;
      language: string | null;
      lamport: number;
      client: ClientId;
    }
  | { t: 'file.delete'; id: FileId; lamport: number; client: ClientId };
```

### Integration rules

**Create.** A `file.create` for an `id` never seen before creates the record. A
`file.create` for an existing `id` is a no-op (idempotent). Two clients cannot
concurrently create the same `file_id` because ids are generated with enough entropy
to collide only under adversarial construction — a `nanoid(16)` used for creation
gives 128 bits, same as a UUID, and any collision is a bug not a race.

**Rename.** `file.rename` updates the `path` register only if the incoming
`(lamport, client)` is strictly greater than the current one. Strict comparison
means "same lamport and same client" is not treated as new — it is a redelivery.

**Set language.** Same rule as rename, on the `language` register.

**Delete.** Sets `deleted = true` unconditionally, and the tombstone stamp
(`deletedAt`) follows the same LWW rule — two concurrent deletes converge on the
one with the greater `(lamport, client)`. `deleted` itself is monotonic: once
true, no `file.rename` or `file.setLanguage` clears it. Those two do still hit
their own registers under the ordinary LWW rule, though, so replicas that see the
same set of ops in different orders end on the same `path` and `language`
registers — dropping the register updates on a tombstone would make the final
state depend on delivery order, which is exactly what convergence forbids. The
file is invisible either way; the register is bookkeeping.

### Concurrent same-path creation

Two clients offline, both create `/src/index.ts`. When they sync:

- Both records survive (they are different `file_id`s).
- Both have `path = '/src/index.ts'` but the register comparison picks a winner by
  `(lamport, client)`.
- The **loser's path stays** in its LWW-register. Nothing at the CRDT level renames
  it. The client UI decides: it detects the collision (two visible files at the
  same path) and issues a `file.rename` on the loser (usually the LWW-loser),
  moving it to `/src/index (2).ts` or similar. That rename is an ordinary op,
  Lamport-ordered, and every replica converges on the same "the loser is at
  index (2).ts" answer because they all read the same LWW winner.

This is the same "two writers typing at the same anchor" reasoning as
[ADR-0013](0013-considered-fugue-kept-rga.md): the CRDT keeps everyone consistent;
the UI decides what the consistent answer should look like.

### The tree structure

Paths are strings. There are no explicit "folder" records. `/src/` exists because
there is a file at `/src/App.tsx`. This is what git does and what the file system
in every IDE this project is inspired by does. It sidesteps the "empty folder" edge
case — if the last file in a folder is deleted, the folder disappears from the
tree, which is what users expect.

An "expand this folder" affordance is a **UI concern**, not a CRDT one; the client
groups paths by prefix at render time.

### Undo / redo

Not addressed here. A user renaming a file and undoing is not the same operation as
a colleague renaming a file and undoing. The sequence CRDT does not have per-user
undo either; that is a follow-up.

## Wire format

The file-tree operations ride the same WebSocket as content ops, distinguished by
their `t` field ([ADR-0017](0017-protocol-v2.md) has the full message list). They
persist in a `file_tree_ops` table with the workspace's per-workspace `op_counter`,
so anti-entropy replays them in commit order.

```sql
CREATE TABLE file_tree_ops (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  op_counter BIGINT NOT NULL,
  client TEXT NOT NULL,
  seq BIGINT NOT NULL,
  payload JSONB NOT NULL,           -- FileTreeOp
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, op_counter)
);
```

The `workspaces` table gains its own `op_counter` (in addition to the per-file ones)
so that tree ops have a monotonic commit order to scan.

## Rejected alternatives

- **Move-as-copy-plus-delete.** Model rename as "create with new path + delete old".
  Breaks every pointer to the file (comments, tabs, the entire `file_ops` history) or
  requires a rewrite pass. Rejected.
- **Path as an OR-Set of characters.** Turn each path into a small sequence CRDT.
  Correct, absurdly expensive per keystroke, and does not solve the tie-break story
  for concurrent creations. Rejected.
- **Distributed lock per file.** Web Locks-inspired: a client that wants to rename
  takes a workspace-scoped lock. Serialises renames but stalls on partition and
  requires the server to arbitrate. Fails the "correctness under partition" bar.
- **Server as the single source of truth**, DB row per file, ordinary REST. This
  was Design 1. Simpler; loses the property that offline creations converge without
  central arbitration. Kept as the fallback if the CRDT proves too expensive to
  reason about — a `file_tree.enabled = false` flag can route through REST without
  changing the wire format for content ops.

## Consequences

- **A file has a stable identity across renames.** Comments, presence, tabs, the ops
  history — everything keys on `file_id`, and a rename never invalidates any of it.
- **Concurrent creations converge to distinct files.** Two people making
  `index.ts` at once do not silently overwrite one another; both files survive,
  the LWW-loser gets `(2)` appended (or whatever the client decides), and every
  replica sees the same answer.
- **A property test guards this.** `packages/crdt` grows a `FileTree` reference and
  a fast-check harness that runs concurrent create/rename/delete scripts across
  three replicas and asserts every replica ends on the same tree. Same shape as the
  sequence-CRDT property tests, same run count (1,000 default, `CRDT_FUZZ_RUNS` for
  more).
- **Anti-entropy is per-workspace for tree ops, per-file for content ops.** Two
  scans instead of one, but each is bounded — the tree op stream is small.
- **Complexity budget.** The file tree adds ~200 lines of CRDT code and one table.
  Small compared to the sequence CRDT. The differential test the sequence CRDT has
  against `reference/doc.ts` will get a companion — a naïve `FileTreeReference`
  that rebuilds the tree from scratch on every op — so the optimised version we
  ship is still checked against something obviously correct.
