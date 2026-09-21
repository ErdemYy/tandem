import type { SequenceDoc, OpRef } from '@tandem/crdt';
import type { AwarenessState } from '@tandem/protocol';

/**
 * Cursor positions that survive other people's edits.
 *
 * A cursor sent as an index is wrong the moment anyone types above it: the receiver
 * applies it to a document that has moved on, and the caret jumps. An anchor names a
 * *character* instead, and the receiver asks its own replica where that character is
 * now. Remote edits then move the index without moving the cursor.
 *
 * `assoc` says which side of the anchored character the cursor sits on. -1 — after it —
 * is what a caret normally does: text typed at the cursor pushes the cursor right.
 */

export interface Selection {
  readonly anchor: number;
  readonly head: number;
}

/** Turns an editor selection into anchors, for broadcasting. */
export function selectionToRefs(
  doc: SequenceDoc,
  selection: Selection,
): { anchor: OpRef; head: OpRef } {
  return {
    anchor: { id: doc.idAt(clamp(selection.anchor, doc.length)), assoc: -1 },
    head: { id: doc.idAt(clamp(selection.head, doc.length)), assoc: -1 },
  };
}

/**
 * Turns a peer's anchors back into indices in *this* replica.
 *
 * Returns null when either end names a character this replica has not seen. That
 * happens routinely — the peer is simply ahead of us — and the honest answer is to draw
 * nothing until we catch up rather than to guess a position.
 */
export function refsToSelection(
  doc: SequenceDoc,
  refs: { anchor: OpRef; head: OpRef } | null,
): Selection | null {
  if (refs === null) return null;

  const anchor = doc.indexOf(refs.anchor.id, refs.anchor.assoc);
  const head = doc.indexOf(refs.head.id, refs.head.assoc);
  if (anchor < 0 || head < 0) return null;

  return { anchor, head };
}

/** A peer's cursor, resolved into this replica's coordinates. */
export interface PeerCursor {
  readonly clientId: string;
  readonly name: string;
  readonly color: string;
  readonly selection: Selection;
}

/** Resolves every peer's anchors, dropping the ones this replica cannot place yet. */
export function resolvePeers(
  doc: SequenceDoc,
  peers: Readonly<Record<string, AwarenessState>>,
): PeerCursor[] {
  const resolved: PeerCursor[] = [];
  for (const [clientId, state] of Object.entries(peers)) {
    const selection = refsToSelection(doc, state.cursor);
    if (selection === null) continue;
    resolved.push({
      clientId,
      name: state.user.name,
      color: state.user.color,
      selection,
    });
  }
  // Sorted so the rendering order does not depend on object key order, which would
  // make decorations flicker as peers come and go.
  return resolved.sort((a, b) => (a.clientId < b.clientId ? -1 : 1));
}

function clamp(index: number, length: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), length));
}

/**
 * A stable colour for a name.
 *
 * Deterministic so the same person keeps the same colour across reloads and across
 * everyone else's screens. The hues are spaced and the lightness fixed, which keeps
 * every result legible against both themes — a random colour would eventually produce
 * a cursor nobody can see.
 */
export function colorFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (Math.imul(hash, 31) + seed.charCodeAt(i)) | 0;
  }
  const hue = Math.abs(hash) % 360;
  return hslToHex(hue, 0.7, 0.45);
}

function hslToHex(h: number, s: number, l: number): string {
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const secondary = chroma * (1 - Math.abs(((h / 60) % 2) - 1));
  const match = l - chroma / 2;

  const sector = Math.floor(h / 60) % 6;
  const rgb: readonly [number, number, number] =
    sector === 0
      ? [chroma, secondary, 0]
      : sector === 1
        ? [secondary, chroma, 0]
        : sector === 2
          ? [0, chroma, secondary]
          : sector === 3
            ? [0, secondary, chroma]
            : sector === 4
              ? [secondary, 0, chroma]
              : [chroma, 0, secondary];

  const channel = (value: number): string =>
    Math.round((value + match) * 255)
      .toString(16)
      .padStart(2, '0');

  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}
