/**
 * An order-statistic AVL tree over the document's blocks.
 *
 * v1 keeps blocks in a plain array, which makes three things linear in the number of
 * blocks: finding a block's position, counting the visible characters before it, and
 * splicing a new one in. On short traces that is invisible. On the full automerge-paper
 * trace it is the whole cost — v1 needs 25.6 s where Yjs needs 1.3 s, and the curve is
 * plainly quadratic.
 *
 * This replaces the array. Every node carries the size of its subtree and the number of
 * visible characters in it, so a position can be found from an index, and an index from
 * a node, in O(log n). Parent pointers are what make the second direction possible:
 * `visibleBefore` walks up from a node rather than down from the root.
 *
 * The tree is deliberately a separate module with its own tests. A rebalancing bug found
 * through a diverging CRDT document is a bad afternoon; found through
 * `order-statistic-tree.test.ts`, it is a small one.
 */

export interface Weighted {
  /** Characters this entry contributes to the document, visible or not. */
  readonly length: number;
  /** Whether those characters are visible. */
  readonly deleted: boolean;
}

export class TreeNode<T extends Weighted> {
  value: T;
  left: TreeNode<T> | null = null;
  right: TreeNode<T> | null = null;
  parent: TreeNode<T> | null = null;
  height = 1;
  /** Nodes in this subtree, including this one. */
  size = 1;
  /** Visible characters in this subtree. */
  visible = 0;

  constructor(value: T) {
    this.value = value;
    this.visible = value.deleted ? 0 : value.length;
  }
}

function heightOf<T extends Weighted>(node: TreeNode<T> | null): number {
  return node === null ? 0 : node.height;
}

function sizeOf<T extends Weighted>(node: TreeNode<T> | null): number {
  return node === null ? 0 : node.size;
}

function visibleOf<T extends Weighted>(node: TreeNode<T> | null): number {
  return node === null ? 0 : node.visible;
}

function refresh<T extends Weighted>(node: TreeNode<T>): void {
  node.height = 1 + Math.max(heightOf(node.left), heightOf(node.right));
  node.size = 1 + sizeOf(node.left) + sizeOf(node.right);
  node.visible =
    (node.value.deleted ? 0 : node.value.length) + visibleOf(node.left) + visibleOf(node.right);
}

export class OrderStatisticTree<T extends Weighted> {
  #root: TreeNode<T> | null = null;

