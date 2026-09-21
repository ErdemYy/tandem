# Building a CRDT text editor from scratch: what I learned

_Draft. Written to be published somewhere else, so it repeats context the repository
takes for granted._

---

I spent a few months building a real-time collaborative text editor without using Yjs or
Automerge for the part that matters. The CRDT is hand-written. The point was not to
produce a better library than Yjs — it is not — but to find out what you actually have to
get right, and the only way to find that out is to get it wrong first.

This is what I got wrong.

## The idea, in three paragraphs

Two people type in the same document at the same time. Their edits have to end up in the
same order on both screens, and there is no authority to ask, because asking takes a
round trip and typing does not wait for round trips.

A sequence CRDT solves this by giving every character an identity and a place, rather
than a position. Each character records an **origin**: the id of the character it was
typed after. The document is all those characters arranged by a rule every replica
applies identically — put the new character after its origin, then push it right past any
sibling that "outranks" it by a tiebreaker both sides agree on.

Because the rule is a pure function of what each replica knows, two replicas that have
seen the same operations produce the same text. Not "usually", not "after
reconciliation" — the same text, by construction. That is the whole appeal, and it is
also why every bug in this project was interesting: when convergence fails, it does not
fail loudly. It fails by two people quietly reading different documents.

## Mistake 1: assuming a database sequence gives you an order

Operations are written to Postgres, and other server instances catch up by reading
everything above the last sequence number they saw. I used `bigserial`, because that is
what it is for.

`bigserial` allocates its value when the row is inserted, not when the transaction
commits. So transaction A can take sequence 9, transaction B can take 10 and commit
first, and a reader that arrives in between sees 10 and advances its cursor past 9 —
which then commits, and is never read by anybody.

Two replicas diverge permanently while every component reports itself healthy. There is
no error, no retry, no alert. Someone notices next week that a paragraph is missing from
one person's screen.

The fix is a per-document counter allocated inside the writing transaction, so counter
order **is** commit order. It costs a serialisation point per document, which is exactly
the thing a sequence number is normally chosen to avoid, and it is worth it.

The lesson I actually took: "monotonically increasing" and "safe to use as a read
cursor" are different properties, and it is very easy to assume the first implies the
second.

## Mistake 2: the same bug again, one layer up

Instances gossip over Redis pub/sub, which is at-most-once — a message published while a
subscriber is reconnecting is simply gone, and neither side can tell. So every instance
also re-reads the operation log periodically to pick up what it missed.

I advanced the read cursor whenever the instance wrote something itself. Obviously
correct: it had just written operation 6, so it had seen everything up to 6.

Except instance A might have committed operation 5 a moment earlier and lost the
broadcast. Instance B sets its cursor to 6, asks the log for everything above 6, and
operation 5 is below it. Forever.

It is the same mistake as the first one, wearing different clothes, and I made it two
months later in a different file. What caught it was a test that cuts the bus while both
instances are writing — an arrangement I only wrote because the first bug had made me
suspicious of cursors.

## Mistake 3: a comment that was confidently wrong

The code had a comment explaining that a closing browser tab flushes its work to
IndexedDB, so nothing is lost when you close a laptop mid-sentence.

It does not. `pagehide` returns immediately and the page is torn down with its pending
IndexedDB transactions still in flight. The write starts, the page dies, and nothing
reports a failure — the promise resolves, the page is gone, and the data is not there.

I found it because an end-to-end test failed about half the time, one character short. My
first three hypotheses were all about the test.

The fix is a synchronous `localStorage` write as a last gasp, merged with the IndexedDB
snapshot on load. And because both are states of the same CRDT, merging them needs no
rule about which is newer — they just merge. That is the first time the CRDT paid for
itself somewhere I had not expected it to.

## Mistake 4: a benchmark that flattered me

I benchmarked merging concurrent operations against Yjs and found my implementation nine
times faster. That is the kind of result you should not believe.

I was sending Yjs the full document state and my own implementation a delta computed
against the other side's version vector. Mine was doing half the work. Giving both the
delta path they actually use in production removed most of the gap.

It was not deliberate; it was the shape the two APIs pushed me into. Which is the point —
a benchmark does not have to be dishonest to be wrong, it just has to be written by
someone who wants a particular answer.

