import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { fuzzRuns } from '../reference/doc.testkit.js';
import { OrderStatisticTree, type TreeNode, type Weighted } from './order-statistic-tree.js';

/**
 * The tree on its own, against a plain array.
 *
 * Tested separately from the CRDT on purpose. A rebalancing bug that only shows up as a
 * document in the wrong order is expensive to find; the same bug caught here is a line
 * number. Every case checks the structural invariants as well as the answer, because a
 * stale cached aggregate does not change the tree's shape and would otherwise stay
 * invisible until it produced a wrong index.
 */

interface Entry extends Weighted {
  readonly name: string;
  readonly length: number;
  deleted: boolean;
}

function entry(name: string, length: number, deleted = false): Entry {
  return { name, length, deleted };
}

/** The same content as a flat array, for comparison. */
function visibleBeforeInArray(entries: readonly Entry[], index: number): number {
  let count = 0;
  for (let i = 0; i < index; i += 1) {
    const current = entries[i]!;
    if (!current.deleted) count += current.length;
  }
  return count;
}

describe('OrderStatisticTree', () => {
  it('keeps insertion order', () => {
    const tree = new OrderStatisticTree<Entry>();
    const first = tree.insertFirst(entry('a', 1));
    const second = tree.insertAfter(first, entry('b', 1));
    tree.insertAfter(second, entry('c', 1));

    expect([...tree.values()].map((value) => value.name)).toEqual(['a', 'b', 'c']);
    tree.checkInvariants();
  });

  it('inserts before everything with insertFirst', () => {
    const tree = new OrderStatisticTree<Entry>();
    const a = tree.insertFirst(entry('a', 1));
    tree.insertAfter(a, entry('b', 1));
    tree.insertFirst(entry('z', 1));

    expect([...tree.values()].map((value) => value.name)).toEqual(['z', 'a', 'b']);
    tree.checkInvariants();
  });

  it('stays balanced under a long ascending run', () => {
    // The shape that turns an unbalanced tree into a linked list, which is exactly the
    // access pattern a person typing produces.
    const tree = new OrderStatisticTree<Entry>();
    let node = tree.insertFirst(entry('0', 1));
    for (let i = 1; i < 2000; i += 1) node = tree.insertAfter(node, entry(String(i), 1));

    tree.checkInvariants();
    expect(tree.size).toBe(2000);
    expect(tree.visible).toBe(2000);
    // log2(2000) is about 11; AVL allows roughly 1.44 times that.
    expect(tree.root!.height).toBeLessThan(20);
  });

  it('finds a node by visible index', () => {
    const tree = new OrderStatisticTree<Entry>();
    let node = tree.insertFirst(entry('a', 3));
    node = tree.insertAfter(node, entry('b', 2, true));
    tree.insertAfter(node, entry('c', 4));

    // "aaa" + hidden "bb" + "cccc"
    expect(tree.findByVisible(0)?.node.value.name).toBe('a');
    expect(tree.findByVisible(2)?.node.value.name).toBe('a');
    expect(tree.findByVisible(2)?.offset).toBe(2);
    expect(tree.findByVisible(3)?.node.value.name).toBe('c');
    expect(tree.findByVisible(6)?.node.value.name).toBe('c');
    expect(tree.findByVisible(99)).toBeNull();
  });

  it('walks forwards and backwards', () => {
    const tree = new OrderStatisticTree<Entry>();
    let node = tree.insertFirst(entry('a', 1));
    for (const name of ['b', 'c', 'd']) node = tree.insertAfter(node, entry(name, 1));

    const forwards = [...tree.nodes()].map((current) => current.value.name);
    expect(forwards).toEqual(['a', 'b', 'c', 'd']);

    let last = tree.first()!;
    let next = OrderStatisticTree.next(last);
    while (next !== null) {
      last = next;
      next = OrderStatisticTree.next(next);
    }

    const backwards: string[] = [];
    let current: TreeNode<Entry> | null = last;
    while (current !== null) {
      backwards.push(current.value.name);
      current = OrderStatisticTree.previous(current);
    }
    expect(backwards).toEqual(['d', 'c', 'b', 'a']);
  });

  it('reports visible characters before a node', () => {
    const tree = new OrderStatisticTree<Entry>();
    let node = tree.insertFirst(entry('a', 3));
    const hidden = tree.insertAfter(node, entry('b', 2, true));
    node = tree.insertAfter(hidden, entry('c', 4));

    expect(OrderStatisticTree.visibleBefore(tree.first()!)).toBe(0);
    expect(OrderStatisticTree.visibleBefore(hidden)).toBe(3);
    expect(OrderStatisticTree.visibleBefore(node)).toBe(3);
  });

  it('follows a value that changes in place', () => {
    const tree = new OrderStatisticTree<Entry>();
    const a = tree.insertFirst(entry('a', 5));
    const b = tree.insertAfter(a, entry('b', 5));

    a.value.deleted = true;
    OrderStatisticTree.refreshFrom(a);

    expect(tree.visible).toBe(5);
    expect(OrderStatisticTree.visibleBefore(b)).toBe(0);
    tree.checkInvariants();
  });

  it('removes nodes with zero, one and two children', () => {
    const tree = new OrderStatisticTree<Entry>();
    const nodes: TreeNode<Entry>[] = [tree.insertFirst(entry('0', 1))];
    for (let i = 1; i < 32; i += 1) {
      nodes.push(tree.insertAfter(nodes[i - 1]!, entry(String(i), 1)));
    }

    // Removing from the middle exercises the two-child path, which transplants the
    // successor rather than copying its value — the distinction the CRDT depends on.
    for (const index of [16, 0, 30, 5]) {
      const target = [...tree.nodes()].find((node) => node.value.name === String(index))!;
      tree.remove(target);
      tree.checkInvariants();
    }

    const names = [...tree.values()].map((value) => value.name);
    expect(names).not.toContain('16');
    expect(names).not.toContain('0');
    expect(names).not.toContain('30');
    expect(names).not.toContain('5');
    expect(names).toHaveLength(28);
  });

  it('empties completely', () => {
    const tree = new OrderStatisticTree<Entry>();
    const a = tree.insertFirst(entry('a', 1));
    const b = tree.insertAfter(a, entry('b', 1));
    tree.remove(a);
    tree.checkInvariants();
    tree.remove(b);
    tree.checkInvariants();

    expect(tree.size).toBe(0);
    expect(tree.visible).toBe(0);
    expect(tree.first()).toBeNull();
    expect(tree.findByVisible(0)).toBeNull();
  });

  it('matches a plain array over random operations', () => {
    const operation = fc.oneof(
      fc.record({
        kind: fc.constant('insert' as const),
        at: fc.nat({ max: 50 }),
        length: fc.integer({ min: 1, max: 4 }),
        deleted: fc.boolean(),
      }),
      fc.record({ kind: fc.constant('remove' as const), at: fc.nat({ max: 50 }) }),
      fc.record({ kind: fc.constant('tombstone' as const), at: fc.nat({ max: 50 }) }),
    );

    fc.assert(
      fc.property(fc.array(operation, { maxLength: 60 }), (operations) => {
        const tree = new OrderStatisticTree<Entry>();
        const nodes: TreeNode<Entry>[] = [];
        const shadow: Entry[] = [];
        let counter = 0;

        for (const current of operations) {
          if (current.kind === 'insert') {
            const at = shadow.length === 0 ? 0 : current.at % (shadow.length + 1);
            const value = entry(String(counter), current.length, current.deleted);
            counter += 1;
            const node =
              at === 0 ? tree.insertFirst(value) : tree.insertAfter(nodes[at - 1]!, value);
            nodes.splice(at, 0, node);
            shadow.splice(at, 0, value);
          } else if (shadow.length > 0) {
            const at = current.at % shadow.length;
            if (current.kind === 'remove') {
              // Nothing is re-read from the tree afterwards: removal must leave every
              // surviving node's identity intact, and this is what checks that it does.
              tree.remove(nodes[at]!);
              nodes.splice(at, 1);
              shadow.splice(at, 1);
              expect([...tree.nodes()]).toEqual(nodes);
            } else {
              shadow[at]!.deleted = true;
              OrderStatisticTree.refreshFrom(nodes[at]!);
            }
          }

          tree.checkInvariants();
          expect([...tree.values()].map((value) => value.name)).toEqual(
            shadow.map((value) => value.name),
          );
          expect(tree.size).toBe(shadow.length);

          for (let i = 0; i < nodes.length; i += 1) {
            expect(OrderStatisticTree.visibleBefore(nodes[i]!)).toBe(
              visibleBeforeInArray(shadow, i),
            );
          }
        }
      }),
      { numRuns: fuzzRuns(200) },
    );
  });
});
