import type {
  ClientId,
  DeleteRange,
  InsertOp,
  OpId,
  Patch,
  Update,
  VersionVector,
} from '../types.js';
import { decodeAnyState, encodeBinaryState } from '../binary/state.js';
import { OrderStatisticTree, type TreeNode, type Weighted } from './order-statistic-tree.js';

/**
 * v2: v1's run-length blocks, held in an order-statistic tree instead of an array.
 *
 * v1 made each block cheap but left three operations linear in the number of blocks —
 * finding a block's position, counting the visible characters before it, and splicing a
 * new one into the middle. On short traces that never showed. Measured across the full
 * automerge-paper trace it was the entire cost:
 *
 *     patches     v1        Yjs
 *      20,000     98 ms      93 ms
 *      50,000    355 ms     168 ms
 *     100,000  2,277 ms     384 ms
 *     260,000 25,641 ms   1,317 ms
 *
 * Thirteen times the work costs Yjs fourteen times as long and cost v1 two hundred and
 * sixty times as long. That is a complexity problem, not a constant, and no amount of
 * tuning the block representation would have fixed it.
 *
 * The tree carries a subtree size and a visible-character count on every node, so index
 * to node and node to index are both O(log n). Nothing about the algorithm changes: the
 * integration rules, the tombstone handling and the run coalescing are v1's, and the
 * differential tests hold v2 to v0's output exactly as they hold v1.
 */

/**
 * Thrown when an operation depends on a character that has been collected.
 *
 * It is a distinct error rather than a returned null because there is nothing sensible
 * to do with it locally. The operation was created by a replica whose knowledge of the
 * document predates a collection, so its position cannot be recovered — the ordering
 * information it needs is exactly what collection threw away. The replica that sent it
 * has to reconcile at the level of text instead, which is what `CollectedOriginError`
 * tells the server to ask for.
 */
export class CollectedOriginError extends Error {
  readonly origin: OpId;

  constructor(origin: OpId) {
    super(`origin ${origin.client}:${String(origin.seq)} has been collected`);
    this.name = 'CollectedOriginError';
    this.origin = origin;
  }
}

interface Block extends Weighted {
  readonly client: ClientId;
  startSeq: number;
  startLamport: number;
  origin: OpId | null;
  value: string;
  deleted: boolean;
  /** Characters in this block. `Weighted` is what the tree aggregates over. */
  length: number;
  /**
   * Back-reference to the tree node holding this block.
   *
   * This is why removal must preserve node identity: an id is resolved to a block by
   * binary search, and the block then has to say where in the document it sits without
   * a scan.
   */
  node: TreeNode<Block> | null;
}

function key(id: OpId): string {
  return `${String(id.seq)}:${id.client}`;
}

function compareKeys(
  aLamport: number,
  aClient: ClientId,
  bLamport: number,
  bClient: ClientId,
): number {
  if (aLamport !== bLamport) return aLamport - bLamport;
  if (aClient === bClient) return 0;
  return aClient < bClient ? -1 : 1;
}

function lastId(block: Block): OpId {
  return { client: block.client, seq: block.startSeq + block.value.length - 1 };
}

function makeBlock(
  client: ClientId,
  startSeq: number,
  startLamport: number,
  origin: OpId | null,
  value: string,
  deleted: boolean,
): Block {
  return {
    client,
    startSeq,
    startLamport,
    origin,
    value,
    deleted,
    length: value.length,
    node: null,
  };
}

export class DocV2 {
  readonly clientId: ClientId;

  #tree = new OrderStatisticTree<Block>();
  #byClient = new Map<ClientId, Block[]>();
  #deleted = new Set<string>();
  #version = new Map<ClientId, number>();
  #clock = 0;
  #nextSeq = 0;
  #pending: InsertOp[] = [];
  #tombstones = 0;

  /**
   * The frontier collection has run up to, per replica.
   *
   * Enough to tell the two reasons an origin can be missing apart, which matters
   * because they call for opposite responses: below this line a missing character was
   * collected and never coming back, above it the character has simply not arrived yet
   * and the operation should wait. Everything still alive below the line is present, so
   * the test is exact rather than a heuristic.
   */
  #collectedBelow: VersionVector = {};

