import type { SequenceDoc } from '@tandem/crdt';

import type { Comment, CommentAnchor } from '../api/client.js';

/**
 * Turning a comment's anchor back into a range in the document as it reads now.
 *
 * A comment is attached to CRDT identities rather than to offsets, so it keeps its words
 * while other people insert and delete around it. That is the whole reason for the
 * indirection: an offset would drift the moment somebody typed a paragraph above.
 *
 * An anchor stops resolving when its characters are deleted and then collected
 * (ADR-0011). The comment is then **outdated** rather than broken: the text it was about
 * is genuinely gone, and it stays readable because the quote was stored with it.
 */

/** A comment placed against the current text, or placed nowhere. */
export interface PlacedComment {
  readonly comment: Comment;
  /** Null when the anchor no longer resolves. */
  readonly range: { from: number; to: number } | null;
}

/**
 * Where a comment sits now, or null if nowhere.
 *
 * Both ends must resolve. A half-resolved anchor — one end deleted, one not — would give
 * a range that is arbitrary at one end, and drawing a highlight over text the comment was
 * never about is worse than admitting it cannot be placed.
 */
export function resolveAnchor(
  doc: SequenceDoc,
  anchor: CommentAnchor,
): { from: number; to: number } | null {
  const start = doc.indexOf(anchor.start.id, anchor.start.assoc);
  const end = doc.indexOf(anchor.end.id, anchor.end.assoc);
  // `indexOf` answers -1 for an identity it has never heard of, which is also what a
  // collected character looks like from here.
  if (start < 0 || end < 0) return null;

  const from = Math.min(start, end);
  const to = Math.max(start, end);
  // A range that has collapsed to nothing is a comment whose words were all deleted,
  // even if the characters either side of them survive.
  return from === to ? null : { from, to };
}

export function placeComments(doc: SequenceDoc, comments: readonly Comment[]): PlacedComment[] {
  return comments.map((comment) => ({ comment, range: resolveAnchor(doc, comment.anchor) }));
}

/**
 * The anchor to store for a selection.
 *
 * The ends are anchored to the characters *inside* the selection rather than to the
 * positions either side of it. Anchoring to the outside would make a comment swallow
 * anything typed at its edges, which is how a note about one word ends up highlighting
 * the sentence somebody wrote next to it.
 */
export function anchorForSelection(
  doc: SequenceDoc,
  from: number,
  to: number,
): CommentAnchor | null {
  if (to <= from || from < 0 || to > doc.length) return null;
  // The two ends lean in opposite directions, and that is the point. The start sticks to
  // the *front* of its character (`assoc: 1`) and the end to the *back* of its own
  // (`assoc: -1`), so the range covers exactly the characters that were selected and
  // nothing typed against either boundary.
  return {
    start: { id: doc.idAt(from + 1), assoc: 1 },
    end: { id: doc.idAt(to), assoc: -1 },
  };
}
