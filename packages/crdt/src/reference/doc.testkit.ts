/**
 * Shared test infrastructure for the reference `Doc`.
 *
 * This file is test code that happens to live next to the code it exercises: it is
 * excluded from the build and from coverage, and it is allowed to import fast-check,
 * which the package itself may never do.
 *
 * Edits are generated as *data* (`EditCommand`) rather than by a random number
 * generator, so fast-check can shrink a failing case down to the smallest sequence of
 * edits that still reproduces it. A seeded RNG would give reproducibility but not
 * shrinking, and a twelve-step counterexample is worth far more than a 200-step one.
 */

import fc from 'fast-check';

import type { Patch, Update } from '../types.js';
import { Doc } from './doc.js';

export type EditCommand =
  | { readonly kind: 'insert'; readonly at: number; readonly text: string }
  | { readonly kind: 'delete'; readonly at: number; readonly count: number };

/**
 * Commands carry unbounded positions on purpose; `applyCommand` folds them into the
 * document's current length. Generating "a valid index for the current state" is not
 * possible for an arbitrary, and rejecting invalid ones would throw most runs away.
 */
export const editCommand: fc.Arbitrary<EditCommand> = fc.oneof(
  fc.record({
    kind: fc.constant('insert' as const),
    at: fc.nat({ max: 1000 }),
    text: fc.string({ minLength: 1, maxLength: 8 }),
  }),
  fc.record({
    kind: fc.constant('delete' as const),
    at: fc.nat({ max: 1000 }),
    count: fc.nat({ max: 8 }),
  }),
);

export const editCommands = (maxLength = 40): fc.Arbitrary<EditCommand[]> =>
  fc.array(editCommand, { maxLength });

/** Text including characters outside the Basic Multilingual Plane, to exercise surrogate pairs. */
export const textWithAstralChars = fc.string({
  unit: fc.constantFrom('a', 'b', '\n', 'é', '😀', '👍', '€'),
  maxLength: 12,
});

/**
 * The minimum a thing must do to be driven by `applyCommand`.
 *
 * Structural rather than `Doc` so the differential harness can drive v1 and v2 — and a
 * deliberately broken implementation — through the same scripts.
 */
export interface EditableDoc {
  readonly length: number;
  insert(index: number, text: string): Update;
  delete(index: number, length: number): Update;
}

/** Folds a command into a valid edit for `doc`'s current length, then applies it. */
export function applyCommand(doc: EditableDoc, command: EditCommand): Update {
  const length = doc.length;

  if (command.kind === 'insert') {
    return doc.insert(command.at % (length + 1), command.text);
  }

  if (length === 0) {
    return { inserts: [], deletes: [] };
  }
  const at = command.at % length;
  const count = (command.count % (length - at)) + 1;
  return doc.delete(at, count);
}

/**
 * The same command applied to a plain string. This is the oracle: whatever the CRDT
 * does to a document with a single writer must match what these three lines do.
 */
export function applyCommandToString(text: string, command: EditCommand): string {
  if (command.kind === 'insert') {
    const at = command.at % (text.length + 1);
    return text.slice(0, at) + command.text + text.slice(at);
  }

  if (text.length === 0) {
    return text;
  }
  const at = command.at % text.length;
  const count = (command.count % (text.length - at)) + 1;
  return text.slice(0, at) + text.slice(at + count);
}

/** Applies a patch list to a string with the sequential semantics the editor uses. */
export function applyPatches(text: string, patches: readonly Patch[]): string {
  let result = text;
  for (const patch of patches) {
    result =
      patch.type === 'insert'
        ? result.slice(0, patch.index) + patch.text + result.slice(patch.index)
        : result.slice(0, patch.index) + result.slice(patch.index + patch.length);
  }
  return result;
}

/** Merges several updates into one. Order is preserved; the receiver tolerates any order. */
export function mergeUpdates(updates: readonly Update[]): Update {
  return {
    inserts: updates.flatMap((update) => update.inserts),
    deletes: updates.flatMap((update) => update.deletes),
  };
}

export function isEmpty(update: Update): boolean {
  return update.inserts.length === 0 && update.deletes.length === 0;
}

/**
 * Indexed access that fails loudly instead of handing back `undefined`.
 *
 * `noUncheckedIndexedAccess` is on, and sprinkling non-null assertions through the
 * tests would hide exactly the off-by-one mistakes these tests exist to catch.
 */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`index ${String(index)} out of range (length ${String(items.length)})`);
  }
  return item;
}

/**
 * How many runs a property test should do.
 *
 * The default keeps CI quick; the long profile is opt-in so that a nightly or manual
 * run can push the same properties far harder without slowing every commit down.
 */
export function fuzzRuns(fallback: number): number {
  const raw = process.env.CRDT_FUZZ_RUNS;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Creates `count` replicas named A, B, C, … */
export function createReplicas(count: number): Doc[] {
  return Array.from({ length: count }, (_, i) => new Doc(String.fromCharCode(65 + i)));
}
