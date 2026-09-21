import type {
  ClientId,
  DeleteRange,
  InsertOp,
  OpId,
  Patch,
  Update,
  VersionVector,
} from '../types.js';
import { decodeUtf8, encodeUtf8 } from '../utf8.js';
import { STATE_FORMAT_VERSION } from '../reference/doc.js';

/**
 * v1: the same RGA as `reference/doc.ts`, with consecutive characters stored as runs.
 *
 * The reference implementation keeps one entry per UTF-16 code unit. Typing is almost
 * entirely sequential, so those entries come in long stretches that share a client, have
 * consecutive `seq` and `lamport`, and each point at the one before as their origin. v1
 * stores such a stretch as a single **block** and only splits it when something actually
 * lands inside it.
 *
 * Two properties of the algorithm make this sound, and neither is obvious:
 *
 * **A run integrates contiguously.** After the first character of a run finds its place,
 * every later character of the same run goes immediately after it with no scanning at
 * all. The scan stops at the first sibling whose `(lamport, client)` key is smaller; the
 * character that stopped it has a Lamport timestamp no greater than the first
 * character's, and every later character in the run has a strictly greater one, so the
 * same sibling stops them too, at the same place. A run therefore never needs to be
 * broken up at the moment it arrives.
 *
 * **A block can be skipped whole.** Lamport timestamps increase from left to right
 * within a block, so if the scan skips a block's first character it must skip all of
 * them. Comparing one key per block gives exactly the answer that comparing every
 * character would.
 *
 * Both are consequences of the invariant in ADR-0002 — every character's Lamport
 * timestamp exceeds its origin's — which is also what makes the reference scan
 * terminate. Correctness against v0 is not argued from this text: it is checked by
 * `doc.differential.test.ts`, which drives both through the same script and requires
 * them to agree at every step.
 */

/**
 * A maximal run of characters from one replica.
 *
 * Every block is entirely visible or entirely deleted; a delete that covers part of a
 * block splits it first. That keeps the index arithmetic a sum over blocks instead of a
 * walk over characters, which is the point of the whole representation.
 */
interface Block {
  readonly client: ClientId;
  /** `seq` of the first character; the k-th has `startSeq + k`. */
  startSeq: number;
  /** `lamport` of the first character; the k-th has `startLamport + k`. */
  startLamport: number;
  /** Origin of the *first* character. Every later one originates at its predecessor. */
  origin: OpId | null;
  value: string;
  deleted: boolean;
}

interface EncodedState {
  readonly v: number;
  readonly inserts: InsertOp[];
  readonly deletes: DeleteRange[];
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

/** The id of the last character in a block. */
function lastId(block: Block): OpId {
  return { client: block.client, seq: block.startSeq + block.value.length - 1 };
}

export class DocV1 {
  readonly clientId: ClientId;

  /** Blocks in document order, tombstones included. */
  #blocks: Block[] = [];

  /**
   * Per replica, that replica's blocks ordered by `startSeq`.
   *
   * This is how an id is resolved: binary search for the block whose seq range contains
   * it. The reference implementation can afford a map from every id to its item; here
   * a block covers many ids, and splitting one would mean rewriting every entry it
   * covered.
   */
  #byClient = new Map<ClientId, Block[]>();

  #deleted = new Set<string>();
  #version = new Map<ClientId, number>();
  #clock = 0;
  #nextSeq = 0;
  #pending: InsertOp[] = [];

  /** Visible characters, maintained as blocks change rather than counted on demand. */
  #visible = 0;
  /** Tombstoned characters, for the same reason. */
  #tombstones = 0;

  constructor(clientId: ClientId) {
    this.clientId = clientId;
  }

  get length(): number {
    return this.#visible;
  }

