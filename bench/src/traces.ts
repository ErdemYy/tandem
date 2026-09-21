/**
 * Real editing traces, from `josephg/editing-traces`.
 *
 * These are keystroke-by-keystroke recordings of people actually editing documents, and
 * they matter because synthetic workloads flatter a CRDT. Random insertions spread edits
 * evenly across a document; real typing is overwhelmingly sequential, with long runs at
 * one position and occasional jumps. An implementation tuned against random edits can be
 * arbitrarily bad at the thing users actually do.
 *
 * The `ascii_only` variants are used deliberately. Positions in these files are counted
 * in Unicode code points, while this CRDT addresses UTF-16 code units (ADR-0002); in the
 * ascii variants every non-ascii insert has been replaced with an underscore, so the two
 * agree and the benchmark measures the data structure rather than an encoding mismatch.
 *
 * The files are downloaded on first use and cached in `bench/traces/`, which is not
 * committed: two megabytes of someone else's data does not belong in this repository,
 * and the download is reproducible.
 */

import { gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE_URL =
  'https://raw.githubusercontent.com/josephg/editing-traces/master/sequential_traces/ascii_only';

const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'traces');

/** One edit: splice semantics, positions in code units once ascii-only. */
export type Patch = readonly [position: number, deleted: number, inserted: string];

export interface Trace {
  readonly name: string;
  readonly startContent: string;
  readonly endContent: string;
  /** Flattened: the transaction grouping does not affect what the document becomes. */
  readonly patches: readonly Patch[];
}

/** The four traces the project plan names, ordered by size. */
export const TRACE_NAMES = [
  'sveltecomponent',
  'rustcode',
  'seph-blog1',
  'automerge-paper',
] as const;

export type TraceName = (typeof TRACE_NAMES)[number];

async function download(name: string): Promise<Buffer> {
  const url = `${BASE_URL}/${name}.json.gz`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`could not download ${url}: ${String(response.status)}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Loads a trace, downloading it once if it is not already cached.
 *
 * A failure here is reported rather than silently swapped for synthetic data: a
 * benchmark that quietly changes its workload is worse than one that does not run.
 */
export async function loadTrace(name: TraceName): Promise<Trace> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const cached = join(CACHE_DIR, `${name}.json.gz`);

  if (!existsSync(cached)) {
    process.stderr.write(`downloading trace ${name}…\n`);
    writeFileSync(cached, await download(name));
  }

  const raw = JSON.parse(gunzipSync(readFileSync(cached)).toString('utf8')) as {
    startContent: string;
    endContent: string;
    txns: { patches: Patch[] }[];
  };

  const patches: Patch[] = [];
  for (const txn of raw.txns) patches.push(...txn.patches);

  return {
    name,
    startContent: raw.startContent,
    endContent: raw.endContent,
    patches,
  };
}

/** Applies a trace with plain string splicing — the oracle every run is checked against. */
export function applyWithStrings(trace: Trace, limit = trace.patches.length): string {
  let content = trace.startContent;
  for (let i = 0; i < limit; i += 1) {
    const patch = trace.patches[i];
    if (patch === undefined) break;
    const [position, deleted, inserted] = patch;
    content = content.slice(0, position) + inserted + content.slice(position + deleted);
  }
  return content;
}
