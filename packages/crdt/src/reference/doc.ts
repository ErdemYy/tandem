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

/**
 * The reference implementation of the sequence CRDT: RGA, one element per UTF-16 code
 * unit, stored in a flat array, with every lookup a linear scan.
 *
 * It is deliberately the slowest thing that can possibly be correct. Its job is to be
 * *obviously* right so that the optimised versions in Phase 6 have something to be
 * differentially tested against. Nothing here should be made clever.
 *
 * The algorithm and the reasoning behind each choice are in
 * docs/adr/0002-rga-sequence-crdt.md.
 */

interface Item {
  readonly id: OpId;
  readonly lamport: number;
  readonly origin: OpId | null;
  /** Exactly one UTF-16 code unit. */
  readonly value: string;
  deleted: boolean;
}

/** The current snapshot format. Written as the first field of every encoded state. */
export const STATE_FORMAT_VERSION = 0;

interface EncodedState {
  readonly v: number;
  readonly inserts: InsertOp[];
  readonly deletes: DeleteRange[];
}

/**
 * A map key for an `OpId`.
 *
 * The seq goes first so the separator is unambiguous: a seq is a number and can never
 * contain a colon, so everything after the first colon is the client id, whatever
 * characters it happens to contain.
 */
function key(id: OpId): string {
  return `${String(id.seq)}:${id.client}`;
}

/**
 * Total order on `(lamport, client)`.
 *
 * Concurrent siblings are laid out in *descending* order by this key, so a positive
 * result means "belongs further left". The client id breaks ties, because two replicas
 * inserting after the same character at the same logical time would otherwise have no
 * agreed answer.
 */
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

export class Doc {
  readonly clientId: ClientId;

  /** Every character ever inserted, in document order, tombstones included. */
  #items: Item[] = [];

  /** Stable id lookup. The array position shifts on every insert; this does not. */
  #byId = new Map<string, Item>();

  /**
   * Every id known to be deleted, whether or not the character itself has arrived.
   *
   * Kept separate from `#items` on purpose: a delete can then always be applied
   * immediately, and a character that arrives later is simply born deleted.
   */
  #deleted = new Set<string>();

  /** Per replica, the next `seq` expected from it. */
  #version = new Map<ClientId, number>();

  /** The largest Lamport timestamp seen anywhere. */
  #clock = 0;

  /** The next `seq` this replica will hand out. */
  #nextSeq = 0;

  /** Inserts that cannot be integrated yet because a dependency is missing. */
  #pending: InsertOp[] = [];

  constructor(clientId: ClientId) {
    this.clientId = clientId;
  }

  /** Number of visible characters. Tombstones do not count. */
  get length(): number {
    let count = 0;
    for (const item of this.#items) {
      if (!item.deleted) count += 1;
    }
    return count;
  }

  /**
   * How many operations are waiting for a dependency.
   *
   * Exposed because it matters operationally, not just in tests: the server publishes
   * it as a metric, and a number that does not return to zero means something is stuck.
   */
  get pendingCount(): number {
    return this.#pending.length;
  }

  /**
   * How many character ids are known to be deleted, including ones whose characters
   * have not arrived yet.
   *
   * The server uses it two ways: as the `tandem_tombstone_ratio` metric in Phase 5, and
   * on the write path to tell whether an incoming delete actually landed — a delete
   * whose targets were already tombstones must not be persisted or rebroadcast.
   */
  get deletedCount(): number {
    return this.#deleted.size;
  }

  toString(): string {
    let text = '';
    for (const item of this.#items) {
      if (!item.deleted) text += item.value;
    }
    return text;
  }

  // ---------------------------------------------------------------- local edits

  /**
   * Inserts `text` at a visible index, and returns the update to broadcast.
   *
   * The whole string becomes one run: a surrogate pair inserted together can never be
   * split by the person typing it. A *concurrent* insert can still land between its
   * halves — see ADR-0002.
   */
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

    let previous: OpId | null = origin;
    for (let k = 0; k < text.length; k += 1) {
      const id: OpId = { client: this.clientId, seq: startSeq + k };
      this.#integrate(id, startLamport + k, previous, text[k]!, null);
      previous = id;
    }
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

  /** Deletes `length` visible characters from `index`, and returns the update to broadcast. */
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

    const targets: OpId[] = [];
    let seen = 0;
    for (const item of this.#items) {
      if (item.deleted) continue;
      if (seen >= index && seen < index + length) {
        targets.push(item.id);
        item.deleted = true;
        this.#deleted.add(key(item.id));
      }
      seen += 1;
      if (seen >= index + length) break;
    }

