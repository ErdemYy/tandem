import type { SequenceDoc, Patch, Update } from '@tandem/crdt';
import {
  Annotation,
  Compartment,
  EditorState,
  Transaction,
  type Extension,
} from '@codemirror/state';
import { type EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

import { applyChangeSet, patchesToChanges } from './changes.js';

/**
 * The CodeMirror extension that keeps the editor and the CRDT in step.
 *
 * Two directions, and the loop between them is the thing to get right:
 *
 *   editor → CRDT   an update listener converts the transaction's changes into
 *                   operations and hands them to `onLocalUpdate`.
 *   CRDT → editor   `applyRemotePatches` dispatches a transaction built from the
 *                   patches `applyUpdate` returned.
 *
 * Without a marker on the second kind, the update listener would see it, convert it
 * back into operations, and send the remote edit out again as if it were local. That is
 * the echo loop, and this annotation is what stops it.
 */
const remoteAnnotation = Annotation.define<boolean>();

/** True when this transaction came from a remote replica rather than from the user. */
export function isRemote(update: ViewUpdate): boolean {
  return update.transactions.some((tr) => tr.annotation(remoteAnnotation) === true);
}

export interface CollabOptions {
  readonly doc: SequenceDoc;
  readonly onLocalUpdate: (update: Update) => void;
  /** Called when the caret or selection moves, for presence. */
  readonly onSelection?: (selection: { anchor: number; head: number }) => void;
}

/**
 * Holds the editable/read-only setting so it can be changed after the fact.
 *
 * The role is not known when the editor is created — it arrives with the `sync` that
 * answers the handshake — so this has to be reconfigurable rather than fixed.
 */
const editableCompartment = new Compartment();

export function collab({ doc, onLocalUpdate, onSelection }: CollabOptions): Extension {
  return [
    ViewPlugin.define(() => ({
      update(viewUpdate: ViewUpdate) {
        if (viewUpdate.docChanged && !isRemote(viewUpdate)) {
          for (const update of applyChangeSet(doc, viewUpdate.changes)) {
            onLocalUpdate(update);
          }
        }
        // Reported after the document has been updated, so the anchors name characters
        // the CRDT already knows about. A remote change moves the local caret's index
        // without the user touching anything, and peers need to hear about that too.
        if (viewUpdate.docChanged || viewUpdate.selectionSet) {
          const range = viewUpdate.state.selection.main;
          onSelection?.({ anchor: range.anchor, head: range.head });
        }
      },
    })),
    editableCompartment.of([]),
  ];
}

/**
 * Makes the editor read-only.
 *
 * This is a courtesy, not the enforcement: the server rejects a viewer's updates and
 * closes the connection, because the socket is reachable without the UI. Without this,
 * a viewer who typed would simply be disconnected, which is a poor way to learn that
 * you have read-only access.
 */
/**
 * Read-only for a viewer, but still a real editor to sit in.
 *
 * `EditorState.readOnly` blocks every modification. `EditorView.editable.of(false)` is
 * deliberately *not* set with it: that makes the content `contenteditable=false`, which
 * takes away the caret — and with it the ability to select text with the keyboard at
 * all. A viewer who cannot select cannot comment, and a keyboard user who cannot select
 * cannot read carefully either. The server refuses their edits regardless, which is
 * where the guarantee actually lives.
 */
export function setEditable(view: EditorView, editable: boolean): void {
  view.dispatch({
    effects: editableCompartment.reconfigure(editable ? [] : [EditorState.readOnly.of(true)]),
  });
}

/**
 * Applies remote patches to the view in a single, marked transaction.
 *
 * `addToHistory: false` keeps other people's edits out of this user's undo stack —
 * pressing ctrl+Z must undo what *you* typed, not the last thing a colleague did.
 */
export function applyRemotePatches(view: EditorView, patches: readonly Patch[]): void {
  if (patches.length === 0) return;
  view.dispatch({
    changes: patchesToChanges(patches, view.state.doc.length),
    annotations: [
      remoteAnnotation.of(true),
      // Remote edits are not the user's to undo.
      Transaction.addToHistory.of(false),
    ],
  });
}

/** Builds a fresh state whose text matches the CRDT. Used when the document first loads. */
export function stateFromDoc(doc: SequenceDoc, extensions: Extension): EditorState {
  return EditorState.create({ doc: doc.toString(), extensions });
}