(My implementation is still faster at that specific workload. It is also four orders of
magnitude slower at the workload people actually produce, which is two writers editing
different paragraphs. Reporting only the first number would have been a lie told with
true figures.)

## Mistake 5: blaming the tool

Load testing at 250 concurrent writers in one document, a third of the connections failed
and the document came out incomplete. The servers logged nothing at all.

So I wrote that the evidence pointed at the load generator — one container opening 250
WebSockets through Docker's NAT — while being careful to add that this did not mean the
cluster would have coped.

It would not have. When I later switched the server from the reference CRDT
implementation to the optimised one, the same scenario passed completely: every
connection, every operation, all 250 writers. The server had been the limit all along. It
was simply too slow to say so.

Silence in the logs is not evidence of a healthy server. It is evidence that nothing
logged.

## Mistake 6: building the fast version and not using it

The optimisation work went like this. Measure the simple implementation: twelve to a
hundred and twenty-eight times slower than Yjs. Add run-length blocks: within three times.
Add an order-statistic tree: faster than Yjs on the largest trace.

Then I moved on to the next phase, and the server and the browser client both carried on
running the slow reference implementation, because nothing had ever told them otherwise.

I found this in the following phase, while writing a security test that took nine minutes
to run. Nine minutes, for a test that fills a document.

There is no clever lesson. The optimised code was measured, tested, differentially
verified against the reference over two hundred thousand randomised scripts, and not
plugged in. Now it is one exported alias, so which implementation ships is one line in one
file rather than a decision scattered across two applications.

## What the differential tests were actually for

The optimised implementations are checked by driving them and the simple reference
through the same randomised script of edits and deliveries and requiring identical
output at every step.

That caught a bug I would never have written a test for. A delete can arrive before the
characters it refers to — that is a deliberate feature, so a delete can never block — and
it can cover only part of an arriving run. My run-length version took the first
character's tombstone status and applied it to the whole block, burying characters nobody
had deleted.

The counterexample the fuzzer shrank to was three replicas and three steps. I have read
that code many times. I would not have found it.

## The numbers

Replaying real editing traces (from `josephg/editing-traces`), against Yjs:

| trace                      | mine     | Yjs      |
| -------------------------- | -------- | -------- |
| automerge-paper (260k ops) | 1,233 ms | 1,181 ms |
| seph-blog1 (138k ops)      | 188 ms   | 456 ms   |
| rustcode (40k ops)         | 317 ms   | 140 ms   |

Parity to 2.4× faster, except one trace where it is 2.3× slower — the one that edits deep
inside a large document most often, which splits runs constantly and gives back most of
what the representation buys.

Snapshots are 0.92× to 2.56× Yjs's size, after replacing JSON with a binary format. That
one is satisfying: on the largest trace the hand-written format is smaller than Yjs's.

Memory is four to eleven times worse. That is the honest weak point and I did not fix it.
Every element is a JavaScript object holding a string, an origin object and a tree node;
Yjs packs the equivalent into far less. I did not set a memory target at the start,
which is exactly why it is the gap that is still open — the things I measured from day one
are the things that improved.

End to end, on three instances behind a load balancer: 100 writers in one document
propagate at p95 77 ms, and 1,000 connections across 500 documents at p95 74 ms. Killing
an instance mid-run loses nothing.

## What I would tell someone starting this

**Write the obviously-correct version and keep it.** Mine is still in the repository,
still tested, still the thing every optimisation is checked against. It is the reason I
could rewrite the data structure twice without being afraid.

**Property tests and a seeded network simulator, before the features.** Every convergence
bug I found was found by generated input. None were found by reading.

**Measure before you set a target.** I deliberately did not write a performance goal until
after the first benchmark run, and the goal I then set was met. If I had guessed one in
advance I would either have set it too low to matter or too high to reach.

**Write down the mistakes in the repository, not just the decisions.** Several of the
architecture decision records in this project are corrections, and they say so. The one
about the database sequence number is more useful than any of the ones that were right
first time.

---

_The code, the benchmarks including the unflattering ones, and the decision records are
at [repository link]._
