import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';

import type { PeerCursor } from './anchors.js';

/**
 * Drawing other people's cursors.
 *
 * Held in a `StateField` rather than in React state, because CodeMirror has to map the
 * positions through every transaction that lands between one presence message and the
 * next. Without that mapping a remote caret would sit one character out of place from
 * the moment the local user typed until the peer's next heartbeat.
 */

export const setPeerCursors = StateEffect.define<readonly PeerCursor[]>();

class CaretWidget extends WidgetType {
  readonly #name: string;
  readonly #color: string;

  constructor(name: string, color: string) {
    super();
    this.#name = name;
    this.#color = color;
  }

  override eq(other: CaretWidget): boolean {
    // Without this CodeMirror rebuilds the DOM on every presence message, which makes
    // the label flicker roughly ten times a second.
    return other.#name === this.#name && other.#color === this.#color;
  }

  override toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = 'peer-caret';
    caret.style.borderColor = this.#color;
    // The caret lives inside the editor's content, so without this a screen reader
    // announces a colleague's name in the middle of the sentence being read.
    caret.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'peer-label';
    label.style.backgroundColor = this.#color;
    // textContent, never innerHTML: the name comes from another user.
    label.textContent = this.#name;

    caret.appendChild(label);
    return caret;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function decorationsFor(peers: readonly PeerCursor[], docLength: number): DecorationSet {
  const ranges = [];

  for (const peer of peers) {
    const anchor = Math.max(0, Math.min(peer.selection.anchor, docLength));
    const head = Math.max(0, Math.min(peer.selection.head, docLength));
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);

    if (from !== to) {
      ranges.push(
        Decoration.mark({
          class: 'peer-selection',
          attributes: { style: `background-color: ${peer.color}33` },
        }).range(from, to),
      );
    }

    ranges.push(
      Decoration.widget({
        widget: new CaretWidget(peer.name, peer.color),
        // The caret belongs after any text inserted at the same position, so a local
        // insert at the peer's position does not push the local caret past theirs.
        side: 1,
      }).range(head),
    );
  }

  // Decoration.set sorts for us; the flag is what allows widgets and marks to share a
  // position without the set rejecting them as overlapping.
  return Decoration.set(ranges, true);
}

const peerCursorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setPeerCursors)) {
        return decorationsFor(effect.value, transaction.newDoc.length);
      }
    }
    // No new presence: carry the existing cursors through this transaction's changes,
    // so they stay put relative to the text rather than to the index.
    return decorations.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const peerCursorTheme = EditorView.baseTheme({
  '.peer-caret': {
    position: 'relative',
    // Selecting a paragraph must not put somebody else's name on the clipboard.
    userSelect: 'none',
    borderLeft: '2px solid',
    marginLeft: '-1px',
    // Zero width so the caret sits between characters instead of shifting the text.
    display: 'inline-block',
    height: '1.2em',
    verticalAlign: 'text-bottom',
  },
  '.peer-label': {
    position: 'absolute',
    top: '-1.35em',
    left: '-2px',
    padding: '0 4px',
    borderRadius: '3px',
    fontSize: '0.7rem',
    lineHeight: '1.4',
    color: '#fff',
    whiteSpace: 'nowrap',
    // The label must never swallow a click meant for the text underneath it.
    pointerEvents: 'none',
    opacity: '0.9',
  },
  '.peer-selection': { borderRadius: '2px' },
});

export function peerCursors(): Extension {
  return [peerCursorField, peerCursorTheme];
}

/** Replaces the drawn cursors. Called when a presence message arrives. */
export function showPeerCursors(view: EditorView, peers: readonly PeerCursor[]): void {
  view.dispatch({ effects: setPeerCursors.of(peers) });
}