  get pendingCount(): number {
    let count = 0;
    for (const op of this.#pending) count += op.value.length;
    return count;
  }

  get deletedCount(): number {
    return this.#tombstones;
  }

  toString(): string {
    let text = '';
    for (const block of this.#blocks) {
      if (!block.deleted) text += block.value;
    }
    return text;
  }

  // ------------------------------------------------------------------ local edits

  insert(index: number, text: string): Update {
    if (!Number.isInteger(index) || index < 0 || index > this.#visible) {
      throw new RangeError(
        `insert index ${String(index)} out of range (length ${String(this.#visible)})`,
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
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(length) ||
      index < 0 ||
      length < 0 ||
      index + length > this.#visible
    ) {
      throw new RangeError(
        `delete(${String(index)}, ${String(length)}) out of range (length ${String(this.#visible)})`,
      );
    }
    if (length === 0) return { inserts: [], deletes: [] };

    // Split so that the range starts and ends on block boundaries. Everything between
    // them is then a whole block, and deleting is a flag rather than a rewrite.
    this.#splitAtVisible(index);
    this.#splitAtVisible(index + length);

    const targets: OpId[] = [];
    let seen = 0;
    for (const block of this.#blocks) {
      if (block.deleted) continue;
      if (seen >= index + length) break;
      if (seen >= index) {
        for (let k = 0; k < block.value.length; k += 1) {
          const id: OpId = { client: block.client, seq: block.startSeq + k };
          targets.push(id);
          this.#deleted.add(key(id));
        }
        this.#markDeleted(block);
      }
      seen += block.value.length;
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

  /**
   * Tombstones characters this replica already held.
   *
   * Blocks are split so a deleted stretch is never half of one, then marked. Walked in
   * document order because the emitted patch indices are sequential.
   */
  #applyPendingTombstones(newlyDeleted: ReadonlySet<string>, patches: Patch[]): void {
    for (let i = 0; i < this.#blocks.length; i += 1) {
      const block = this.#blocks[i]!;
      if (block.deleted) continue;

      // Find the first character of this block that the update deletes.
      let from = -1;
      for (let k = 0; k < block.value.length; k += 1) {
        if (newlyDeleted.has(key({ client: block.client, seq: block.startSeq + k }))) {
          from = k;
          break;
        }
      }
      if (from === -1) continue;

      let to = from;
      while (
        to < block.value.length &&
        newlyDeleted.has(key({ client: block.client, seq: block.startSeq + to }))
      ) {
        to += 1;
      }

      if (to < block.value.length) this.#split(block, to);
      if (from > 0) {
        const right = this.#split(block, from);
        pushPatch(patches, {
          type: 'delete',
          index: this.#visibleBefore(this.#blocks.indexOf(right)),
          length: right.value.length,
        });
        this.#markDeleted(right);
        // The left half stays; the loop continues from the block after it, and the
        // right half was inserted immediately after, so it is visited next and skipped
        // because it is now deleted.
        continue;
      }

      pushPatch(patches, {
        type: 'delete',
        index: this.#visibleBefore(i),
        length: block.value.length,
      });
      this.#markDeleted(block);
    }
  }

  #tryIntegrate(op: InsertOp, patches: Patch[]): boolean {
    const expected = this.#version.get(op.id.client) ?? 0;
    if (expected >= op.id.seq + op.value.length) return true;
    if (expected < op.id.seq) return false;

    const skip = expected - op.id.seq;
    const origin: OpId | null =
      skip === 0 ? op.origin : { client: op.id.client, seq: op.id.seq + skip - 1 };

    if (origin !== null && this.#locate(origin) === null) return false;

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
   * Places a whole run.
   *
   * Only the first character is positioned; see the note at the top of this file for why
   * the rest may follow it without a scan of their own. The run may still have to be
   * broken up later, when something lands inside it.
   */
  #integrateRun(
    client: ClientId,
    startSeq: number,
    startLamport: number,
    origin: OpId | null,
    text: string,
    patches: Patch[] | null,
  ): void {
    let position = 0;

    if (origin !== null) {
      const located = this.#locate(origin);
      if (located === null) {
        throw new Error(`origin ${key(origin)} is missing: #integrateRun before its dependency`);
      }
      const { block, offset } = located;

      if (offset + 1 < block.value.length) {
        // The origin sits inside a block, so the character to its right is that block's
        // next one — a sibling of the arriving run. If the run belongs to its left the
        // block has to be cut; if not, the rest of the block is all descendants or
        // higher-keyed siblings and is skipped whole.
        const rightLamport = block.startLamport + offset + 1;
        if (compareKeys(rightLamport, block.client, startLamport, client) < 0) {
          const right = this.#split(block, offset + 1);
          position = this.#blocks.indexOf(right);
        } else {
          position = this.#blocks.indexOf(block) + 1;
        }
      } else {
        position = this.#blocks.indexOf(block) + 1;
      }
    }

    // Skip every block whose first character belongs further left. One comparison per
    // block: Lamport timestamps rise within a block, so its first character decides.
    while (position < this.#blocks.length) {
      const other = this.#blocks[position]!;
      if (compareKeys(other.startLamport, other.client, startLamport, client) < 0) break;
      position += 1;
    }

    // A delete can arrive before the characters it refers to, and it can cover only part
    // of an arriving run. The run is therefore laid down in stretches of equal tombstone
    // status rather than as one block: taking the first character's status for the whole
    // run would bury characters nobody deleted. The reference implementation cannot make
    // this mistake because it decides per character; here it has to be done deliberately.
    const first = position;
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
      const block: Block = {
        client,
        startSeq: startSeq + offset,
        startLamport: startLamport + offset,
        origin: offset === 0 ? origin : { client, seq: startSeq + offset - 1 },
        value,
        deleted,
      };

      if (patches !== null && !deleted) {
        pushPatch(patches, { type: 'insert', index: this.#visibleBefore(position), text: value });
      }

      this.#blocks.splice(position, 0, block);
      this.#register(block);
      if (deleted) this.#tombstones += value.length;
      else this.#visible += value.length;

      position += 1;
      offset = end;
    }

    this.#clock = Math.max(this.#clock, startLamport + text.length - 1);
    this.#version.set(client, Math.max(this.#version.get(client) ?? 0, startSeq + text.length));
    if (client === this.clientId) {
      this.#nextSeq = Math.max(this.#nextSeq, startSeq + text.length);
    }

    this.#coalesce(first);
  }

  /**
   * Joins a block with the one before it when they are two halves of the same run.
   *
   * This is what makes the representation pay: a person typing produces one block per
   * keystroke on arrival, and every one of them is absorbed into the block to its left.
   * The conditions are exactly the ones that make the join invisible — same replica,
   * consecutive seq and lamport, and the right half originating at the left half's last
   * character, so no other character can be ordered between them.
   */
  #coalesce(position: number): void {
    const block = this.#blocks[position];
    const previous = this.#blocks[position - 1];
    if (block === undefined || previous === undefined) return;
    if (previous.client !== block.client || previous.deleted !== block.deleted) return;
    if (previous.startSeq + previous.value.length !== block.startSeq) return;
    if (previous.startLamport + previous.value.length !== block.startLamport) return;

    const boundary = lastId(previous);
    if (block.origin?.client !== boundary.client || block.origin.seq !== boundary.seq) return;

    previous.value += block.value;
    this.#blocks.splice(position, 1);
    this.#unregister(block);
  }

  // ------------------------------------------------------------- block management

  /** The block holding `id`, and the offset of `id` within it. */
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

  /**
   * Cuts `block` in two at `offset`, and returns the right half.
   *
   * The right half keeps the same client and continues the seq and lamport runs, and its
   * origin is the left half's last character — which is what it always was implicitly.
   */
  #split(block: Block, offset: number): Block {
    const right: Block = {
      client: block.client,
      startSeq: block.startSeq + offset,
      startLamport: block.startLamport + offset,
      origin: { client: block.client, seq: block.startSeq + offset - 1 },
      value: block.value.slice(offset),
      deleted: block.deleted,
    };
    block.value = block.value.slice(0, offset);

    this.#blocks.splice(this.#blocks.indexOf(block) + 1, 0, right);

    const siblings = this.#byClient.get(block.client)!;
    siblings.splice(siblings.indexOf(block) + 1, 0, right);

    return right;
  }

  /** Splits whichever block straddles visible position `index`, so it becomes a boundary. */
  #splitAtVisible(index: number): void {
    let seen = 0;
    for (const block of this.#blocks) {
      if (block.deleted) continue;
      if (seen === index) return;
      if (seen + block.value.length > index) {
        this.#split(block, index - seen);
        return;
      }
      seen += block.value.length;
    }
  }

  #markDeleted(block: Block): void {
    if (block.deleted) return;
    block.deleted = true;
    this.#visible -= block.value.length;
    this.#tombstones += block.value.length;
  }

