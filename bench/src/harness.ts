/**
 * Measurement plumbing: timing, memory, and the shape of a result.
 *
 * Two rules the rest of the suite depends on. Every timed run is checked for
 * correctness, because a fast wrong answer is not a result. And every number reported is
 * a median of repeated runs after a warm-up, because a single run on a JIT measures when
 * the optimiser happened to fire, not what the code costs.
 */

export interface Timing {
  /** Median wall-clock milliseconds across the measured runs. */
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly runs: number;
}

export interface RunOptions {
  /** Unmeasured runs, to let the JIT settle. */
  readonly warmup?: number;
  /** Measured runs; the median is reported. */
  readonly repeat?: number;
  /** Give up after this long in total, and report what was measured. */
  readonly budgetMs?: number;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Runs `work` repeatedly and reports the median.
 *
 * `verify` is called with whatever `work` returned and must throw if the result is
 * wrong. It runs inside the loop but outside the clock.
 */
export function measure<T>(
  work: () => T,
  verify: (result: T) => void,
  options: RunOptions = {},
): Timing {
  const warmup = options.warmup ?? 1;
  const repeat = options.repeat ?? 5;
  const budgetMs = options.budgetMs ?? 60_000;

  for (let i = 0; i < warmup; i += 1) verify(work());

  const samples: number[] = [];
  const deadline = Date.now() + budgetMs;
  for (let i = 0; i < repeat; i += 1) {
    const start = process.hrtime.bigint();
    const result = work();
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    verify(result);
    samples.push(elapsed);
    // One slow case must not starve the rest of the suite, but a single sample is still
    // a sample — it is reported with its run count so it can be read for what it is.
    if (Date.now() > deadline) break;
  }

  return {
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    runs: samples.length,
  };
}

/**
 * Times only `work`, with `setup` run fresh before each repetition and off the clock.
 *
 * Needed wherever the interesting operation has to be staged. Timing the staging too is
 * the easiest way to publish a number that measures something other than its own name:
 * a merge benchmark that includes the typing beforehand mostly reports the cost of
 * typing.
 */
export function measureStep<S, T>(
  setup: () => S,
  work: (state: S) => T,
  verify: (result: T) => void,
  options: RunOptions = {},
): Timing {
  const warmup = options.warmup ?? 1;
  const repeat = options.repeat ?? 5;
  const budgetMs = options.budgetMs ?? 60_000;

  for (let i = 0; i < warmup; i += 1) verify(work(setup()));

  const samples: number[] = [];
  const deadline = Date.now() + budgetMs;
  for (let i = 0; i < repeat; i += 1) {
    const state = setup();
    const start = process.hrtime.bigint();
    const result = work(state);
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    verify(result);
    samples.push(elapsed);
    if (Date.now() > deadline) break;
  }

  return {
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    runs: samples.length,
  };
}

/**
 * Heap actually retained by `build`, in bytes.
 *
 * Needs `--expose-gc`; without it the number is whatever the collector had not got to
 * yet, so it is reported as null rather than as a plausible-looking lie.
 */
export function measureRetainedHeap(build: () => unknown): number | null {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc === undefined) return null;

  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  const held = build();
  gc();
  gc();
  const after = process.memoryUsage().heapUsed;
  // Keep the object alive across the measurement, or the collector may have taken it.
  void held;
  return after - before;
}

export function formatMs(ms: number): string {
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms >= 1) return `${ms.toFixed(0)} ms`;
  return `${ms.toFixed(2)} ms`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${String(bytes)} B`;
}

export function formatRate(operations: number, ms: number): string {
  if (ms <= 0) return '—';
  const perSecond = operations / (ms / 1000);
  if (perSecond >= 1_000_000) return `${(perSecond / 1_000_000).toFixed(1)}M/s`;
  if (perSecond >= 1000) return `${(perSecond / 1000).toFixed(0)}k/s`;
  return `${perSecond.toFixed(0)}/s`;
}

/** Renders rows as a GitHub-flavoured markdown table, also readable in a terminal. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ')} |`;

  return [
    line(headers),
    `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`,
    ...rows.map(line),
  ].join('\n');
}
