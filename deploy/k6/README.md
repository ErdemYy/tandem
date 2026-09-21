# Load tests

These run against the compose stack — three server instances behind Caddy, with Postgres
and Redis — not against a dev server. A single process would not exercise the cluster bus
or the anti-entropy sweep, which is the part of the design with the most ways to be
wrong.

Start the stack first:

```bash
docker compose -f deploy/compose.yml up -d --build
```

k6 itself does not need to be installed; the official image is enough.

```bash
docker run --rm -i --add-host=host.docker.internal:host-gateway \
  -v "$PWD/deploy/k6:/scripts" \
  -e WRITERS=50 -e SECONDS=20 \
  grafana/k6 run /scripts/single-document.js
```

On Git Bash for Windows, prefix the command with `MSYS_NO_PATHCONV=1` and use
`$(pwd -W)` for the volume path, or the container path gets rewritten into a Windows one
before Docker sees it.

## Scenarios

| script               | what it puts under pressure                                    |
| -------------------- | -------------------------------------------------------------- |
| `single-document.js` | one contended document — the CRDT, and fan-out to every peer   |
| `many-documents.js`  | many uncontended documents — rooms held in memory per instance |

Environment variables, with defaults:

| variable    | `single-document.js`          | `many-documents.js` | meaning                                       |
| ----------- | ----------------------------- | ------------------- | --------------------------------------------- |
| `WRITERS`   | 10                            | —                   | concurrent writers in the one document        |
| `DOCUMENTS` | —                             | 100                 | documents, each with two writers              |
| `SECONDS`   | 30                            | 30                  | how long to type for                          |
| `RATE`      | 4                             | 2                   | characters per second per writer              |
| `DRAIN`     | 10                            | 10                  | seconds to stay connected after typing        |
| `BASE_URL`  | `http://host.docker.internal` | same                | where the stack is                            |
| `ORIGIN`    | `http://localhost`            | same                | the origin the server is configured to accept |

`ORIGIN` is separate from `BASE_URL` on purpose. From inside a container the stack is
reached at `host.docker.internal`, but the server only accepts requests claiming the
origin it was deployed under, so sending the dialled address gets an honest 403 from the
CSRF check. The check is right; the load generator has to say who it is pretending to be.

**`DRAIN` is not cosmetic.** Without it a virtual user closes its socket the instant it
stops typing, and anything still in flight dies with the connection — which looks exactly
like the server losing data. It cost an afternoon once; see the measurement-error note in
[`docs/BENCHMARKS.md`](../../docs/BENCHMARKS.md).

## What is measured

**End-to-end propagation latency**, reported as `tandem_propagation_ms`: the time from
one writer sending a character to another writer seeing it. Not request duration, which
would only measure how fast the server accepts work it has not yet delivered to anyone.

Each inserted run carries the sender's clock reading, so a receiver subtracts to get the
latency. Every virtual user shares one machine's clock, which is what makes that
subtraction meaningful — and also why these scripts must run from a single host.

**Convergence is the pass condition.** After each run a fresh replica joins and reads the
whole document back. That read goes through the load balancer, so it usually lands on an
instance that never saw most of the writes. A run with excellent latency and a document
missing one writer's work is a failed run.

## Chaos under load

The failure scenarios are the same load scripts with something taken away underneath
them. Start a run in the background, then:

```bash
# an instance dies outright, and comes back
docker compose -f deploy/compose.yml kill -s SIGKILL server-2
sleep 12
docker compose -f deploy/compose.yml up -d server-2

# the cluster bus goes away, and comes back
docker compose -f deploy/compose.yml stop redis
sleep 15
docker compose -f deploy/compose.yml up -d redis
```

`deploy/chaos.sh` wraps both. Afterwards, the anti-entropy counter is the evidence for
which mechanism did the work:

```bash
docker compose -f deploy/compose.yml exec server-1 \
  node -e "fetch('http://127.0.0.1:3001/metrics').then(r=>r.text()).then(t=>console.log(t.split('\n').filter(l=>l.startsWith('tandem_antientropy')).join('\n')))"
```

Results from both runs are in [`docs/BENCHMARKS.md`](../../docs/BENCHMARKS.md).

## Reading the output

Beyond k6's own metrics:

| metric                    | meaning                                                  |
| ------------------------- | -------------------------------------------------------- |
| `tandem_propagation_ms`   | end-to-end latency, the headline number                  |
| `tandem_markers_sent`     | operations the generator sent                            |
| `tandem_markers_received` | operations received across all peers                     |
| `tandem_socket_errors`    | rate of protocol errors and socket failures              |
| `tandem_rooms_converged`  | fraction of sampled documents holding both writers' work |

The thresholds are deliberately loose. These runs are for recording numbers, not for
gating a build on a figure invented before the first measurement — the reasoning is in
[ADR-0009](../../docs/adr/0009-performance-targets-from-the-v0-baseline.md).
