/**
 * Turning "restore this version" into an ordinary edit.
 *
 * A CRDT has no way to remove operations from its history — every operation it has seen
 * is part of the document, and there is no "the document without these". So restoring a
 * version is not a rewind. It is a normal edit that happens to make the text equal to
 * what it used to be, which means it merges with everyone else's concurrent work and
 * every replica converges on it, exactly like any other change.
 *
 * The diff is a common prefix and suffix, which collapses the whole restore into one
 * replacement. That is deliberately not a minimal edit script: a smarter diff would
 * preserve more character identities, and the only thing that buys is that a cursor
 * parked inside an untouched island keeps its anchor. Phase 6 can measure whether that
 * is worth a Myers diff; until then, simple and obviously correct wins.
 */

export interface Replacement {
  /** Where the replaced span starts. */
  readonly at: number;
  /** How many characters to remove. Zero for a pure insertion. */
  readonly remove: number;
  /** What to put there. Empty for a pure deletion. */
  readonly insert: string;
}

/**
 * The single replacement that turns `current` into `target`, or null when they already
 * match.
 */
export function replacementFor(current: string, target: string): Replacement | null {
  if (current === target) return null;

  const max = Math.min(current.length, target.length);

  let prefix = 0;
  while (prefix < max && current.charCodeAt(prefix) === target.charCodeAt(prefix)) prefix += 1;

  let suffix = 0;
  while (
    suffix < max - prefix &&
    current.charCodeAt(current.length - 1 - suffix) ===
      target.charCodeAt(target.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  // The prefix and suffix scans can each stop in the middle of a surrogate pair, which
  // would split an emoji into two halves that are individually valid but together are
  // not the character anyone typed. Backing off by one puts the boundary between
  // characters again.
  prefix = retreatOffPair(current, prefix);
  suffix =
    retreatOffPair(current, current.length - suffix) === current.length - suffix
      ? suffix
      : suffix - 1;

  return {
    at: prefix,
    remove: current.length - prefix - suffix,
    insert: target.slice(prefix, target.length - suffix),
  };
}

/** Moves an index back off the low half of a surrogate pair. */
function retreatOffPair(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  const previous = text.charCodeAt(index - 1);
  const insidePair = previous >= 0xd800 && previous <= 0xdbff && code >= 0xdc00 && code <= 0xdfff;
  return insidePair ? index - 1 : index;
}