  /**
   * Records the frontier without collecting anything.
   *
   * Needed because the *refusal* rule has to be identical on every replica while
   * collection itself happens whenever each one gets round to it. An instance that has
   * learned the frontier refuses what it must, whether or not it has swept yet.
   */
  noteFrontier(stable: VersionVector): void {
    for (const [client, seq] of Object.entries(stable)) {
      this.#collectedBelow[client] = Math.max(this.#collectedBelow[client] ?? 0, seq);
    }
  }
  /** Elements collected so far. Reported, because the point of collecting is a number. */
  #collected = 0;
  /**
   * The id ranges collection has removed, per replica, ordered and coalesced.
   *
   * Carried in the snapshot. Without it a collected document cannot be reloaded: causal
   * delivery requires a replica's sequence numbers to arrive contiguously, and
   * collection leaves a hole where the removed characters were. A fresh replica reading
   * the snapshot would wait for characters that are never coming, for ever.
   */
  #collectedRanges = new Map<ClientId, { from: number; to: number }[]>();

  constructor(clientId: ClientId) {
    this.clientId = clientId;
  }

  get length(): number {
    return this.#tree.visible;
  }

  get pendingCount(): number {
    let count = 0;
    for (const op of this.#pending) count += op.value.length;
    return count;
  }

  get deletedCount(): number {
    return this.#tombstones;
  }

  /**
   * Blocks currently held, live and tombstoned together.
   *
   * The number that actually describes this implementation's cost: a run of a thousand
   * consecutive characters is one block, so memory tracks blocks rather than elements.
   * Exposed because the server publishes it and because tombstone collection has to be
   * measured against it rather than against the element count.
   */
  get blockCount(): number {
    return this.#tree.size;
  }

  /** Of those, how many hold nothing visible. */
  get tombstoneBlockCount(): number {
    let count = 0;
    for (const block of this.#tree.values()) {
      if (block.deleted) count += 1;
    }
    return count;
  }

  toString(): string {
    let text = '';
    for (const block of this.#tree.values()) {
      if (!block.deleted) text += block.value;
    }
    return text;
  }

  // ------------------------------------------------------------------ local edits

  insert(index: number, text: string): Update {
    if (!Number.isInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(
        `insert index ${String(index)} out of range (length ${String(this.length)})`,
      );
    }
    if (text.length === 0) return { inserts: [], deletes: [] };

    const origin = this.idAt(index);
    const startSeq = this.#nextSeq;
    const startLamport = this.#clock + 1;

    this.#integrateRun(this.clientId, startSeq, startLamport, origin, text, null);
    this.#nextSeq = startSeq + text.length;

    return {
      inserts: [
        {
          id: { client: this.clientId, seq: startSeq },
          lamport: startLamport,
          origin,
          value: text,
        },
      ],
      deletes: [],
    };
  }

  delete(index: number, length: number): Update {
    const visible = this.length;
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(length) ||
      index < 0 ||
      length < 0 ||
      index + length > visible
    ) {
      throw new RangeError(
        `delete(${String(index)}, ${String(length)}) out of range (length ${String(visible)})`,
      );
    }
    if (length === 0) return { inserts: [], deletes: [] };

    this.#splitAtVisible(index);
    this.#splitAtVisible(index + length);

    const targets: OpId[] = [];
    const found = this.#tree.findByVisible(index);
    let node = found?.node ?? null;
    let taken = 0;

    while (node !== null && taken < length) {
      const block = node.value;
      if (!block.deleted) {
        for (let k = 0; k < block.value.length; k += 1) {
          const id: OpId = { client: block.client, seq: block.startSeq + k };
          targets.push(id);
          this.#deleted.add(key(id));
        }
        taken += block.value.length;
        this.#markDeleted(node);
      }
      node = OrderStatisticTree.next(node);
    }

    return { inserts: [], deletes: toRanges(targets) };
  }

  // ----------------------------------------------------------------- remote edits

