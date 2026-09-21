/**
 * The benchmark suite.
 *
 *   pnpm bench                     the default set
 *   pnpm bench -- --trace=rustcode one trace
 *   pnpm bench -- --full           every trace at full length, however long it takes
 *   pnpm bench -- --subject=v2     only implementations whose name contains this
 *   pnpm bench -- --json=out.json  also write the raw numbers
 *
 * Every timed run is verified against a plain-string oracle before its time counts. An
 * implementation that is fast because it is wrong would otherwise look like progress.
 */

import { writeFileSync } from 'node:fs';

import {
  formatBytes,
  formatMs,
  formatRate,
  measure,
  measureRetainedHeap,
  measureStep,
  table,
  type Timing,
} from './harness.ts';
import { SUBJECTS, type Mergeable, type Subject } from './subjects.ts';
import { applyWithStrings, loadTrace, TRACE_NAMES, type Trace, type TraceName } from './traces.ts';

interface TraceCase {
  readonly trace: TraceName;
  /**
   * How many patches to replay.
   *
   * Capped per trace because v0 is quadratic: the full automerge-paper trace would take
   * hours, and a suite nobody can finish is a suite nobody runs. The cap is part of the
   * result and is always reported.
   */
  readonly patches: number;
}

const DEFAULT_CASES: readonly TraceCase[] = [
  { trace: 'sveltecomponent', patches: 20_000 },
  { trace: 'rustcode', patches: 20_000 },
  { trace: 'seph-blog1', patches: 20_000 },
  { trace: 'automerge-paper', patches: 20_000 },
];

interface TraceResult {
  readonly trace: string;
  readonly patches: number;
  readonly subject: string;
  readonly timing: Timing;
  readonly encodedBytes: number;
  readonly retainedHeap: number | null;
  readonly finalLength: number;
}

/** Replays a trace into one replica. Shared by every subject, so the workload is identical. */
function replay(replica: Mergeable, trace: Trace, limit: number): Mergeable {
  for (let i = 0; i < limit; i += 1) {
    const patch = trace.patches[i];
    if (patch === undefined) break;
    const [position, deleted, inserted] = patch;
    // Order matters: the position is relative to the document before the patch, and a
    // replace is a delete at that position followed by an insert at the same one.
    if (deleted > 0) replica.delete(position, deleted);
    if (inserted.length > 0) replica.insert(position, inserted);
  }
  return replica;
}

async function runTraceCase(subject: Subject, testCase: TraceCase): Promise<TraceResult> {
  const trace = await loadTrace(testCase.trace);
  const limit = Math.min(testCase.patches, trace.patches.length);
  const expected = applyWithStrings(trace, limit);

  const timing = measure(
    () => replay(subject.create('bench'), trace, limit),
    (replica) => {
      const actual = replica.toString();
      if (actual !== expected) {
        throw new Error(
          `${subject.name} produced the wrong document on ${testCase.trace}: ` +
            `${String(actual.length)} chars, expected ${String(expected.length)}`,
        );
      }
    },
    { warmup: 1, repeat: 3, budgetMs: 120_000 },
  );

  const built = replay(subject.create('bench'), trace, limit);
  const retainedHeap = measureRetainedHeap(() => replay(subject.create('heap'), trace, limit));

  return {
    trace: testCase.trace,
    patches: limit,
    subject: subject.name,
    timing,
    encodedBytes: built.encodedSize(),
    retainedHeap,
    finalLength: expected.length,
  };
}

/** Where the two replicas type while they cannot see each other. */
type MergeShape = 'same-position' | 'separate-regions';

/**
 * Two replicas edit without seeing each other, then exchange what the other is missing.
 *
 * This is the measurement that separates a sequence CRDT from a rope: the cost is in
 * integrating operations whose positions were decided against a different document.
 *
 * Both shapes are measured because they are not the same problem. `same-position` is
 * the adversarial one — every concurrent insert lands in one conflict set, which is
 * where sequence CRDTs go quadratic — and `separate-regions` is what collaborators
 * actually do, working in different parts of a document. Reporting only one of them
 * would be choosing the workload that suits the answer.
 */
