import type { ClientId, OpId } from '../types.js';

/**
 * A minimal Fugue implementation, used only to compare its interleaving behaviour to
 * RGA's on the same edit scripts. **Not for production.**
 *
 * Fugue (Weidner, Nicolaescu, Kleppmann, 2023) differs from RGA in one specific way:
 * each character remembers whether it was inserted to the *left* or the *right* of an
 * anchor, rather than only "after" one. That extra bit is enough to stop two people
 * typing at the same anchor from having their characters interleaved with each other's
 * — which is the pathological case RGA is known for, and which
 * `packages/crdt/src/reference/doc.interleaving.test.ts` measures and pins.
 *
 * This file exists so the comparison in `interleaving-compare.test.ts` can be run on
 * the same scripts as RGA rather than argued about in prose. Every design choice here
 * favours obviousness: the tree is stored as a `parent → children` map and rebuilt
 * on every read. The whole file is O(N²) or worse, and that is fine.
 *
 * ### The tree
 *
 * Each item has a parent (another item, or `null` for a top-level insert) and a side
 * (`L` or `R`) — whether it hangs off the left or the right of the parent. Traversal
 * is the ordinary in-order walk of a binary tree:
 *
 *     inorder(node) = inorder(sorted L-children) ++ node ++ inorder(sorted R-children)
 *
 * Concurrent siblings on the same side of the same parent are ordered by
 * `(lamport asc, client asc)` — any total order will do, provided every replica picks
 * the same one.
 *
 * ### Deciding the side on a local insert
 *
 * When the user inserts a character at visible index `p`, between the item on the left
 * (`L`) and the item on the right (`R`):
 *
 *   - if `L` has no right descendants immediately after it, the new character becomes
 *     `L`'s right-child;
 *   - otherwise it becomes `R`'s left-child.
 *
 * This is the rule that avoids interleaving: when a run is typed backwards at the same
 * anchor, every keystroke after the first hangs off the previous keystroke's *left*
 * side — so the run forms a chain rooted at its first character, and a second person's
 * concurrent chain hangs off a different node and cannot be split by the first.
 */

interface FItem {
  readonly id: OpId;
  readonly lamport: number;
  readonly parent: OpId | null;
  readonly side: 'L' | 'R';
  readonly value: string;
  deleted: boolean;
}

/** A remote insert on the Fugue wire. Carries parent+side instead of RGA's origin. */
export interface FInsertOp {
  readonly id: OpId;
  readonly lamport: number;
  readonly parent: OpId | null;
  readonly side: 'L' | 'R';
  readonly value: string;
}

export interface FDeleteRange {
  readonly client: ClientId;
  readonly seq: number;
  readonly len: number;
}

export interface FUpdate {
  readonly inserts: FInsertOp[];
  readonly deletes: FDeleteRange[];
}

const ROOT = '__root__';

function key(id: OpId | null): string {
  if (id === null) return ROOT;
  return `${String(id.seq)}:${id.client}`;
}

function compare(a: FItem, b: FItem): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.id.client === b.id.client) return 0;
  return a.id.client < b.id.client ? -1 : 1;
}

export class FugueDoc {
  readonly clientId: ClientId;

  /** By stable id. */
  #items = new Map<string, FItem>();
  /** parent-key → children, in insertion order. Sorted at traversal time. */
  #children = new Map<string, FItem[]>();
  /** Per replica, the next `seq` expected from it. */
  #version = new Map<ClientId, number>();
  /** Largest lamport seen. */
  #clock = 0;
  /** Next seq this replica will hand out. */
  #nextSeq = 0;
  /** Inserts blocked on a parent we have not seen. */
  #pending: FInsertOp[] = [];
  /** Ids known to be deleted, whether or not the character itself has arrived. */
  #deleted = new Set<string>();

  constructor(clientId: ClientId) {
    this.clientId = clientId;
  }

  // ---------------------------------------------------------------- traversal