  applyUpdate(update: Update): Patch[] {
    const patches: Patch[] = [];

    const newlyDeleted = new Set<string>();
    for (const range of update.deletes) {
      for (let k = 0; k < range.len; k += 1) {
        const id = key({ client: range.client, seq: range.seq + k });
        if (!this.#deleted.has(id)) {
          this.#deleted.add(id);
          newlyDeleted.add(id);
        }
      }
    }

    const queue = [...this.#pending, ...update.inserts];
    this.#pending = [];
    let progress = true;
    while (progress) {
      progress = false;
      const blocked: InsertOp[] = [];
      for (const op of queue.splice(0, queue.length)) {
        if (this.#tryIntegrate(op, patches)) progress = true;
        else blocked.push(op);
      }
      queue.push(...blocked);
    }
    this.#pending = queue;

    if (newlyDeleted.size > 0) this.#applyPendingTombstones(newlyDeleted, patches);

    return patches;
  }

  #applyPendingTombstones(newlyDeleted: ReadonlySet<string>, patches: Patch[]): void {
    let node = this.#tree.first();
    while (node !== null) {
      const block = node.value;
      if (block.deleted) {
        node = OrderStatisticTree.next(node);
        continue;
      }

      let from = -1;
      for (let k = 0; k < block.value.length; k += 1) {
        if (newlyDeleted.has(key({ client: block.client, seq: block.startSeq + k }))) {
          from = k;
          break;
        }
      }
      if (from === -1) {
        node = OrderStatisticTree.next(node);
        continue;
      }

      let to = from;
      while (
        to < block.value.length &&
        newlyDeleted.has(key({ client: block.client, seq: block.startSeq + to }))
      ) {
        to += 1;
      }

      if (to < block.value.length) this.#split(node, to);

      const target = from > 0 ? this.#split(node, from) : node;
      pushPatch(patches, {
        type: 'delete',
        index: OrderStatisticTree.visibleBefore(target),
        length: target.value.value.length,
      });
      this.#markDeleted(target);

      node = OrderStatisticTree.next(target);
    }
  }

  #tryIntegrate(op: InsertOp, patches: Patch[]): boolean {
    let expected = this.#version.get(op.id.client) ?? 0;
    if (expected >= op.id.seq + op.value.length) return true;
    if (expected < op.id.seq) {
      // A hole left by collection is not a missing dependency: those characters are gone
      // for good, and waiting for them would stall every operation after them for ever.
      if (!this.#gapIsCollected(op.id.client, expected, op.id.seq)) return false;
      this.#version.set(op.id.client, op.id.seq);
      expected = op.id.seq;
    }

    const skip = expected - op.id.seq;
    const origin: OpId | null =
      skip === 0 ? op.origin : { client: op.id.client, seq: op.id.seq + skip - 1 };

    if (origin !== null && this.#locate(origin) === null) {
      // Waiting is the right answer for a dependency that has not arrived. It is the
      // wrong answer for one that never will: the operation would sit in the pending
      // buffer for ever, counted by a metric nobody would connect to the cause.
      if (this.#isStaleOrigin(origin)) throw new CollectedOriginError(origin);
      return false;
    }

    this.#integrateRun(
      op.id.client,
      op.id.seq + skip,
      op.lamport + skip,
      origin,
      op.value.slice(skip),
      patches,
    );
    return true;
  }

  /**
   * Places a whole run. See `v1/doc.ts` for why a run never has to be broken up on
   * arrival, and why one comparison per block gives the same answer as one per character.
   */
  #integrateRun(
    client: ClientId,
    startSeq: number,
    startLamport: number,
    origin: OpId | null,
    text: string,
    patches: Patch[] | null,
  ): void {
    /** The node the run goes after, or null when it goes at the very front. */
    let after: TreeNode<Block> | null = null;
    /** The first node not yet skipped, i.e. where the run would land right now. */
    let scan: TreeNode<Block> | null;

    if (origin === null) {
      scan = this.#tree.first();
    } else {
      const located = this.#locate(origin);
      if (located === null) {
        if (this.#isStaleOrigin(origin)) throw new CollectedOriginError(origin);
        throw new Error(
          `origin ${key(origin)} is missing: #integrateRun ran before its dependency`,
        );
      }
      const { block, offset } = located;
      const node = block.node!;

      if (offset + 1 < block.value.length) {
        const rightLamport = block.startLamport + offset + 1;
        if (compareKeys(rightLamport, block.client, startLamport, client) < 0) {
          // The run belongs inside this block: cut it, and land on the right half.
          const right = this.#split(node, offset + 1);
          after = node;
          scan = right;
        } else {
          after = node;
          scan = OrderStatisticTree.next(node);
        }
      } else {
        after = node;
        scan = OrderStatisticTree.next(node);
      }
    }

    while (scan !== null) {
      const other = scan.value;
      if (compareKeys(other.startLamport, other.client, startLamport, client) < 0) break;
      after = scan;
      scan = OrderStatisticTree.next(scan);
    }

    // Laid down in stretches of equal tombstone status: a delete can arrive before the
    // characters it refers to, and can cover only part of an arriving run.
    let firstNode: TreeNode<Block> | null = null;
    let offset = 0;
    while (offset < text.length) {
      const deleted = this.#deleted.has(key({ client, seq: startSeq + offset }));
      let end = offset + 1;
      while (
        end < text.length &&
        this.#deleted.has(key({ client, seq: startSeq + end })) === deleted
      ) {
        end += 1;
      }

      const value = text.slice(offset, end);
      const block = makeBlock(
        client,
        startSeq + offset,
        startLamport + offset,
        offset === 0 ? origin : { client, seq: startSeq + offset - 1 },
        value,
        deleted,
      );

      const node =
        after === null ? this.#tree.insertFirst(block) : this.#tree.insertAfter(after, block);
      block.node = node;
      this.#register(block);
      if (deleted) this.#tombstones += value.length;

      if (patches !== null && !deleted) {
        pushPatch(patches, {
          type: 'insert',
          index: OrderStatisticTree.visibleBefore(node),
          text: value,
        });
      }

      firstNode ??= node;
      after = node;
      offset = end;
    }

    this.#clock = Math.max(this.#clock, startLamport + text.length - 1);
    this.#version.set(client, Math.max(this.#version.get(client) ?? 0, startSeq + text.length));
    if (client === this.clientId) {
      this.#nextSeq = Math.max(this.#nextSeq, startSeq + text.length);
    }

    if (firstNode !== null) this.#coalesce(firstNode);
  }

  /** Joins a node with the one before it when they are two halves of the same run. */
  #coalesce(node: TreeNode<Block>): void {
    const before = OrderStatisticTree.previous(node);
    if (before === null) return;

    const block = node.value;
    const previous = before.value;
    if (previous.client !== block.client || previous.deleted !== block.deleted) return;
    if (previous.startSeq + previous.value.length !== block.startSeq) return;
    if (previous.startLamport + previous.value.length !== block.startLamport) return;

    const boundary = lastId(previous);
    if (block.origin?.client !== boundary.client || block.origin.seq !== boundary.seq) return;

    previous.value += block.value;
    previous.length = previous.value.length;
    this.#unregister(block);
    this.#tree.remove(node);
    OrderStatisticTree.refreshFrom(before);
  }