    return { inserts: [], deletes: toRanges(targets) };
  }

  // --------------------------------------------------------------- remote edits

  /**
   * Integrates a remote update and returns what the editor should do about it.
   *
   * The returned patches are **sequential**: each index is valid only once every
   * earlier patch has been applied.
   */
  applyUpdate(update: Update): Patch[] {
    const patches: Patch[] = [];

    // 1. Deletes first. They never block, and recording them up front means a
    //    character that arrives in this same update is born deleted rather than being
    //    shown to the user and then immediately taken away again.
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

    // 2. Inserts, retrying anything that was already waiting. One integration can
    //    unblock another, so keep going until a whole pass achieves nothing.
    const queue = [...this.#pending, ...update.inserts];
    this.#pending = [];
    let progress = true;
    while (progress) {
      progress = false;
      const blocked: InsertOp[] = [];
      for (const op of queue.splice(0, queue.length)) {
        if (this.#tryIntegrate(op, patches)) {
          progress = true;
        } else {
          blocked.push(op);
        }
      }
      queue.push(...blocked);
    }
    this.#pending = queue;

    // 3. Characters we already held that this update deletes. Walked in document
    //    order so the emitted indices follow sequential semantics.
    if (newlyDeleted.size > 0) {
      for (let i = 0; i < this.#items.length; i += 1) {
        const item = this.#items[i]!;
        if (item.deleted || !newlyDeleted.has(key(item.id))) continue;
        pushPatch(patches, { type: 'delete', index: this.#visibleBefore(i), length: 1 });
        item.deleted = true;
      }
    }

    return patches;
  }

  /**
   * Integrates one run if its dependencies are satisfied.
   *
   * Returns false when the run must wait: either the replica has a gap before it, or
   * the character it was inserted after has not arrived.
   */
  #tryIntegrate(op: InsertOp, patches: Patch[]): boolean {
    const expected = this.#version.get(op.id.client) ?? 0;

    // Already integrated in full — a retransmission, which must be a no-op.
    if (expected >= op.id.seq + op.value.length) return true;

    // A gap before this run: it cannot be applied yet.
    if (expected < op.id.seq) return false;

    // A partial overlap: skip the characters already held. This happens when a peer
    // replays from a stale version vector.
    const skip = expected - op.id.seq;
    const origin: OpId | null =
      skip === 0 ? op.origin : { client: op.id.client, seq: op.id.seq + skip - 1 };

    if (origin !== null && !this.#byId.has(key(origin))) return false;

    let previous = origin;
    for (let k = skip; k < op.value.length; k += 1) {
      const id: OpId = { client: op.id.client, seq: op.id.seq + k };
      this.#integrate(id, op.lamport + k, previous, op.value[k]!, patches);
      previous = id;
    }
    return true;
  }

  /**
   * Places one character into the document.
   *
   * Walk right from the origin, skipping everything whose `(lamport, client)` key is
   * greater, and stop at the first smaller one. Because every character's Lamport
   * timestamp exceeds its origin's, skipping a greater sibling skips its whole subtree
   * for free, and the scan cannot run past the end of the origin's subtree — the full
   * argument is in ADR-0002.
   */
  #integrate(
    id: OpId,
    lamport: number,
    origin: OpId | null,
    value: string,
    patches: Patch[] | null,
  ): void {
    let position = 0;
    if (origin !== null) {
      const originItem = this.#byId.get(key(origin));
      if (originItem === undefined) {
        throw new Error(
          `origin ${key(origin)} is missing: #integrate called before its dependency`,
        );
      }
      position = this.#items.indexOf(originItem) + 1;
    }

    while (position < this.#items.length) {
      const other = this.#items[position]!;
      if (compareKeys(other.lamport, other.id.client, lamport, id.client) < 0) break;
      position += 1;
    }

    const item: Item = { id, lamport, origin, value, deleted: this.#deleted.has(key(id)) };
    if (patches !== null && !item.deleted) {
      pushPatch(patches, { type: 'insert', index: this.#visibleBefore(position), text: value });
    }

    this.#items.splice(position, 0, item);
    this.#byId.set(key(id), item);
    this.#clock = Math.max(this.#clock, lamport);
    this.#version.set(id.client, Math.max(this.#version.get(id.client) ?? 0, id.seq + 1));
    if (id.client === this.clientId) {
      this.#nextSeq = Math.max(this.#nextSeq, id.seq + 1);
    }
  }

  /** Number of visible characters strictly before array position `position`. */
  #visibleBefore(position: number): number {
    let count = 0;
    for (let i = 0; i < position; i += 1) {
      if (!this.#items[i]!.deleted) count += 1;
    }
    return count;
  }

  // -------------------------------------------------------------------- syncing

  /**
   * The next `seq` expected from every replica this document knows about.
   *
   * Keys come out sorted so that two replicas in the same state serialise to the same
   * string. Insertion order would otherwise depend on the order operations happened to
   * arrive, which makes vectors impossible to compare in a log or a test.
   */
  versionVector(): VersionVector {
    return Object.fromEntries([...this.#version].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /**
   * Everything the holder of `since` is missing.
   *
   * Inserts come out in document order, which is always a valid causal order for
   * origins because a character is stored after the one it was inserted after. A
   * replica's own operations can still arrive out of `seq` order, which the receiver's
   * pending buffer handles.
   *
   * The delete set is sent **in full, every time**. The version vector tracks inserts
   * only, so there is no way to ask which deletes the other side is missing. ADR-0002
   * explains the trade and Phase 6 measures what it costs.
   */
  updateSince(since: VersionVector): Update {
    const inserts: InsertOp[] = [];

    for (const item of this.#items) {
      if (item.id.seq < (since[item.id.client] ?? 0)) continue;

      const last = inserts[inserts.length - 1];
      const continuesRun =
        last?.id.client === item.id.client &&
        last.id.seq + last.value.length === item.id.seq &&
        last.lamport + last.value.length === item.lamport &&
        item.origin !== null &&
        item.origin.client === item.id.client &&
        item.origin.seq === item.id.seq - 1;

      if (continuesRun) {
        inserts[inserts.length - 1] = { ...last, value: last.value + item.value };
      } else {
        inserts.push({
          id: item.id,
          lamport: item.lamport,
          origin: item.origin,
          value: item.value,
        });
      }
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

  // ------------------------------------------------------------------ snapshots

  /**
   * The whole document as bytes: literally "everything, as one update".
   *
   * v0 is JSON. The format version is the first field so that the binary format in
   * Phase 6 can be introduced without a migration — a decoder reads the version, then
   * decides how to read the rest.
   *
   * `JSON.stringify` escapes lone surrogates rather than emitting them, so the bytes
   * are always valid UTF-8 even when the document's text is not well-formed UTF-16.
   */
  encodeState(): Uint8Array {
    const everything = this.updateSince({});
    const state: EncodedState = {
      v: STATE_FORMAT_VERSION,
      inserts: everything.inserts,
      deletes: everything.deletes,
    };
    return encodeUtf8(JSON.stringify(state));
  }

  /**
   * Rebuilds a document from a snapshot, under the replica id `clientId`.
   *
   * Replaying through the normal integration path rather than restoring an array
   * verbatim means a snapshot cannot encode an ordering the algorithm would not
   * produce itself — the format has no way to express a corrupt document order.
   */
  static decodeState(bytes: Uint8Array, clientId: ClientId): Doc {
    const state = JSON.parse(decodeUtf8(bytes)) as EncodedState;
    if (state.v !== STATE_FORMAT_VERSION) {
      throw new Error(`Unsupported snapshot format version ${String(state.v)}`);
    }

    const doc = new Doc(clientId);
    doc.applyUpdate({ inserts: state.inserts, deletes: state.deletes });
    if (doc.pendingCount !== 0) {
      throw new Error(
        `Corrupt snapshot: ${String(doc.pendingCount)} operations could not be applied`,
      );
    }
    return doc;
  }

  // ------------------------------------------------------------ cursor anchors

  /**
   * The character immediately to the left of cursor position `index`, or `null` at the
   * start of the document.
   *
   * This is what a cursor should be anchored to: remote edits elsewhere then move the
   * index without moving the cursor.
   */
  idAt(index: number): OpId | null {
    if (!Number.isInteger(index) || index < 0 || index > this.length) {
      throw new RangeError(
        `idAt index ${String(index)} out of range (length ${String(this.length)})`,
      );
    }
    if (index === 0) return null;

    let seen = 0;
    for (const item of this.#items) {
      if (item.deleted) continue;
      seen += 1;
      if (seen === index) return item.id;
    }
    return null;
  }

  /**
   * Turns an anchor back into a cursor index.
   *
   * `assoc` is -1 when the cursor sits immediately after the anchored character and +1
   * when it sits immediately before it. If the character has since been deleted, both
   * collapse to where it used to be.
   *
   * Returns -1 when the anchor is unknown — a peer that is ahead of us can send one,
   * and placing their cursor at position 0 would be worse than admitting we cannot
   * place it at all.
   */
  indexOf(id: OpId | null, assoc: -1 | 1): number {
    if (id === null) return 0;

    const item = this.#byId.get(key(id));
    if (item === undefined) return -1;

    const before = this.#visibleBefore(this.#items.indexOf(item));
    return assoc === -1 && !item.deleted ? before + 1 : before;
  }
}

/** Appends a patch, merging it into the previous one when they are adjacent. */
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

/** Collapses ids into runs of consecutive seqs from the same replica. */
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
