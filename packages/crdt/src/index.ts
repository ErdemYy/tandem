/**
 * @tandem/crdt — sequence CRDT for collaborative plain-text editing.
 *
 * Phase 0 only sets up the package boundary. The RGA-based `Doc` implementation
 * lands in Phase 1 under `src/reference/` (the slow, obviously-correct v0 that
 * later optimized versions are differentially tested against).
 *
 * Two constraints this package must keep (enforced by lint and CI):
 *   1. zero runtime dependencies;
 *   2. no Node- or DOM-specific APIs — the same code runs in the browser and on
 *      the server, which is the whole reason the project is TypeScript end to end.
 */

/** Wire/snapshot format version. Bumped when `encodeState` output changes shape. */
export const STATE_FORMAT_VERSION = 0;

/** Unique identifier of a replica. Generated per browser tab, never shared. */
export type ClientId = string;

/** Identifies a single insert operation: a per-client, gapless counter. */
export interface OpId {
  readonly client: ClientId;
  readonly seq: number;
}

/** Maps each known replica to the next `seq` we expect from it. */
export type VersionVector = Record<ClientId, number>;

export function compareOpId(a: OpId, b: OpId): number {
  if (a.client !== b.client) return a.client < b.client ? -1 : 1;
  return a.seq - b.seq;
}