  // ------------------------------------------------------------- collecting

  /**
   * Discards tombstoned blocks that every replica is known to have deleted.
   *
   * `stable` is a version vector describing what *every* replica has. A block is
   * collectable when it is entirely tombstoned and every id in it is strictly below
   * that frontier — at which point no replica can ever produce a new operation with one
   * of those ids as an origin, because the characters are invisible everywhere and an
   * origin is always a visible character.
   *
   * "Ever produce a *new* operation" is the careful part. An operation created *before*
   * a replica learned of the deletion can still arrive afterwards, from a replica that
   * was offline while the delete happened. That is what the redirect index is for, and
   * it is the reason this is safe to run at all rather than only safe in theory.
   *
   * Returns what it freed, because a collector that cannot report its effect is
   * indistinguishable from one that does nothing.
   */
  collect(stable: VersionVector): { blocks: number; elements: number } {
    const doomed: TreeNode<Block>[] = [];

    for (const node of this.#tree.nodes()) {
      const block = node.value;
      if (!block.deleted) continue;
      const last = block.startSeq + block.value.length - 1;
      if ((stable[block.client] ?? 0) <= last) continue;
      doomed.push(node);
    }

    let elements = 0;
    for (const node of doomed) {
      const block = node.value;
      this.#unregister(block);
      this.#tree.remove(node);

      // The delete record goes with the character. Nothing can ask whether a collected
      // element is deleted, because the element is gone and no operation may reference
      // it; and the delete does not need re-sending, because the frontier says every
      // replica already has it. Left behind, this set is the larger half of what a
      // tombstone actually costs — one string key per deleted character, which on the
      // rustcode trace is 457,313 of them.
      for (let k = 0; k < block.value.length; k += 1) {
        this.#deleted.delete(key({ client: block.client, seq: block.startSeq + k }));
      }

      this.#recordCollected(block);
      elements += block.value.length;
      this.#tombstones -= block.value.length;
      this.#collected += block.value.length;
    }

    if (doomed.length > 0) this.#repointOrigins();

    for (const [client, seq] of Object.entries(stable)) {
      this.#collectedBelow[client] = Math.max(this.#collectedBelow[client] ?? 0, seq);
    }

    return { blocks: doomed.length, elements };
  }

