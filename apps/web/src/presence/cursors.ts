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

/**
 * Short initials for the presence label. First-name + last-name initials
 * when the name has multiple parts, otherwise the first two letters of the
 * single word. Falls back to `?` when the string is empty. Same pattern the
 * ShareDialog and CommentPanel avatars use, so a user's initials are the
 * same across every collab surface.
 */
function initialsOf(name: string): string {
  const parts = name.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length === 0) return '?';
  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase();
  }
  return `${parts[0]!.charAt(0).toUpperCase()}${parts[parts.length - 1]!.charAt(0).toUpperCase()}`;
}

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
    caret.style.setProperty('--peer-color', this.#color);
    caret.style.borderColor = this.#color;
    // The caret lives inside the editor's content, so without this a screen reader
    // announces a colleague's name in the middle of the sentence being read.
    caret.setAttribute('aria-hidden', 'true');

    // Small circular flag at the caret top — visible at rest even when the
    // full label is not, so a distant peer is still traceable in the file.
    const flag = document.createElement('span');
    flag.className = 'peer-flag';
    flag.style.backgroundColor = this.#color;

    const label = document.createElement('span');
    label.className = 'peer-label';
    label.style.backgroundColor = this.#color;

    const avatar = document.createElement('span');
    avatar.className = 'peer-label-avatar';
    // textContent, never innerHTML: the name comes from another user.
    avatar.textContent = initialsOf(this.#name);

    const nameNode = document.createElement('span');
    nameNode.className = 'peer-label-name';
    nameNode.textContent = this.#name;

    label.append(avatar, nameNode);
    caret.append(flag, label);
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
  // A permanent 6px dot at the top of the caret line — small enough not to
  // catch the eye at rest, big enough to trace someone in a long file.
  '.peer-flag': {
    position: 'absolute',
    top: '-3px',
    left: '-3px',
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    boxShadow: '0 0 0 1px rgba(0,0,0,0.15), 0 1px 3px rgba(0,0,0,0.35)',
    pointerEvents: 'none',
  },
  // Full name label. Hidden by default; a hover on the caret / flag brings
  // it in with a short fade so a still peer does not litter the pane with
  // floating name badges. Uses `visibility` so keyboard focus stays intact.
  '.peer-label': {
    position: 'absolute',
    bottom: 'calc(100% + 4px)',
    left: '-4px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 8px 2px 2px',
    borderRadius: '999px',
    fontFamily: 'var(--font-sans)',
    fontSize: '11px',
    fontWeight: '500',
    lineHeight: '1.4',
    color: '#fff',
    whiteSpace: 'nowrap',
    // The label must never swallow a click meant for the text underneath it.
    pointerEvents: 'none',
    boxShadow: '0 4px 12px -6px rgba(0,0,0,0.35), 0 0 0 1px rgba(0,0,0,0.08)',
    opacity: '0',
    transform: 'translateY(2px)',
    transition: 'opacity 140ms ease, transform 140ms ease',
    // A short tail linking the pill to the caret head.
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '100%',
      left: '5px',
      width: '2px',
      height: '4px',
      background: 'var(--peer-color, currentColor)',
      borderRadius: '0 0 1px 1px',
    },
  },
  '.peer-caret:hover .peer-label': {
    opacity: '1',
    transform: 'translateY(0)',
  },
  // Circular initials avatar at the label's leading edge.
  '.peer-label-avatar': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    borderRadius: '50%',
    background: 'rgba(0,0,0,0.18)',
    fontSize: '9px',
    fontWeight: '700',
    letterSpacing: '0.02em',
    flex: 'none',
  },
  '.peer-label-name': {
    display: 'inline-block',
    maxWidth: '14rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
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
