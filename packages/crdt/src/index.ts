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
export { DocV2 } from './v2/doc.js';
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