  get size(): number {
    return sizeOf(this.#root);
  }

  get visible(): number {
    return visibleOf(this.#root);
  }

  get root(): TreeNode<T> | null {
    return this.#root;
  }

  /** The leftmost node, or null when the tree is empty. */
  first(): TreeNode<T> | null {
    let node = this.#root;
    while (node?.left != null) node = node.left;
    return node;
  }

  /** The node after `node` in document order. */
  static next<T extends Weighted>(node: TreeNode<T>): TreeNode<T> | null {
    if (node.right !== null) {
      let current = node.right;
      while (current.left !== null) current = current.left;
      return current;
    }
    let current: TreeNode<T> = node;
    let parent = node.parent;
    while (parent !== null && parent.right === current) {
      current = parent;
      parent = parent.parent;
    }
    return parent;
  }

  /** The node before `node` in document order. */
  static previous<T extends Weighted>(node: TreeNode<T>): TreeNode<T> | null {
    if (node.left !== null) {
      let current = node.left;
      while (current.right !== null) current = current.right;
      return current;
    }
    let current: TreeNode<T> = node;
    let parent = node.parent;
    while (parent !== null && parent.left === current) {
      current = parent;
      parent = parent.parent;
    }
    return parent;
  }

  /**
   * Visible characters strictly before `node`.
   *
   * Walks to the root rather than from it, adding each left subtree that lies before the
   * path. This is the operation the array representation could not do in less than O(n),
   * and it is needed on every patch emitted to the editor.
   */
  static visibleBefore<T extends Weighted>(node: TreeNode<T>): number {
    let count = visibleOf(node.left);
    let current: TreeNode<T> = node;
    let parent = node.parent;
    while (parent !== null) {
      if (parent.right === current) {
        count += visibleOf(parent.left) + (parent.value.deleted ? 0 : parent.value.length);
      }
      current = parent;
      parent = parent.parent;
    }
    return count;
  }

  /**
   * The node containing visible position `index`, and the offset within it.
   *
   * `index` is a cursor position, so an index that lands exactly on a boundary belongs
   * to the node that starts there. Returns null past the end.
   */
  findByVisible(index: number): { node: TreeNode<T>; offset: number } | null {
    let node = this.#root;
    let remaining = index;

    while (node !== null) {
      const leftVisible = visibleOf(node.left);
      if (remaining < leftVisible) {
        node = node.left;
        continue;
      }
      remaining -= leftVisible;

      const own = node.value.deleted ? 0 : node.value.length;
      if (remaining < own || (own > 0 && remaining === 0)) {
        return { node, offset: remaining };
      }
      // Deleted nodes hold no visible characters, so the search passes straight over
      // them; a cursor index can never resolve to one.
      remaining -= own;
      node = node.right;
    }
    return null;
  }

  /** Inserts `value` as the first node. */
  insertFirst(value: T): TreeNode<T> {
    const node = new TreeNode(value);
    if (this.#root === null) {
      this.#root = node;
      return node;
    }
    let current = this.#root;
    while (current.left !== null) current = current.left;
    current.left = node;
    node.parent = current;
    this.#rebalanceFrom(current);
    return node;
  }

  /** Inserts `value` immediately after `after` in document order. */
  insertAfter(after: TreeNode<T>, value: T): TreeNode<T> {
    const node = new TreeNode(value);
    if (after.right === null) {
      after.right = node;
      node.parent = after;
    } else {
      let current = after.right;
      while (current.left !== null) current = current.left;
      current.left = node;
      node.parent = current;
    }
    this.#rebalanceFrom(node.parent);
    return node;
  }

  /**
   * Removes `node` from the tree.
   *
   * **Node identity is preserved for every node that stays.** The textbook two-child
   * deletion copies the successor's value into the removed node and deletes the
   * successor instead, which is simpler and would be wrong here: callers hold references
   * from a block to its node, and a value that moved to a different node would leave
   * every one of those references pointing at the wrong block. The successor is
   * therefore transplanted into place, links and all.
   */
  remove(node: TreeNode<T>): void {
    if (node.left === null || node.right === null) {
      this.#spliceOut(node);
      return;
    }

    let successor = node.right;
    while (successor.left !== null) successor = successor.left;

    // Where rebalancing has to start: the successor's old parent, unless the successor
    // was the removed node's own right child, in which case it is the successor itself.
    const rebalanceFrom = successor.parent === node ? successor : successor.parent;

    // Detach the successor. It has no left child, so its right child takes its place.
    if (successor.parent !== node) {
      const successorParent = successor.parent!;
      successorParent.left = successor.right;
      if (successor.right !== null) successor.right.parent = successorParent;
      successor.right = node.right;
      if (successor.right !== null) successor.right.parent = successor;
    }

    successor.left = node.left;
    if (successor.left !== null) successor.left.parent = successor;

    this.#replaceChild(node.parent, node, successor);

    node.parent = null;
    node.left = null;
    node.right = null;

    this.#rebalanceFrom(rebalanceFrom);
  }

  /** Removes a node with at most one child, and rebalances from its parent. */
  #spliceOut(node: TreeNode<T>): void {
    const child = node.left ?? node.right;
    const parent = node.parent;

    if (child !== null) child.parent = parent;
    if (parent === null) this.#root = child;
    else if (parent.left === node) parent.left = child;
    else parent.right = child;

    node.parent = null;
    node.left = null;
    node.right = null;
    this.#rebalanceFrom(parent);
  }

  /**
   * Recomputes aggregates for `node` and every ancestor.
   *
   * Called when a value changes in place — a block that is split keeps its node but gets
   * shorter, and a block that is tombstoned keeps its length but stops being visible.
   */
  static refreshFrom<T extends Weighted>(node: TreeNode<T> | null): void {
    let current = node;
    while (current !== null) {
      refresh(current);
      current = current.parent;
    }
  }

  /** In-order values. For tests and for `toString`. */
  *values(): Generator<T> {
    let node = this.first();
    while (node !== null) {
      yield node.value;
      node = OrderStatisticTree.next(node);
    }
  }

  /** In-order nodes. */
  *nodes(): Generator<TreeNode<T>> {
    let node = this.first();
    while (node !== null) {
      yield node;
      node = OrderStatisticTree.next(node);
    }
  }

  #rebalanceFrom(start: TreeNode<T> | null): void {
    let node = start;
    while (node !== null) {
      refresh(node);
      const balance = heightOf(node.left) - heightOf(node.right);

      if (balance > 1) {
        const left = node.left!;
        if (heightOf(left.left) < heightOf(left.right)) this.#rotateLeft(left);
        node = this.#rotateRight(node);
      } else if (balance < -1) {
        const right = node.right!;
        if (heightOf(right.right) < heightOf(right.left)) this.#rotateRight(right);
        node = this.#rotateLeft(node);
      }

      node = node.parent;
    }
  }

