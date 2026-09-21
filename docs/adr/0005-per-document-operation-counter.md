# ADR-0005: A per-document operation counter instead of a global `bigserial`

- **Status:** accepted
- **Date:** 2026-09-20
- **Amends:** PROJECT_PLAN.md sections 8.2, 8.3 and 9

## Context

The plan gives `doc_ops` a `global_seq bigserial` column and states an invariant:

> The order of `global_seq` in the database is always a causally valid order.

Two mechanisms depend on that. Replay on load reads operations in `global_seq` order, and
anti-entropy (section 8.3) repairs a server instance that missed a Redis message by
reading `WHERE document_id = $1 AND global_seq > $2 ORDER BY global_seq`, remembering the
highest value it has seen.

**The invariant does not hold for `bigserial`, and the anti-entropy cursor is unsafe
because of it.**

A sequence hands out its value when the `INSERT` executes, not when the transaction
commits. Two concurrent writers can therefore take 9 and 10, and the one holding 10 can
commit first. A reader that runs between the two commits sees 10 and nothing else. It
advances its cursor to 10, and the next query asks for `global_seq > 10`. **Operation 9 is
never read again.** That instance now permanently disagrees with the others about the
document — the exact failure anti-entropy exists to prevent, caused by the mechanism meant
to fix it.

This is not a rare interleaving. It is the normal case whenever two people type into the
same document at the same time, which is the product's entire purpose.

The plan's own schema also leaves `doc_ops` with no primary key.

## Decision

**Assign `global_seq` from a counter on the `documents` row, inside the same transaction
that writes the operations.**

```sql
UPDATE documents SET op_counter = op_counter + $n WHERE id = $1 RETURNING op_counter;
```

The `UPDATE` takes a row lock, so concurrent writers to the same document serialise behind
it. Writers to _different_ documents never contend, because they lock different rows.

The property this buys is not gaplessness — it is that **counter order is commit order**.
No transaction holding a lower `global_seq` can commit after one holding a higher value,
because the second could not have taken the lock until the first released it. A reader can
therefore advance its cursor to the highest value it has seen and be certain nothing below
it is still in flight. That is exactly what `bigserial` fails to guarantee.

Gaps are possible and harmless: an operation that collides with the unique index on
`(document_id, client_id, client_seq)` is dropped by `ON CONFLICT DO NOTHING` while its
reserved number is spent. A gap costs nothing, because the cursor never waits for a
specific value — only for anything greater than what it holds.

`doc_ops` also gets `PRIMARY KEY (document_id, global_seq)`.

**And the plan's invariant is dropped rather than relied upon.** Replay does not need it:
the receiving `Doc` has a pending buffer and is idempotent, so it converges whatever order
operations arrive in. The counter is kept because the _anti-entropy cursor_ needs
commit-ordered numbering to be correct — not because replay needs causal order.

### Alternatives considered

**Keep `bigserial` and read with a safety lag.** Wait a few seconds before trusting a
value, on the theory that in-flight transactions will have committed. Rejected: it trades a
correctness guarantee for a timing assumption, and a long transaction breaks it silently.

**Keep `bigserial` and track visibility with `pg_current_snapshot()`.** Correct, and how
logical replication solves this properly. Rejected as too much machinery for a per-document
write rate that a row lock handles comfortably — and it would be a second hard thing to get
right in the phase that already has the write path in it.

**Serialise writes with a per-document advisory lock.** Equivalent in effect. Rejected
because the counter gives the ordering _and_ the row lock in one statement, with nothing to
release on a crash.

**Do nothing: rely on the pending buffer everywhere.** Replay would be fine. Anti-entropy
would not — the cursor would still skip operation 9, and the buffer cannot ask for
something it does not know exists.

## Consequences

- Writes to one document are serialised. This is a real limit, and the right one to have:
  the write path already integrates every operation into a single in-memory replica per
  document, so per-document serialisation is where the design already was.
- `documents.op_counter` is hot for an actively edited document. The write path batches
  (≤ 20 ms or ≤ 100 operations, per section 8.2), so the counter is touched once per batch
  rather than once per keystroke.
- The anti-entropy cursor becomes correct: `global_seq` values for a document appear in
  commit order, so "everything greater than what I have" really is everything.
- Two tests carry this decision, and they are the reason to trust it rather than the
  argument above: one writes concurrently from several connections and asserts the
  order the operations became visible in matches the order of their `global_seq`; the
  other asserts that loading from a snapshot plus its tail produces the same document as
  replaying the whole log.
- `global_seq` is now per document, so it can no longer be used as a global cursor across
  documents. Nothing needs that; anti-entropy is per room.
