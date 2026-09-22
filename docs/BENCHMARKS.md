# Benchmarks

Everything below was measured, not estimated. Where a number is disappointing it is
written down as it came out, and where a measurement is limited by the way it was taken
that is said plainly rather than left for the reader to discover.

## How to reproduce

```bash
pnpm bench                          # the default set: 20,000 patches per trace
pnpm bench -- --full                # every trace at full length
pnpm bench -- --trace=rustcode --subject=v2
```

Traces come from [`josephg/editing-traces`](https://github.com/josephg/editing-traces)
and are downloaded on first use into `bench/traces/`, which is not committed. The
`ascii_only` variants are used deliberately: positions in those files are counted in
Unicode code points while this CRDT addresses UTF-16 code units, and in the ascii
variants the two agree. That is a property of the benchmark, not of the CRDT.

**Every timed run is verified against a plain-string oracle before its time is counted.**
An implementation that is fast because it is wrong would otherwise look like progress.
Each figure is the median of three runs after a warm-up.

Measured on Windows 11, Node 24.19, on one developer machine. These are relative numbers;
the absolute ones would differ on other hardware.

## The three implementations

| version | representation                                                      | ships |
| ------- | ------------------------------------------------------------------- | ----- |
| v0      | one entry per UTF-16 code unit in a flat array, every lookup a scan | no    |
| v1      | consecutive characters from one replica stored as a run             | no    |
| v2      | v1's runs held in an order-statistic tree                           | yes   |

**The server and the client run on v2.** They ran on v0 until Phase 7, which made the
optimisation work decorative and the product slow; the switch is one line in
`packages/crdt/src/index.ts` and its effect on the load tests is at the bottom of this
document.

v0 is not a strawman that was later thrown away. It is the reference implementation, it
is deliberately the slowest thing that can obviously be correct, and it is still in the
repository because v1 and v2 are checked against it: `optimised.testkit.ts` drives each
candidate and the reference through the same script of edits and deliveries and requires
them to agree at every step. 200,000 randomised scripts currently pass.

## Replaying real editing traces

20,000 patches from each trace. Times are medians; "encoded" is the full snapshot; "heap"
is what the document retains after a forced collection.

| trace           | v0       | v1     | v2        | Yjs   | v2 vs Yjs   |
| --------------- | -------- | ------ | --------- | ----- | ----------- |
| sveltecomponent | 3,328 ms | 130 ms | **42 ms** | 67 ms | 1.6× faster |
| rustcode        | 9,964 ms | 169 ms | **30 ms** | 68 ms | 2.3× faster |
| seph-blog1      | 1,276 ms | 65 ms  | **16 ms** | 58 ms | 3.6× faster |
| automerge-paper | 697 ms   | 97 ms  | **12 ms** | 63 ms | 5.3× faster |

At full trace length, which is where the complexity differences actually show:

| trace           | patches | v2       | Yjs      | v2 vs Yjs       |
| --------------- | ------- | -------- | -------- | --------------- |
| sveltecomponent | 19,749  | 46 ms    | 74 ms    | 1.6× faster     |
| rustcode        | 40,173  | 317 ms   | 140 ms   | **2.3× slower** |
| seph-blog1      | 137,993 | 188 ms   | 456 ms   | 2.4× faster     |
| automerge-paper | 259,778 | 1,233 ms | 1,181 ms | parity          |

**rustcode is the honest weak spot.** It is the one trace where Tandem is consistently
behind at full length, and the reason is visible in the block count: it edits deep inside
a large document far more often than the others, so runs are split constantly and the
run-length representation gives back most of what it buys. Nothing here is tuned for it.

The 20,000-patch table flatters Tandem relative to the full-length one, because at that
size the whole document still fits comfortably in cache. Both are reported for that
reason.

### Snapshot size

Binary format, after ADR-0010. Full trace length.

| trace           | Tandem | Yjs    | ratio               |
| --------------- | ------ | ------ | ------------------- |
| sveltecomponent | 140 KB | 96 KB  | 1.46×               |
| rustcode        | 619 KB | 242 KB | 2.56×               |
| seph-blog1      | 362 KB | 330 KB | 1.10×               |
| automerge-paper | 281 KB | 304 KB | **0.92× (smaller)** |

Before the binary format these were four to seven times Yjs's. The JSON snapshot spent
about 110 bytes per operation on structure — `{"id":{"client":"...","seq":N},...}` — to
say what eight bytes can.

### Retained heap — where this project is behind

| trace           | v2      | Yjs    | ratio |
| --------------- | ------- | ------ | ----- |
| sveltecomponent | 6.5 MB  | 1.2 MB | 5.4×  |
| rustcode        | 27.7 MB | 2.5 MB | 11.1× |
| seph-blog1      | 15.4 MB | 4.0 MB | 3.9×  |
| automerge-paper | 22.8 MB | 3.3 MB | 6.9×  |

Every block is a JavaScript object holding a string, an origin object and a tree node
with seven fields; Yjs packs the equivalent into far less. But most of those blocks are
not live text at all — 85% to 94% of them are tombstones, holding one deleted character
each — and collecting them changes the picture completely.

### After tombstone collection

Collected with a frontier covering everything, which is the ceiling rather than what a
running system takes ([ADR-0011](adr/0011-tombstone-collection.md)):

| trace           | uncollected | collected  | Yjs    |
| --------------- | ----------- | ---------- | ------ |
| sveltecomponent | 6.7 MB      | **0.3 MB** | 1.2 MB |
| rustcode        | 27.9 MB     | **0.8 MB** | 2.5 MB |
| automerge-paper | 22.8 MB     | **2.6 MB** | 3.3 MB |

The encoded state falls with it: 140 KB → 22 KB, 619 KB → 87 KB, 281 KB → 155 KB. The
text is identical in every case, which is checked rather than assumed.

Two things to be honest about before quoting these. **The comparison is not
like-for-like**: Yjs keeps its own tombstones and offers no equivalent sweep, so the
right reading is "collection recovers most of what tombstones cost", not "this beats
Yjs on memory". And **these are ceilings**. The server sweeps every five minutes against
a frontier built from what replicas have actually reported, which lags; a busy document
collects less and collects late. What the live saving is has not been measured yet.

## Merging concurrent operations

Two replicas edit without seeing each other, then exchange what the other is missing.
Both libraries send a delta against the other's state vector, which is how both are
actually used — measuring Tandem's delta against Yjs's full state would flatter this
project by a factor it has not earned.

| shape            | ops    | v0     | v1      | v2      | Yjs      |
| ---------------- | ------ | ------ | ------- | ------- | -------- |
| same-position    | 1,000  | 11 ms  | 10 ms   | 11 ms   | 63 ms    |
| same-position    | 10,000 | 953 ms | 902 ms  | 937 ms  | 8,423 ms |
| separate-regions | 1,000  | 3 ms   | 0.07 ms | 0.07 ms | 0.03 ms  |
| separate-regions | 10,000 | 297 ms | 0.42 ms | 0.42 ms | 0.04 ms  |

Two different stories, and reporting only one of them would be choosing the workload
that suits the answer.

**Same position** — every concurrent insert lands in one conflict set. Tandem is about
nine times faster than Yjs at ten thousand operations, and has been since v0. This is the
adversarial case, not the common one.

**Separate regions** — two writers in different parts of a document, which is what
collaborators actually do. v0 was four orders of magnitude behind; run-length blocks
closed almost all of it, and Yjs is still about ten times faster. That remaining gap is
the same one the heap table shows: Yjs's representation is simply denser.

## Against the targets

[ADR-0009](adr/0009-performance-targets-from-the-v0-baseline.md) set two targets after
the first measurement, deliberately not before it.

| target                           | result                                                           |
| -------------------------------- | ---------------------------------------------------------------- |
| within 10× of Yjs on replay time | **beaten** — parity to 5× faster, except rustcode at 2.3× slower |
| within 3× of Yjs on encoded size | **met** — 0.92× to 2.56×                                         |
| no correctness regression        | **held** — 200,000 differential scripts agree with v0            |

Retained heap was not a stated target. It should have been: it is now the largest gap and
naming it in advance would have made that obvious earlier.

## End-to-end load tests

Run against the compose stack — three server instances behind Caddy, with Postgres and
Redis — not a dev server. Scripts are in [`deploy/k6`](../deploy/k6); see the README there
for how to run them.

What is measured is **end-to-end propagation latency**: from one writer sending a
character to another writer seeing it. Not request duration, which would only measure how
fast the server accepts work it has not yet delivered to anyone. Every inserted run
carries the sender's clock reading, and all virtual users share one machine's clock, so
the subtraction is meaningful.

**Convergence is the pass condition, and it matters more than any latency figure.** After
each run a fresh replica joins and reads the whole document back, through the load
balancer, so it usually lands on an instance that never saw most of the writes.

### One document, N concurrent writers

Twenty seconds of typing, then a drain. Rate is per writer. **These are v2 numbers**; the
v0 column is what the same runs produced before the application was switched over, and is
kept because the difference is the whole argument for having done it.

| writers | rate/s | markers | p50    | p95       | max    | v0 p95    | convergence   |
| ------- | ------ | ------- | ------ | --------- | ------ | --------- | ------------- |
| 1       | 4      | 79      | n/a    | n/a       | n/a    | n/a       | ✅ 1 of 1     |
| 10      | 4      | 790     | 32 ms  | 38 ms     | 44 ms  | 38 ms     | ✅ 10 of 10   |
| 50      | 4      | 3,950   | 69 ms  | 880 ms    | 1.72 s | 880 ms    | ✅ 50 of 50   |
| 100     | 4      | 7,900   | 44 ms  | **77 ms** | 191 ms | 670 ms    | ✅ 100 of 100 |
| 250     | 4      | 18,901  | 10.5 s | 13.4 s    | 15.5 s | ❌ failed | ✅ 250 of 250 |

With one writer there is nothing to propagate to, so the metric is empty by construction.
The 10 and 50 writer rows were not re-measured on v2; at that size the CRDT is not the
cost.

**At 250 writers, v0 could not complete the run at all** — 32 of 250 sockets failed to
establish and only 216 writers' work reached the document. On v2 every socket connects,
every one of 18,901 operations arrives, and all 250 writers are represented. Latency is
poor (p95 13.4 s) because the fan-out is quadratic in writers per document: 250 writers
at four operations per second is roughly 250,000 outbound messages per second, which is
inherent to a shared document rather than to this implementation.

**A hypothesis of mine that turned out to be wrong, and is left here rather than
quietly replaced.** When v0 failed this scenario the servers logged nothing, so this
document previously said the evidence pointed at one container opening 250 WebSockets
through Docker Desktop's NAT — while explicitly declining to claim the cluster would have
coped. It would not have. The server was the limit; it was simply too slow to say so.
Silence in the logs was not the absence of a server-side problem, and reading it that way
was the mistake.

**A measurement error, also worth recording.** The first run at 100 writers reported
7,900 operations sent but only 5,344 in the converged document. That looked like data
loss and was not: virtual users were closing their sockets the instant they stopped
typing, so anything still in flight died with the connection. Adding a drain phase — stay
connected, send nothing — made it converge exactly. The load generator was losing the
data, not the server.

### Many documents, two writers each

Thirty seconds, 1,000 concurrent connections at 500 documents.

| documents | connections | rate/s | p50   | p95    | convergence                            |
| --------- | ----------- | ------ | ----- | ------ | -------------------------------------- |
| 250       | 500         | 2      | 31 ms | 64 ms  | ✅ 25 of 25 sampled                    |
| 500       | 1,000       | 0.5    | —     | —      | ✅ 25 of 25 sampled                    |
| 500       | 1,000       | 1      | 33 ms | 74 ms  | ✅ 25 of 25 sampled                    |
| 500       | 1,000       | 2      | 26 ms | 130 ms | ❌ 4 of 25 sampled, 8.9% socket errors |

**The plan's scenario — 500 documents with two writers each — passes**, at one operation
per second per writer, with p95 at 74 ms. It fails at two.

The limit is traffic, not connections, and that was worth establishing rather than
assuming: holding 1,000 sockets open is fine at half an operation per second and fine at
one, and the same 1,000 sockets start erroring at two. Two instances sat above 80% CPU
during these runs while the third was nearly idle, so the aggregate ceiling here is
somewhere between one and two thousand operations per second — for this hardware, with
three single-core containers and a load generator on the same machine.

On v0 this scenario failed at every rate tried.

### Killing an instance under load

60 writers, `docker compose kill -s SIGKILL server-2` mid-run, instance restored twelve
seconds later.

- **3,860 operations sent, 3,860 in the converged document, 60 of 60 writers present.**
- p50 67 ms, p95 208 ms — no visible latency penalty.

The k6 client does not reconnect, so this shows that nothing which was sent was lost; it
does not exercise the reconnection path. The browser client does reconnect, and the
end-to-end suite covers that separately.

### Redis outage under load

60 writers, Redis stopped for fifteen seconds mid-run.

- **4,740 operations sent, 4,740 in the converged document, 60 of 60 writers present.**
- p50 2.93 s, p95 22.35 s, max 28.1 s.
- `tandem_antientropy_repairs_total` rose to 85, 21 and 301 across the three instances.

This is exactly what [ADR-0007](adr/0007-cluster-bus-and-anti-entropy.md) predicts.
Redis pub/sub is at-most-once, so everything published during the outage is gone for
good; what closes the gap is each room re-reading the operation log every five seconds.
Correctness is unaffected and latency degrades to the sweep interval plus the time it
takes to drain the backlog. The repair counter is the evidence that the log, not the bus,
did the work.

## Interleaving vs Fugue

RGA's known weak spot is the pathological case where two writers type into the same
anchor at the same time. [Fugue][fugue] (Weidner et al., 2023) is designed to be
_maximally non-interleaving_ on exactly that case. [ADR-0002](adr/0002-rga-sequence-crdt.md)
committed to measuring the cost rather than assuming it, and [ADR-0013](adr/0013-considered-fugue-kept-rga.md)
records the result.

A minimal Fugue reference at `packages/crdt/src/fugue-compare/fugue.ts` is driven
through the same edit scripts as the shipping RGA. The score below is the number of
maximal same-writer runs the final text contains: two writers who each contribute one
intact block score 2, two writers who alternate character by character score up to the
total number of characters written.

[fugue]: https://arxiv.org/abs/2305.00583

| Scenario                                                | RGA              | Fugue                    | RGA score | Fugue score |
| ------------------------------------------------------- | ---------------- | ------------------------ | --------- | ----------- |
| Forward typing at the same anchor (2 writers × 5 chars) | `<bravoALPHA>`   | one whole run per writer | 2         | 2           |
| **Backward typing** at the same anchor (2 × 5 chars)    | `<oAvHaPrLbA>`   | one whole run per writer | **10**    | **2**       |
| Three writers, one-shot inserts at same anchor          | `xcccbbbaaay`    | chains intact            | 3         | 3           |
| Backward typing at the same anchor (2 × 10 chars)       | fully alternated | two whole runs           | **20**    | **2**       |

The only case Fugue meaningfully wins is **backward typing at a shared anchor** — two
writers each typing a word right-to-left into the same spot. Forward typing does not
interleave in either algorithm because a run's characters form a chain and both
algorithms treat a chain as one subtree. The three-writer short-run case does not
interleave in RGA either, because each chain roots at a distinct first character.

RGA is kept: the pathological case is unusual in real editors (CodeMirror, Monaco and
ProseMirror all report typing as forward inserts), RGA's correctness argument fits in
a paragraph and is a test, and Fugue's `(parent, side)` would change the wire format
that every ADR from 0004 onwards depends on. The full reasoning is in
[ADR-0013](adr/0013-considered-fugue-kept-rga.md), including two RGA-only mitigations
that were considered and rejected.

Reproduce:

```bash
pnpm --filter @tandem/crdt exec vitest run src/fugue-compare/
```

## What this does not measure

- **Anything about a browser.** These numbers are Node and a load generator. Editor
  responsiveness with a large document in CodeMirror is not measured here.
- **Memory on the server under load.** Only the CRDT's retained heap in isolation is
  measured; the instances' RSS under the k6 runs was observed but not recorded
  systematically.
- **Sustained load.** The longest run here is forty seconds. Nothing is said about what
  happens after an hour, which is where tombstone growth would start to matter.
- **Automerge or Loro.** Only Yjs is compared, as the plan allows.
- **Fugue at scale.** The Fugue reference above is O(N²) and exists only to answer the
  interleaving-score question. It is not fast enough to run the throughput comparison,
  and doing so would not tell you anything new — the shipping algorithm is RGA.