  #replaceChild(parent: TreeNode<T> | null, was: TreeNode<T>, now: TreeNode<T>): void {
    if (parent === null) this.#root = now;
    else if (parent.left === was) parent.left = now;
    else parent.right = now;
    now.parent = parent;
  }

  /** Returns the node that took the rotated node's place. */
  #rotateLeft(node: TreeNode<T>): TreeNode<T> {
    const pivot = node.right!;
    const parent = node.parent;

    node.right = pivot.left;
    if (pivot.left !== null) pivot.left.parent = node;

    pivot.left = node;
    node.parent = pivot;
    this.#replaceChild(parent, node, pivot);

    refresh(node);
    refresh(pivot);
    return pivot;
  }

  #rotateRight(node: TreeNode<T>): TreeNode<T> {
    const pivot = node.left!;
    const parent = node.parent;

    node.left = pivot.right;
    if (pivot.right !== null) pivot.right.parent = node;

    pivot.right = node;
    node.parent = pivot;
    this.#replaceChild(parent, node, pivot);

    refresh(node);
    refresh(pivot);
    return pivot;
  }

  /**
   * Throws unless every invariant holds. Tests only — never called in production code.
   *
   * Checks the three things that can silently rot: the AVL height bound, the cached
   * aggregates, and the parent pointers. A wrong aggregate does not corrupt the tree's
   * shape, so nothing else would notice until a document came out in the wrong order.
   */
  checkInvariants(): void {
    const visit = (node: TreeNode<T> | null, parent: TreeNode<T> | null): void => {
      if (node === null) return;
      if (node.parent !== parent) throw new Error('parent pointer is wrong');

      visit(node.left, node);
      visit(node.right, node);

      const balance = heightOf(node.left) - heightOf(node.right);
      if (Math.abs(balance) > 1) throw new Error(`unbalanced node, balance ${String(balance)}`);

      const expectedHeight = 1 + Math.max(heightOf(node.left), heightOf(node.right));
      if (node.height !== expectedHeight) throw new Error('cached height is wrong');

      const expectedSize = 1 + sizeOf(node.left) + sizeOf(node.right);
      if (node.size !== expectedSize) throw new Error('cached size is wrong');

      const expectedVisible =
        (node.value.deleted ? 0 : node.value.length) + visibleOf(node.left) + visibleOf(node.right);
      if (node.visible !== expectedVisible) throw new Error('cached visible count is wrong');
    };

    visit(this.#root, null);
  }
}