function runMergeCase(subject: Subject, concurrentOps: number, shape: MergeShape): Timing {
  const seed = 'the quick brown fox. '.repeat(20);

  // Staging is deliberately outside the clock. Both replicas have to type their
  // operations before there is anything to merge, and on an O(n) implementation that
  // typing costs far more than the merge — timing it too would produce a "merge"
  // number that is mostly the cost of the setup.
  const stage = (): {
    a: Mergeable;
    b: Mergeable;
    fromB: Uint8Array;
    fromA: Uint8Array;
  } => {
    const a = subject.create('A');
    const b = subject.create('B');
    a.insert(0, seed);
    b.merge(a.encode());

    for (let i = 0; i < concurrentOps; i += 1) {
      if (shape === 'same-position') {
        a.insert(0, 'a');
        b.insert(0, 'b');
      } else {
        a.insert(i, 'a');
        b.insert(seed.length + i, 'b');
      }
    }

    // Deltas against the other side's state vector, which is what both libraries send.
    return { a, b, fromB: b.deltaSince(a.stateVector()), fromA: a.deltaSince(b.stateVector()) };
  };

  return measureStep(
    stage,
    (staged) => {
      staged.a.applyDelta(staged.fromB);
      return staged;
    },
    (staged) => {
      // The other direction runs outside the clock, but it is what makes the check worth
      // having: convergence, not merely arriving at the right character count.
      staged.b.applyDelta(staged.fromA);
      const left = staged.a.toString();
      const right = staged.b.toString();
      if (left !== right) throw new Error(`${subject.name} did not converge (${shape})`);

      const expected = concurrentOps * 2 + seed.length;
      if (left.length !== expected) {
        throw new Error(
          `${subject.name} merged to ${String(left.length)} chars, expected ${String(expected)}`,
        );
      }
    },
    { warmup: 1, repeat: 3, budgetMs: 120_000 },
  );
}

function reportTraces(results: readonly TraceResult[]): string {
  const rows = results.map((result) => [
    result.trace,
    String(result.patches),
    result.subject,
    formatMs(result.timing.medianMs),
    formatRate(result.patches, result.timing.medianMs),
    formatBytes(result.encodedBytes),
    result.retainedHeap === null ? 'n/a' : formatBytes(result.retainedHeap),
  ]);

  return table(['trace', 'patches', 'subject', 'median', 'throughput', 'encoded', 'heap'], rows);
}

function parseArgs(argv: readonly string[]): {
  cases: readonly TraceCase[];
  subjects: readonly Subject[];
  json: string | null;
} {
  const only = argv.find((arg) => arg.startsWith('--trace='))?.slice('--trace='.length);
  const full = argv.includes('--full');
  const json = argv.find((arg) => arg.startsWith('--json='))?.slice('--json='.length) ?? null;

  let cases = DEFAULT_CASES;
  if (only !== undefined) {
    if (!TRACE_NAMES.includes(only as TraceName)) {
      throw new Error(`unknown trace ${only}; known: ${TRACE_NAMES.join(', ')}`);
    }
    cases = cases.filter((testCase) => testCase.trace === only);
  }
  if (full) cases = cases.map((testCase) => ({ ...testCase, patches: Number.MAX_SAFE_INTEGER }));

  // Needed as soon as the implementations differ by orders of magnitude: at full trace
  // length v0 takes hours, so a run that includes it is a run nobody waits for.
  const wanted = argv.find((arg) => arg.startsWith('--subject='))?.slice('--subject='.length);
  const subjects =
    wanted === undefined
      ? SUBJECTS
      : SUBJECTS.filter((subject) => subject.name.toLowerCase().includes(wanted.toLowerCase()));
  if (subjects.length === 0) {
    throw new Error(
      `no subject matches ${String(wanted)}; known: ${SUBJECTS.map((s) => s.name).join(', ')}`,
    );
  }

  return { cases, subjects, json };
}

async function main(): Promise<void> {
  const { cases, subjects, json } = parseArgs(process.argv.slice(2));

  if ((globalThis as { gc?: () => void }).gc === undefined) {
    process.stderr.write('note: run with --expose-gc for heap numbers\n');
  }

  const traceResults: TraceResult[] = [];
  for (const testCase of cases) {
    for (const subject of subjects) {
      process.stderr.write(`${subject.name} on ${testCase.trace}…\n`);
      traceResults.push(await runTraceCase(subject, testCase));
    }
  }

  console.log('\n## Replaying real editing traces\n');
  console.log(reportTraces(traceResults));

  const shapes: readonly MergeShape[] = ['same-position', 'separate-regions'];
  const mergeRows: string[][] = [];
  for (const shape of shapes) {
    for (const size of [1_000, 10_000]) {
      for (const subject of subjects) {
        process.stderr.write(`${subject.name} merging ${String(size)} ops (${shape})…\n`);
        const timing = runMergeCase(subject, size, shape);
        mergeRows.push([
          shape,
          String(size),
          subject.name,
          formatMs(timing.medianMs),
          formatRate(size, timing.medianMs),
        ]);
      }
    }
  }

  console.log('\n## Merging concurrent operations\n');
  console.log(table(['shape', 'concurrent ops', 'subject', 'median', 'throughput'], mergeRows));

  if (json !== null) {
    writeFileSync(json, JSON.stringify({ traces: traceResults, merges: mergeRows }, null, 2));
    process.stderr.write(`wrote ${json}\n`);
  }
}

await main();
