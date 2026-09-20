# @tandem/sim

A deterministic network simulator and fuzz harness for [`@tandem/crdt`](../crdt).

Property tests cover what a replica does with an operation. This covers what the network
does to it on the way: messages are delayed by varying amounts so they arrive out of
order, dropped, duplicated, and replicas drop offline and come back.

## Why a seed, and not `Math.random`

Everything — every edit, every dropped packet, every disconnection — comes from one
seeded PRNG. A fuzz failure is only worth anything if it reproduces, and a random failure
that cannot be replayed on another machine six months later is a rumour, not a bug
report.

When a seed fails it goes into [`src/regressions/seeds.test.ts`](src/regressions/seeds.test.ts)
with a note, and runs on every commit from then on.

## Usage

```ts
import { fuzz, runScenario, describeFailure } from '@tandem/sim';

const result = runScenario(12345);
result.converged; // did every replica end up with the same text?

const report = fuzz(1000); // seeds 1..1000
for (const failure of report.failures) console.log(describeFailure(failure));
```

Defaults: five replicas, 120 ticks, 20% message loss, 10% duplication, delays of up to
four ticks, and replicas disconnecting and reconnecting throughout.

```bash
pnpm test              # 1,500 seeds across several scenarios
SIM_SEEDS=20000 pnpm test   # the long profile
```

## How a scenario runs

Each tick, online replicas make a random edit and broadcast it; messages in flight are
delivered, dropped or duplicated; replicas go offline and come back.

A replica that reconnects does **not** replay a log. It exchanges version vectors with
its peers and asks for what it is missing — the same handshake described in
[PROJECT_PLAN.md section 7](../../docs/PROJECT_PLAN.md), which is also what makes offline
editing work without a separate code path.

The run ends with a **settle phase**: everyone online, network reliable, version vectors
exchanged until nothing changes. Convergence is an _eventual_ guarantee, so asserting it
in the middle of a partition would be asserting something the algorithm never promised.

One of the tests checks that a scenario actually loses messages, duplicates them and
disconnects replicas. A convergence test over a perfect network is a test of nothing, and
that guard stops a future change from quietly turning the chaos off.

## Results so far

20,500 seeds across the standard and long profiles, no divergence. The regressions list
is therefore empty — which is a statement about the fuzzer's history, not a claim that
the CRDT is bug-free.
