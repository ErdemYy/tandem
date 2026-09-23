/**
 * @tandem/crdt — a sequence CRDT for collaborative plain-text editing.
 *
 * Two constraints this package keeps, both enforced by lint and CI:
 *   1. zero runtime dependencies;
 *   2. no Node- or DOM-specific APIs — the same code runs in the browser and on the
 *      server, which is why the project is TypeScript end to end (ADR-0001).
 *
 * The algorithm, and the reasoning behind every choice in it, is in
 * docs/adr/0002-rga-sequence-crdt.md. Start there, not here.
 */

export { Doc } from './reference/doc.js';
export { STATE_FORMAT_BINARY, STATE_FORMAT_JSON } from './binary/state.js';
/**
 * v1 stores consecutive characters as runs. Same algorithm, same results — checked
 * against the reference by `v1/doc.v1.test.ts` — but a different representation.
 * Exported so the benchmarks can measure it; the application still runs on `Doc`.
 */
export { DocV1 } from './v1/doc.js';
/**
 * v2 holds v1's blocks in an order-statistic tree, so index-to-block and
 * block-to-index are both logarithmic instead of linear. Same algorithm again, and
 * held to the same differential suite.
 */
export { CollectedOriginError, DocV2 } from './v2/doc.js';

/**
 * The implementation the application actually runs on.
 *
 * All three stay exported — `Doc` because it is the reference the others are tested
 * against, `DocV1` and `DocV2` because the benchmarks measure all of them — but the
 * server and the client import this alias. Which implementation ships is then one line
 * here rather than a decision scattered across two applications, and a reader can see
 * the answer without grepping.
 *
 * It is `DocV2`: the same RGA, the same output on 200,000 randomised differential
 * scripts, and between parity and five times faster than Yjs where v0 was twelve to a
 * hundred and twenty-eight times slower. See docs/BENCHMARKS.md.
 */
export { DocV2 as SequenceDoc } from './v2/doc.js';
export type {
  ClientId,
  DeleteRange,
  InsertOp,
  OpId,
  OpRef,
  Patch,
  Update,
  VersionVector,
} from './types.js';

/**
 * The file-tree CRDT (ADR-0016).
 *
 * `FileTreeReference` is the obviously-correct implementation — LWW-registers for
 * path and language, monotonic delete tombstone, pending queue for out-of-order
 * delivery. It is what workspaces (ADR-0015) run on. If a faster shape becomes
 * worth having later, it will be tested differentially against this one, the same
 * way `DocV1` and `DocV2` are tested against `Doc`.
 */
export { FileTreeReference } from './file-tree/reference.js';
export type {
  FileId,
  FileRecord,
  FileSummary,
  FileTreeOp,
  LWWRegister,
} from './file-tree/types.js';