  /**
   * Re-points surviving blocks whose origin was collected.
   *
   * Without this a collected document cannot be reloaded at all. A block keeps the
   * origin it was created with, and once that character is collected the snapshot
   * describes operations that refer to something no longer in it — replaying one into a
   * fresh replica leaves it in the pending buffer for ever, and `decodeState` rejects
   * the whole snapshot as corrupt. It was found in a running cluster rather than here,
   * because there was no test that reloaded a collected document.
   *
   * This is **not** the redirect that ADR-0011 rejects, though it looks like it. That one
   * tried to decide where a *future* operation belongs, which needs ordering information
   * collection has thrown away. This one only relabels a block that is already in its
   * final place: everything between it and its new origin has been collected, so on
   * replay there is nothing that could come between them, and the order is reproduced
   * exactly.
   */
  /** Whether every id in `[from, to)` for this replica has been collected. */
  #gapIsCollected(client: ClientId, from: number, to: number): boolean {
    const ranges = this.#collectedRanges.get(client);
    if (ranges === undefined) return false;

    let covered = from;
    for (const range of ranges) {
      if (range.to < covered) continue;
      if (range.from > covered) return false;
      covered = range.to + 1;
      if (covered >= to) return true;
    }
    return covered >= to;
  }

  /** Remembers a removed range, merging it with an adjacent one where it abuts. */
  #recordCollected(block: Block): void {
    const ranges = this.#collectedRanges.get(block.client) ?? [];
    if (ranges.length === 0) this.#collectedRanges.set(block.client, ranges);

    const from = block.startSeq;
    const to = block.startSeq + block.value.length - 1;

    const touching = ranges.find((range) => range.to + 1 === from || range.from - 1 === to);
    if (touching !== undefined) {
      touching.from = Math.min(touching.from, from);
      touching.to = Math.max(touching.to, to);
      return;
    }
    ranges.push({ from, to });
    ranges.sort((a, b) => a.from - b.from);
  }

  /** The collected ranges, as the snapshot carries them. */
  collectedRanges(): DeleteRange[] {
    const out: DeleteRange[] = [];
    for (const [client, ranges] of this.#collectedRanges) {
      for (const range of ranges) {
        out.push({ client, seq: range.from, len: range.to - range.from + 1 });
      }
    }
    return out.sort((a, b) =>
      a.client === b.client ? a.seq - b.seq : a.client < b.client ? -1 : 1,
    );
  }

  /**
   * Treats a range as received without materialising it.
   *
   * What a fresh replica does with the collected ranges in a snapshot: the characters
   * are gone for good, so the gap they leave in the sequence numbers must be closed or
   * everything after it waits for ever.
   */
  #absorbCollected(ranges: readonly DeleteRange[]): void {
    for (const range of ranges) {
      const end = range.seq + range.len;
      // Deliberately *not* advancing `#version` past the range. Doing so would mark the
      // operations before it as already held too, and they would be skipped instead of
      // replayed — the document would come back missing its first characters. The gap is
      // closed where it is checked instead, in `#gapIsCollected`.
      this.#collectedBelow[range.client] = Math.max(this.#collectedBelow[range.client] ?? 0, end);
      const existing = this.#collectedRanges.get(range.client) ?? [];
      if (existing.length === 0) this.#collectedRanges.set(range.client, existing);
      existing.push({ from: range.seq, to: end - 1 });
      existing.sort((a, b) => a.from - b.from);
      this.#collected += range.len;
    }
  }

  #repointOrigins(): void {
    let previous: Block | null = null;

    for (const block of this.#tree.values()) {
      if (block.origin !== null && this.#locate(block.origin) === null) {
        block.origin = previous === null ? null : lastId(previous);
      }
      previous = block;
    }
  }

  /** Elements collected over this replica's lifetime. */
  get collectedCount(): number {
    return this.#collected;
  }

  /**
   * Whether an origin is missing because it was collected.
   *
   * Below the frontier everything still alive is present, so a character that is absent
   * was collected — and the ordering information the operation needs went with it. Above
   * the frontier the character is late rather than gone, and the operation waits as it
   * always has.
   *
   * **Present-but-deleted is deliberately not treated as stale**, and the reason is a
   * real limit rather than caution. The frontier is a version vector, and a version
   * vector tracks inserts: deletes consume no `seq`, so an element can be below the
   * frontier while its deletion is a second old and most replicas have not heard. A
   * live replica can therefore still be holding it visible and using it as an origin,
   * which a property test demonstrated in nine cases. Collecting safely across server
   * instances needs deletes to be trackable too — see ADR-0011.
   */
  #isStaleOrigin(id: OpId): boolean {
    if (id.seq >= (this.#collectedBelow[id.client] ?? 0)) return false;
    return this.#locate(id) === null;
  }

  // ------------------------------------------------------------- block management

  #locate(id: OpId): { block: Block; offset: number } | null {
    const blocks = this.#byClient.get(id.client);
    if (blocks === undefined) return null;

    let low = 0;
    let high = blocks.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const candidate = blocks[middle]!;
      if (id.seq < candidate.startSeq) high = middle - 1;
      else if (id.seq >= candidate.startSeq + candidate.value.length) low = middle + 1;
      else return { block: candidate, offset: id.seq - candidate.startSeq };
    }
    return null;
  }

  /** Cuts the block at `node` in two at `offset`, and returns the new right-hand node. */
  #split(node: TreeNode<Block>, offset: number): TreeNode<Block> {
    const block = node.value;
    const right = makeBlock(
      block.client,
      block.startSeq + offset,
      block.startLamport + offset,
      { client: block.client, seq: block.startSeq + offset - 1 },
      block.value.slice(offset),
      block.deleted,
    );

    block.value = block.value.slice(0, offset);
    block.length = block.value.length;
    OrderStatisticTree.refreshFrom(node);

    const rightNode = this.#tree.insertAfter(node, right);
    right.node = rightNode;
    this.#register(right);

    return rightNode;
  }

  /** Splits whichever block straddles visible position `index`, so it becomes a boundary. */
  #splitAtVisible(index: number): void {
    const found = this.#tree.findByVisible(index);
    if (found === null || found.offset === 0) return;
    this.#split(found.node, found.offset);
  }

  #markDeleted(node: TreeNode<Block>): void {
    const block = node.value;
    if (block.deleted) return;
    block.deleted = true;
    this.#tombstones += block.value.length;
    OrderStatisticTree.refreshFrom(node);
  }

  #register(block: Block): void {
    const siblings = this.#byClient.get(block.client);
    if (siblings === undefined) {
      this.#byClient.set(block.client, [block]);
      return;
    }
    const last = siblings[siblings.length - 1];
    if (last !== undefined && last.startSeq < block.startSeq) {
      siblings.push(block);
      return;
    }
    let low = 0;
    let high = siblings.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (siblings[middle]!.startSeq < block.startSeq) low = middle + 1;
      else high = middle;
    }
    siblings.splice(low, 0, block);
  }

  /**
   * Drops a block from its replica's seq-ordered list.
   *
   * Found by binary search, never by scanning. A linear `indexOf` here was the single
   * largest remaining cost in v2: coalescing runs it on every keystroke that merges into
   * the block before it, which is nearly all of them, against a list as long as the
   * document's block count. It made the whole implementation quadratic again, one layer
   * below the tree that had just been built to avoid exactly that.
   */
  #unregister(block: Block): void {
    const siblings = this.#byClient.get(block.client);
    if (siblings === undefined) return;

    // The block being dropped is usually the one just added, which is the last.
    if (siblings[siblings.length - 1] === block) {
      siblings.pop();
      return;
    }

    let low = 0;
    let high = siblings.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const candidate = siblings[middle]!;
      if (candidate === block) {
        siblings.splice(middle, 1);
        return;
      }
      if (candidate.startSeq < block.startSeq) low = middle + 1;
      else high = middle - 1;
    }
  }

  // ---------------------------------------------------------------------- syncing

  versionVector(): VersionVector {
    return Object.fromEntries([...this.#version].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  updateSince(since: VersionVector): Update {
    const inserts: InsertOp[] = [];

    for (const block of this.#tree.values()) {
      const from = Math.max(0, (since[block.client] ?? 0) - block.startSeq);
      if (from >= block.value.length) continue;

      const id: OpId = { client: block.client, seq: block.startSeq + from };
      const lamport = block.startLamport + from;
      const origin =
        from === 0 ? block.origin : { client: block.client, seq: block.startSeq + from - 1 };
      const value = block.value.slice(from);

      const last = inserts[inserts.length - 1];
      const continuesRun =
        last?.id.client === id.client &&
        last.id.seq + last.value.length === id.seq &&
        last.lamport + last.value.length === lamport &&
        origin !== null &&
        origin.client === id.client &&
        origin.seq === id.seq - 1;

      if (continuesRun) inserts[inserts.length - 1] = { ...last, value: last.value + value };
      else inserts.push({ id, lamport, origin, value });
    }

    return { inserts, deletes: this.#deleteRanges() };
  }

  #deleteRanges(): DeleteRange[] {
    const ids: OpId[] = [];
    for (const encoded of this.#deleted) {
      const separator = encoded.indexOf(':');
      ids.push({
        client: encoded.slice(separator + 1),
        seq: Number.parseInt(encoded.slice(0, separator), 10),
      });
    }
    ids.sort((a, b) => (a.client === b.client ? a.seq - b.seq : a.client < b.client ? -1 : 1));
    return toRanges(ids);
  }

  // -------------------------------------------------------------------- snapshots

  encodeState(): Uint8Array {
    return encodeBinaryState(this.updateSince({}), this.collectedRanges());
  }

  static decodeState(bytes: Uint8Array, clientId: ClientId): DocV2 {
    const doc = new DocV2(clientId);
    const state = decodeAnyState(bytes);
    // Before anything is replayed: the gaps these leave have to be closed first, or the
    // operations after them have a dependency that can never be satisfied.
    doc.#absorbCollected(state.collected);
    doc.applyUpdate(state);
    if (doc.pendingCount !== 0) {
      throw new Error(
        `Corrupt snapshot: ${String(doc.pendingCount)} operations could not be applied`,
      );
    }
    return doc;
  }

  // -------------------------------------------------------------- cursor anchors

  idAt(index: number): OpId | null {
    if (!Number.isInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(
        `idAt index ${String(index)} out of range (length ${String(this.length)})`,
      );
    }
    if (index === 0) return null;

    // The character to the *left* of the cursor, so the search is for index - 1.
    const found = this.#tree.findByVisible(index - 1);
    if (found === null) return null;
    return { client: found.node.value.client, seq: found.node.value.startSeq + found.offset };
  }

  indexOf(id: OpId | null, assoc: -1 | 1): number {
    if (id === null) return 0;

    const located = this.#locate(id);
    if (located === null) return -1;

    const { block, offset } = located;
    const before = OrderStatisticTree.visibleBefore(block.node!) + (block.deleted ? 0 : offset);
    return assoc === -1 && !block.deleted ? before + 1 : before;
  }
}

function pushPatch(patches: Patch[], patch: Patch): void {
  const last = patches[patches.length - 1];
  if (last !== undefined) {
    if (
      last.type === 'insert' &&
      patch.type === 'insert' &&
      patch.index === last.index + last.text.length
    ) {
      patches[patches.length - 1] = { ...last, text: last.text + patch.text };
      return;
    }
    if (last.type === 'delete' && patch.type === 'delete' && patch.index === last.index) {
      patches[patches.length - 1] = { ...last, length: last.length + patch.length };
      return;
    }
  }
  patches.push(patch);
}

function toRanges(ids: readonly OpId[]): DeleteRange[] {
  const ranges: DeleteRange[] = [];
  for (const id of ids) {
    const last = ranges[ranges.length - 1];
    if (last?.client === id.client && last.seq + last.len === id.seq) {
      ranges[ranges.length - 1] = { ...last, len: last.len + 1 };
    } else {
      ranges.push({ client: id.client, seq: id.seq, len: 1 });
    }
  }
  return ranges;
}
