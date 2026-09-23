/**
 * Shared test infrastructure for the file-tree CRDT.
 *
 * Everything here is test code that happens to live next to the code it exercises: it
 * is excluded from the build and from coverage.
 */

import fc from 'fast-check';

import type { FileTreeReference } from './reference.js';
import type { FileId, FileTreeOp } from './types.js';

export type EditCommand =
  | { readonly kind: 'create'; readonly path: string; readonly language: string | null }
  | { readonly kind: 'rename'; readonly target: number; readonly path: string }
  | { readonly kind: 'setLang'; readonly target: number; readonly language: string | null }
  | { readonly kind: 'delete'; readonly target: number };

/**
 * Commands carry unbounded indices for `target`; the applier folds them into a real
 * id from the tree's current set — generating "an id the tree happens to know" from
 * scratch is not fast-check-friendly, and rejecting invalid indices throws too many
 * runs away.
 */
export const editCommand: fc.Arbitrary<EditCommand> = fc.oneof(
  fc.record({
    kind: fc.constant('create' as const),
    // Two-character alphabet on purpose: forces path collisions between clients, which
    // is the case the CRDT has to keep sane.
    path: fc.string({ unit: fc.constantFrom('a', 'b', 'c', '/'), minLength: 1, maxLength: 6 }),
    language: fc.option(fc.constantFrom('ts', 'js', 'py'), { nil: null }),
  }),
  fc.record({
    kind: fc.constant('rename' as const),
    target: fc.nat({ max: 100 }),
    path: fc.string({ unit: fc.constantFrom('a', 'b', 'c', '/'), minLength: 1, maxLength: 6 }),
  }),
  fc.record({
    kind: fc.constant('setLang' as const),
    target: fc.nat({ max: 100 }),
    language: fc.option(fc.constantFrom('ts', 'js', 'py'), { nil: null }),
  }),
  fc.record({
    kind: fc.constant('delete' as const),
    target: fc.nat({ max: 100 }),
  }),
);

/** Folds a command into an operation the tree can accept — an unknown target is a no-op. */
export function applyCommand(
  tree: FileTreeReference,
  command: EditCommand,
  nextId: () => FileId,
): FileTreeOp | null {
  if (command.kind === 'create') {
    return tree.createFile(nextId(), command.path, command.language);
  }
  const ids = tree.raw().map((record) => record.id);
  if (ids.length === 0) return null;
  const id = ids[command.target % ids.length]!;
  if (command.kind === 'rename') return tree.renameFile(id, command.path);
  if (command.kind === 'setLang') return tree.setLanguage(id, command.language);
  return tree.deleteFile(id);
}

/**
 * A gapless-per-client id generator, keyed by the caller's clientId.
 *
 * Real code hands `createFile` an id with 128 bits of entropy (ADR-0016) — but tests
 * want reproducible ids that shrink well, so we scope them to the client and count.
 */
export function idFactory(clientId: string): () => FileId {
  let counter = 0;
  return () => {
    counter += 1;
    return `${clientId}#${String(counter)}`;
  };
}

/**
 * A canonical, order-independent view of the tree, used to compare two replicas.
 *
 * Two replicas that saw the same set of ops in any order must produce equal outputs
 * here.
 */
export function canonical(tree: FileTreeReference): {
  id: FileId;
  createdBy: string;
  path: { value: string; lamport: number; client: string };
  language: { value: string | null; lamport: number; client: string };
  deleted: boolean;
  deletedAt: { lamport: number; client: string } | null;
}[] {
  return tree
    .raw()
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((record) => ({
      id: record.id,
      createdBy: record.createdBy,
      path: { ...record.path },
      language: { ...record.language },
      deleted: record.deleted,
      deletedAt: record.deletedAt === null ? null : { ...record.deletedAt },
    }));
}

export function fuzzRuns(fallback: number): number {
  const raw = process.env.CRDT_FUZZ_RUNS;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
