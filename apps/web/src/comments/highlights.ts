import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';

/**
 * Drawing the commented ranges on the text.
 *
 * The ranges arrive already resolved — `comments/anchors.ts` turns each comment's CRDT
 * identities into positions in the document as it currently reads. This file only draws
 * them, and re-draws them when the text changes underneath.
 *
 * Held in a `StateField` rather than in React state for the same reason peer cursors
 * are: CodeMirror has to map the positions through every change set, and a React render
 * always arrives a beat late. Between a keystroke and the next resolve, the mapping is
 * what keeps a highlight on its words.
 */

export interface CommentRange {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly resolved: boolean;
}

export const setCommentRanges = StateEffect.define<readonly CommentRange[]>();
/** Which comment the reader is pointing at, so its range can be picked out. */
export const setActiveComment = StateEffect.define<string | null>();

const highlight = Decoration.mark({ class: 'comment-range' });
const resolvedHighlight = Decoration.mark({ class: 'comment-range comment-range-resolved' });
const activeHighlight = Decoration.mark({ class: 'comment-range comment-range-active' });

function build(
  ranges: readonly CommentRange[],
  active: string | null,
  length: number,
): DecorationSet {
  return Decoration.set(
    ranges
      // A range can be stale for a frame — resolved against a document one keystroke
      // ago — so it is clamped rather than trusted. An out-of-range decoration throws.
      .map((range) => ({
        range,
        from: Math.max(0, Math.min(range.from, length)),
        to: Math.max(0, Math.min(range.to, length)),
      }))
      .filter((entry) => entry.from < entry.to)
      .map((entry) =>
        (entry.range.id === active
          ? activeHighlight
          : entry.range.resolved
            ? resolvedHighlight
            : highlight
        ).range(entry.from, entry.to),
      ),
    true,
  );
}

interface State {
  readonly ranges: readonly CommentRange[];
  readonly active: string | null;
  readonly decorations: DecorationSet;
}

const field = StateField.define<State>({
  create() {
    return { ranges: [], active: null, decorations: Decoration.none };
  },
  update(value, transaction) {
    let next = value;

    for (const effect of transaction.effects) {
      if (effect.is(setCommentRanges)) {
        next = { ...next, ranges: effect.value };
      } else if (effect.is(setActiveComment)) {
        next = { ...next, active: effect.value };
      } else {
        continue;
      }
      return {
        ...next,
        decorations: build(next.ranges, next.active, transaction.state.doc.length),
      };
    }

    if (!transaction.docChanged) return value;
    // Mapped through the change rather than rebuilt from the stored positions: the
    // ranges were resolved against the document before this edit, and mapping is what
    // keeps the highlight on its words until the next resolve arrives.
    return { ...value, decorations: value.decorations.map(transaction.changes) };
  },
  provide: (self) => EditorView.decorations.from(self, (value) => value.decorations),
});

export function commentHighlights(): Extension {
  return [field];
}

export function showCommentRanges(view: EditorView, ranges: readonly CommentRange[]): void {
  view.dispatch({ effects: setCommentRanges.of(ranges) });
}

export function highlightComment(view: EditorView, id: string | null): void {
  view.dispatch({ effects: setActiveComment.of(id) });
}