  #register(block: Block): void {
    const siblings = this.#byClient.get(block.client);
    if (siblings === undefined) {
      this.#byClient.set(block.client, [block]);
      return;
    }
    // Blocks arrive in seq order far more often than not, so the common case is a push.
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

  #unregister(block: Block): void {
    const siblings = this.#byClient.get(block.client);
    if (siblings === undefined) return;
    const at = siblings.indexOf(block);
    if (at !== -1) siblings.splice(at, 1);
  }

  /** Visible characters strictly before block position `position`. */
  #visibleBefore(position: number): number {
    let count = 0;
    for (let i = 0; i < position; i += 1) {
      const block = this.#blocks[i]!;
      if (!block.deleted) count += block.value.length;
    }
    return count;
  }

  // ---------------------------------------------------------------------- syncing

  versionVector(): VersionVector {
    return Object.fromEntries([...this.#version].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  updateSince(since: VersionVector): Update {
    const inserts: InsertOp[] = [];

    for (const block of this.#blocks) {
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
    const everything = this.updateSince({});
    const state: EncodedState = {
      v: STATE_FORMAT_VERSION,
      inserts: everything.inserts,
      deletes: everything.deletes,
    };
    return encodeUtf8(JSON.stringify(state));
  }

  static decodeState(bytes: Uint8Array, clientId: ClientId): DocV1 {
    const state = JSON.parse(decodeUtf8(bytes)) as EncodedState;
    if (state.v !== STATE_FORMAT_VERSION) {
      throw new Error(`Unsupported snapshot format version ${String(state.v)}`);
    }

    const doc = new DocV1(clientId);
    doc.applyUpdate({ inserts: state.inserts, deletes: state.deletes });
    if (doc.pendingCount !== 0) {
      throw new Error(
        `Corrupt snapshot: ${String(doc.pendingCount)} operations could not be applied`,
      );
    }
    return doc;
  }

  // -------------------------------------------------------------- cursor anchors

  idAt(index: number): OpId | null {
    if (!Number.isInteger(index) || index < 0 || index > this.#visible) {
      throw new RangeError(
        `idAt index ${String(index)} out of range (length ${String(this.#visible)})`,
      );
    }
    if (index === 0) return null;

    let seen = 0;
    for (const block of this.#blocks) {
      if (block.deleted) continue;
      if (seen + block.value.length >= index) {
        return { client: block.client, seq: block.startSeq + (index - seen) - 1 };
      }
      seen += block.value.length;
    }
    return null;
  }

  indexOf(id: OpId | null, assoc: -1 | 1): number {
    if (id === null) return 0;

    const located = this.#locate(id);
    if (located === null) return -1;

    const { block, offset } = located;
    const before = this.#visibleBefore(this.#blocks.indexOf(block)) + (block.deleted ? 0 : offset);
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

/** Collapses sorted ids into contiguous `(client, seq, len)` ranges. */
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