  /** Every character ever inserted, in document order, tombstones included. */
  #linearise(): FItem[] {
    const out: FItem[] = [];
    const walk = (item: FItem): void => {
      const kids = (this.#children.get(key(item.id)) ?? []).slice();
      const left = kids.filter((k) => k.side === 'L').sort(compare);
      const right = kids.filter((k) => k.side === 'R').sort(compare);
      for (const l of left) walk(l);
      out.push(item);
      for (const r of right) walk(r);
    };
    const roots = (this.#children.get(ROOT) ?? []).slice().sort(compare);
    for (const r of roots) walk(r);
    return out;
  }

  toString(): string {
    let text = '';
    for (const item of this.#linearise()) {
      if (!item.deleted) text += item.value;
    }
    return text;
  }

  get length(): number {
    let count = 0;
    for (const item of this.#linearise()) {
      if (!item.deleted) count += 1;
    }
    return count;
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  // ---------------------------------------------------------------- local edits

  /** Returns the parent and side for inserting the first character at visible index. */
  #chooseAnchor(
    index: number,
    linear: FItem[],
  ): {
    parent: OpId | null;
    side: 'L' | 'R';
  } {
    // Left neighbour: the item that occupies visible position `index - 1`, or null.
    // Right neighbour: the item that occupies visible position `index`, or null.
    let seen = 0;
    let leftItem: FItem | null = null;
    let leftPos = -1;
    let rightItem: FItem | null = null;
    for (let i = 0; i < linear.length; i += 1) {
      const item = linear[i]!;
      if (item.deleted) continue;
      if (seen === index - 1) {
        leftItem = item;
        leftPos = i;
      }
      if (seen === index) {
        rightItem = item;
        break;
      }
      seen += 1;
    }

    if (leftItem === null) {
      // Insert at position 0.
      if (rightItem === null) return { parent: null, side: 'R' };
      // If the whole doc is to our right, become the right neighbour's left-child if
      // it has any left descendant just before it in traversal; otherwise become a
      // left-child anyway. Either choice keeps the invariant.
      return { parent: rightItem.id, side: 'L' };
    }
    // If leftItem is the last visible item (nothing to its right in traversal), or if
    // leftItem is IMMEDIATELY followed in traversal by rightItem AND rightItem is not
    // a right-descendant of leftItem, we can safely become leftItem's right-child.
    //
    // "leftItem has no right-descendant sitting between leftItem and rightItem in
    // traversal" is the same question, and easier to check: look at the traversal
    // slice between them.
    const nextInTraversal = leftPos + 1 < linear.length ? linear[leftPos + 1]! : null;
    if (nextInTraversal === null || nextInTraversal.id === rightItem?.id) {
      // Nothing between them in the tree. Safe to hang off leftItem.right.
      // But we also need to check whether leftItem already has a right subtree that
      // just happens to end at rightItem — which means leftItem does have a right
      // descendant, and adding another R-child of leftItem would nest inside it and
      // land somewhere we do not want.
      const leftHasRightDescendant = this.#hasRightDescendant(leftItem);
      if (!leftHasRightDescendant) {
        return { parent: leftItem.id, side: 'R' };
      }
    }
    // Otherwise become rightItem's left-child. Always safe: rightItem's left descendants
    // are traversed before rightItem itself.
    if (rightItem !== null) return { parent: rightItem.id, side: 'L' };
    // No right neighbour either: end of document. leftItem must have a right subtree
    // whose deepest right-child is at the end; append there.
    return { parent: this.#deepestRight(leftItem).id, side: 'R' };
  }

  #hasRightDescendant(item: FItem): boolean {
    const kids = this.#children.get(key(item.id)) ?? [];
    return kids.some((k) => k.side === 'R');
  }

  #deepestRight(item: FItem): FItem {
    let cursor = item;
    while (true) {
      const kids = this.#children.get(key(cursor.id)) ?? [];
      const rights = kids.filter((k) => k.side === 'R').sort(compare);
      if (rights.length === 0) return cursor;
      cursor = rights[rights.length - 1]!;
    }
  }

