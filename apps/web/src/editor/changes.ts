import type { SequenceDoc, Patch, Update } from '@tandem/crdt';
import { ChangeSet, type ChangeSpec } from '@codemirror/state';

/**
 * Translation between CodeMirror's index-based changes and the CRDT's operations.
 *
 * These two functions are the whole binding. They are kept free of `EditorView` so they
 * can be tested headlessly — the interesting mistakes here are off-by-one errors, and
 * catching those should not require a browser.
 */

/**
 * Turns one CodeMirror transaction into CRDT operations.
 *
 * `iterChanges` reports every change with positions in the document *before* the
 * transaction (`fromA`/`toA`) and *after* it (`fromB`/`toB`). We apply them to the CRDT
 * one at a time, so after the first change the CRDT no longer matches either coordinate
 * system: it sits somewhere in between.
 *
 * Tracking `offset` is what reconciles that. It accumulates how much the document has
 * grown or shrunk from the changes applied so far, so `fromA + offset` is where the next
 * change belongs in the CRDT's current state.
 *
 * Deletion happens before insertion within a change, because a replacement is exactly
 * that: remove the old span, then insert the new text where it was.
 */
export function applyChangeSet(doc: SequenceDoc, changes: ChangeSet): Update[] {
  const updates: Update[] = [];
  let offset = 0;

  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const at = fromA + offset;
    const removed = toA - fromA;

    if (removed > 0) updates.push(doc.delete(at, removed));

    const text = inserted.toString();
    if (text.length > 0) updates.push(doc.insert(at, text));

    offset += text.length - removed;
  });

  return updates.filter((update) => update.inserts.length > 0 || update.deletes.length > 0);
}

/**
 * Turns CRDT patches into a single CodeMirror `ChangeSet`.
 *
 * Patches are sequential: each index is valid only once every earlier patch has been
 * applied. A `ChangeSet` built from an array is not — its positions all refer to the
 * document before the transaction, and the entries have to be ordered and disjoint.
 *
 * `compose` is exactly the bridge between the two. Each patch is turned into a change
 * set over the document the previous ones produced, and composing them yields one
 * change set in the original coordinate system.
 *
 * Doing this with a running offset instead would assume the patches arrive in ascending
 * index order. They do not: inserts are emitted as operations integrate, and integration
 * order follows causality, not position.
 */
export function patchesToChanges(patches: readonly Patch[], docLength: number): ChangeSet {
  let changes = ChangeSet.empty(docLength);

  for (const patch of patches) {
    const spec: ChangeSpec =
      patch.type === 'insert'
        ? { from: patch.index, insert: patch.text }
        : { from: patch.index, to: patch.index + patch.length };
    changes = changes.compose(ChangeSet.of(spec, changes.newLength));
  }

  return changes;
}
