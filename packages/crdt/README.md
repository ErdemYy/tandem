# @tandem/crdt

A sequence CRDT for collaborative plain-text editing, written from scratch. Several
replicas edit the same document independently, exchange operations in any order, and end
up with the same text.

The algorithm is RGA, and every design choice — why RGA, why `(lamport, client)`
descending, why deletes are a separate set, why one element is one UTF-16 code unit — is
argued in [ADR-0002](../../docs/adr/0002-rga-sequence-crdt.md). Read that before this.

## Two rules this package keeps

1. **Zero runtime dependencies.** `dependencies` is `{}` and stays `{}`.
2. **No Node or DOM APIs.** It compiles with neither `@types/node` nor the DOM lib, so
   the same code runs unchanged in the browser and on the server. This is why UTF-8
   encoding is hand-written instead of using `TextEncoder`.

Both are enforced by ESLint and checked in CI. They are not style preferences: the whole
architecture rests on client and server integrating operations with _the same code_, so
convergence between them is a property of the code rather than of a process.

## Usage

```ts
import { Doc } from '@tandem/crdt';

const alice = new Doc('alice');
const bob = new Doc('bob');

// Local edits return an update to broadcast.
const hello = alice.insert(0, 'hello');
bob.applyUpdate(hello);

// applyUpdate returns index-based patches for the editor to apply.
const patches = bob.applyUpdate(alice.insert(5, ' world'));
// → [{ type: 'insert', index: 5, text: ' world' }]

bob.toString(); // 'hello world'
```

Catching up after a disconnection is the same code path as the initial sync — there is no
separate offline mode:

```ts
bob.applyUpdate(alice.updateSince(bob.versionVector()));
```

Persisting and restoring:

```ts
const bytes = alice.encodeState(); // Uint8Array, format version in the first field
const restored = Doc.decodeState(bytes, 'alice'); // same replica id: seqs are not reused
```

Cursors are anchored to characters, not indices, so a remote edit elsewhere does not drag
them around:

```ts
const anchor = doc.idAt(cursorPosition); // the character to the left, or null
doc.indexOf(anchor, -1); // back to an index; -1 if the anchor is unknown
```

## API

| Member                                           | Notes                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| `new Doc(clientId)`                              | One replica per browser tab. Never share a `clientId`.              |
| `insert(index, text)`                            | Returns the `Update` to broadcast. Throws `RangeError` off the end. |
| `delete(index, length)`                          | Same.                                                               |
| `applyUpdate(update)`                            | Integrates a remote update, returns `Patch[]`. Idempotent.          |
| `toString()` / `length`                          | The visible text. Tombstones do not count.                          |
| `versionVector()`                                | Next expected `seq` per replica. Keys are sorted.                   |
| `updateSince(vector)`                            | What the holder of that vector is missing.                          |
| `encodeState()` / `decodeState(bytes, clientId)` | Snapshot round-trip.                                                |
| `idAt(index)` / `indexOf(id, assoc)`             | Cursor anchoring.                                                   |
| `pendingCount`                                   | Operations waiting for a dependency. Should return to zero.         |

## Invariants

These hold at all times, and the test suite checks them rather than trusting them:

- **Every element's Lamport timestamp is strictly greater than its origin's.** The
  integration scan is only correct because of this. Checked in `doc.causality.test.ts`.
- **`seq` is gapless per replica, and only inserts consume one.** A delete creates
  nothing, so it needs no identity.
- **Patches are sequential.** Each patch's index is valid only after every earlier patch
  in the same array has been applied.
- **`applyUpdate` is idempotent**, including for updates that partially overlap what the
  replica already holds.
- **A delete never blocks.** It names ids, and a character that arrives afterwards is
  born deleted.

## Correctness

`Doc` is the **reference implementation**: a flat array, one element per character, a
linear scan for every lookup. It is deliberately the slowest thing that can possibly be
correct, because Phase 6's optimised versions are differentially tested against it.

What the tests cover:

| Test                       | Property                                                       |
| -------------------------- | -------------------------------------------------------------- |
| `doc.oracle.test.ts`       | With one writer, behaves exactly like `String.prototype.slice` |
| `doc.convergence.test.ts`  | Any interleaving, any duplication → one text                   |
| `doc.causality.test.ts`    | Any delivery order converges; the Lamport invariant holds      |
| `doc.idempotence.test.ts`  | Re-applying anything is a no-op                                |
| `doc.encoding.test.ts`     | Snapshots round-trip, including malformed UTF-16               |
| `doc.interleaving.test.ts` | Pins what RGA actually does under concurrent typing            |
| `doc.differential.test.ts` | The harness Phase 6's v1/v2 are checked against v0 with        |
| `utf8.test.ts`             | Matches the platform `TextEncoder`                             |

Properties run 1,000 times by default. The long profile is opt-in:

```bash
CRDT_FUZZ_RUNS=100000 pnpm test
```

On top of this, [`@tandem/sim`](../sim) runs the whole thing through a seeded network
that loses, delays, reorders and duplicates messages while replicas drop offline.
