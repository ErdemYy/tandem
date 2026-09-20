/**
 * The vocabulary of the CRDT. See docs/adr/0002-rga-sequence-crdt.md for why these
 * shapes are what they are; the short version is repeated here so that reading the
 * types alone is enough to use them correctly.
 */

/** Identifies a replica. One per browser tab — never shared, never reused. */
export type ClientId = string;

/**
 * Identifies a single inserted character.
 *
 * `seq` is a gapless counter per replica. Only inserts consume one: a delete creates
 * nothing, so it needs no identity of its own.
 */
export interface OpId {
  readonly client: ClientId;
  readonly seq: number;
}

/**
 * An insertion of one or more consecutive characters.
 *
 * This is a run-length encoding. For `value` of length n it describes n characters,
 * where character k (0-based) has:
 *
 * - `id` &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;`{ client, seq + k }`
 * - `lamport` `lamport + k`
 * - `origin` &nbsp;the previous character's id, or this op's `origin` when k is 0
 *
 * So a run is exactly what it would have been as n separate single-character ops —
 * the encoding saves space, it does not change meaning.
 */
export interface InsertOp {
  readonly id: OpId;
  readonly lamport: number;
  /** The character this one was inserted after. `null` means the start of the document. */
  readonly origin: OpId | null;
  readonly value: string;
}

/**
 * Marks the characters `{ client, seq }` through `{ client, seq + len - 1 }` as deleted.
 *
 * Deletes name ids that already exist, so applying one is idempotent and commutative,
 * and never has to wait for anything. A range whose characters this replica has not
 * seen yet is still applied: those characters are born deleted when they arrive.
 */
export interface DeleteRange {
  readonly client: ClientId;
  readonly seq: number;
  readonly len: number;
}

/** A batch of changes to send to, or receive from, another replica. */
export interface Update {
  inserts: InsertOp[];
  deletes: DeleteRange[];
}

/**
 * Maps each known replica to the next `seq` expected from it — so a value of 3 means
 * seqs 0, 1 and 2 have been integrated.
 *
 * Only inserts are tracked. Deletes are invisible here, which is why a sync always
 * carries the whole delete set (ADR-0002).
 */
export type VersionVector = Record<ClientId, number>;

/**
 * An index-based edit for the editor to apply.
 *
 * Patches are ordered and **sequential**: each one's `index` is valid only after every
 * earlier patch in the same array has been applied.
 */
export type Patch =
  | { readonly type: 'insert'; readonly index: number; readonly text: string }
  | { readonly type: 'delete'; readonly index: number; readonly length: number };

/**
 * A cursor position anchored to a character rather than to an index, so that remote
 * edits elsewhere in the document do not drag it around.
 *
 * `assoc` says which side of the gap the cursor belongs to: -1 sticks to the character
 * on the left (text typed at the cursor pushes the cursor right, which is what a caret
 * normally does), +1 sticks to the character on the right.
 */
export interface OpRef {
  readonly id: OpId | null;
  readonly assoc: -1 | 1;
}