  insert(index: number, text: string): FUpdate {
    if (!Number.isInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(`insert index ${String(index)} out of range`);
    }
    if (text.length === 0) return { inserts: [], deletes: [] };

    const inserts: FInsertOp[] = [];
    const linear = this.#linearise();
    const anchor = this.#chooseAnchor(index, linear);

    // The first character honours Fugue's choice; the rest form a chain hanging off
    // the previous keystroke's right side. That is what makes forward typing
    // non-interleaving on the wire — every replica's run is one subtree.
    let parent: OpId | null = anchor.parent;
    let side: 'L' | 'R' = anchor.side;
    for (let k = 0; k < text.length; k += 1) {
      const id: OpId = { client: this.clientId, seq: this.#nextSeq + k };
      const lamport = this.#clock + 1 + k;
      const op: FInsertOp = { id, lamport, parent, side, value: text[k]! };
      this.#integrateLocal(op);
      inserts.push(op);
      parent = id;
      side = 'R';
    }
    this.#nextSeq += text.length;

    return { inserts, deletes: [] };
  }

  delete(index: number, length: number): FUpdate {
    const visible = this.length;
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(length) ||
      index < 0 ||
      length < 0 ||
      index + length > visible
    ) {
      throw new RangeError(`delete(${String(index)}, ${String(length)}) out of range`);
    }
    if (length === 0) return { inserts: [], deletes: [] };

    const targets: OpId[] = [];
    let seen = 0;
    for (const item of this.#linearise()) {
      if (item.deleted) continue;
      if (seen >= index && seen < index + length) {
        item.deleted = true;
        this.#deleted.add(key(item.id));
        targets.push(item.id);
      }
      seen += 1;
      if (seen >= index + length) break;
    }
    return { inserts: [], deletes: toRanges(targets) };
  }

  // --------------------------------------------------------------- remote edits

  applyUpdate(update: FUpdate): void {
    for (const range of update.deletes) {
      for (let k = 0; k < range.len; k += 1) {
        const id = key({ client: range.client, seq: range.seq + k });
        this.#deleted.add(id);
        const existing = this.#items.get(id);
        if (existing !== undefined) existing.deleted = true;
      }
    }

    const queue: FInsertOp[] = [...this.#pending, ...update.inserts];
    this.#pending = [];
    let progress = true;
    while (progress) {
      progress = false;
      const blocked: FInsertOp[] = [];
      for (const op of queue.splice(0, queue.length)) {
        if (this.#tryIntegrate(op)) {
          progress = true;
        } else {
          blocked.push(op);
        }
      }
      queue.push(...blocked);
    }
    this.#pending = queue;
  }

  #tryIntegrate(op: FInsertOp): boolean {
    if (this.#items.has(key(op.id))) return true; // duplicate
    if (op.parent !== null && !this.#items.has(key(op.parent))) return false;
    this.#integrateLocal(op);
    return true;
  }

  #integrateLocal(op: FInsertOp): void {
    const item: FItem = {
      id: op.id,
      lamport: op.lamport,
      parent: op.parent,
      side: op.side,
      value: op.value,
      deleted: this.#deleted.has(key(op.id)),
    };
    this.#items.set(key(op.id), item);
    const list = this.#children.get(key(op.parent)) ?? [];
    list.push(item);
    this.#children.set(key(op.parent), list);
    if (op.lamport > this.#clock) this.#clock = op.lamport;
    const nextExpected = this.#version.get(op.id.client) ?? 0;
    if (op.id.seq + 1 > nextExpected) this.#version.set(op.id.client, op.id.seq + 1);
  }
}

/** Coalesces the ids of contiguous same-client deletes into ranges. */
function toRanges(ids: readonly OpId[]): FDeleteRange[] {
  if (ids.length === 0) return [];
  const sorted = [...ids].sort((a, b) => {
    if (a.client !== b.client) return a.client < b.client ? -1 : 1;
    return a.seq - b.seq;
  });
  const ranges: FDeleteRange[] = [];
  for (const id of sorted) {
    const last = ranges[ranges.length - 1];
    if (last?.client === id.client && last.seq + last.len === id.seq) {
      ranges[ranges.length - 1] = { ...last, len: last.len + 1 };
    } else {
      ranges.push({ client: id.client, seq: id.seq, len: 1 });
    }
  }
  return ranges;
}
