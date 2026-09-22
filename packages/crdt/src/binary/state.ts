import type { DeleteRange, InsertOp, Update } from '../types.js';
import { decodeUtf8, encodeUtf8 } from '../utf8.js';
import { Reader, Writer } from './codec.js';

/**
 * The binary snapshot format, and the reader that still understands the old JSON one.
 *
 * Format 0 is `JSON.stringify` of the whole document as one update. It was chosen in
 * Phase 1 for a reason that still holds — it is trivially inspectable while the
 * algorithm is being argued about — and it is expensive for a reason the benchmarks
 * made concrete: the full automerge-paper document is 1.4 MB as JSON against Yjs's
 * 304 KB, and almost all of the difference is structure repeated per operation.
 * `{"id":{"client":"...","seq":N},"lamport":N,"origin":{...},"value":"x"}` spends about
 * eighty bytes saying what eight can.
 *
 * Format 1 fixes that with three ideas and no cleverness beyond them:
 *
 * - **A client table.** Replica ids are written once and referenced by index. They are
 *   ten characters each and appear three times per operation in the JSON.
 * - **Variable-length integers.** Sequence numbers, lamports and lengths are small.
 * - **Deltas.** Operations come out in document order, in which a replica's sequence
 *   numbers are mostly consecutive and its origins are mostly the previous character,
 *   so both are stored as differences from what came before. The common case is a
 *   single byte.
 *
 * **Old snapshots keep working.** The version is the first thing on the wire in both
 * formats, and `decodeState` dispatches on it. A JSON snapshot begins with `{`, which is
 * 0x7b and can never be a format byte this decoder writes, so the two are distinguishable
 * without ambiguity. Nothing has to be migrated; a document written by the previous
 * release is simply read by the old path.
 */

/** JSON, written by every release up to this one. Still readable, never written. */
export const STATE_FORMAT_JSON = 0;

/** The binary format, as first written. */
export const STATE_FORMAT_BINARY = 1;

/**
 * The binary format with collected ranges.
 *
 * Tombstone collection removes characters outright, which leaves a hole in the removing
 * replica's sequence numbers. Causal delivery requires those to arrive contiguously, so
 * a snapshot that did not say which ids had been collected could not be reloaded at all:
 * every operation after the hole would wait for a character that is never coming.
 *
 * Format 1 snapshots are still read — they simply have nothing collected.
 */
export const STATE_FORMAT_COLLECTED = 2;

/** An update, plus the id ranges a collecting replica has removed for good. */
export interface DecodedState extends Update {
  readonly collected: readonly DeleteRange[];
}

interface JsonState {
  readonly v: number;
  readonly inserts: InsertOp[];
  readonly deletes: DeleteRange[];
}

/**
 * Whether a client index is written for an origin, and whether it continues the run.
 *
 * Packed into one byte with the flag bits, because an origin that simply points at the
 * previous character — which is what the overwhelming majority of them do — then costs
 * nothing at all beyond that byte.
 */
const ORIGIN_NULL = 0;
const ORIGIN_PREVIOUS_CHARACTER = 1;
const ORIGIN_EXPLICIT = 2;

export function encodeBinaryState(
  update: Update,
  collected: readonly DeleteRange[] = [],
): Uint8Array {
  const writer = new Writer();
  writer.byte(STATE_FORMAT_COLLECTED);

  // Client table. Insertion order, so the first replica seen is index 0.
  const clients = new Map<string, number>();
  const indexOf = (client: string): number => {
    const existing = clients.get(client);
    if (existing !== undefined) return existing;
    const next = clients.size;
    clients.set(client, next);
    return next;
  };
  for (const op of update.inserts) {
    indexOf(op.id.client);
    if (op.origin !== null) indexOf(op.origin.client);
  }
  for (const range of update.deletes) indexOf(range.client);
  for (const range of collected) indexOf(range.client);

  writer.varint(clients.size);
  for (const client of clients.keys()) writer.string(client);

  writer.varint(update.inserts.length);
  let previousSeq = 0;
  let previousLamport = 0;
  for (const op of update.inserts) {
    const client = indexOf(op.id.client);
    writer.varint(client);
    writer.signed(op.id.seq - previousSeq);
    writer.signed(op.lamport - previousLamport);

    if (op.origin === null) {
      writer.byte(ORIGIN_NULL);
    } else if (op.origin.client === op.id.client && op.origin.seq === op.id.seq - 1) {
      // By far the most common origin: the character immediately before this run, from
      // the same replica. Costs one byte rather than a client index and a sequence.
      writer.byte(ORIGIN_PREVIOUS_CHARACTER);
    } else {
      writer.byte(ORIGIN_EXPLICIT);
      writer.varint(indexOf(op.origin.client));
      writer.varint(op.origin.seq);
    }

    writer.string(op.value);
    previousSeq = op.id.seq;
    previousLamport = op.lamport;
  }

  writer.varint(update.deletes.length);
  let previousDeleteSeq = 0;
  let previousDeleteClient = -1;
  for (const range of update.deletes) {
    const client = indexOf(range.client);
    writer.varint(client);
    // Ranges are sorted by client then seq, so within one replica the deltas are small
    // and positive. Across a change of replica the previous seq means nothing, so the
    // delta is taken from zero.
    writer.signed(range.seq - (client === previousDeleteClient ? previousDeleteSeq : 0));
    writer.varint(range.len);
    previousDeleteSeq = range.seq;
    previousDeleteClient = client;
  }

  writer.varint(collected.length);
  for (const range of collected) {
    writer.varint(indexOf(range.client));
    writer.varint(range.seq);
    writer.varint(range.len);
  }

  return writer.finish();
}

export function decodeBinaryState(bytes: Uint8Array): DecodedState {
  const reader = new Reader(bytes);
  const version = reader.byte();
  if (version !== STATE_FORMAT_BINARY && version !== STATE_FORMAT_COLLECTED) {
    throw new Error(`Unsupported binary snapshot version ${String(version)}`);
  }

  const clientCount = reader.varint();
  const clients: string[] = [];
  for (let i = 0; i < clientCount; i += 1) clients.push(reader.string());

  const clientAt = (index: number): string => {
    const client = clients[index];
    if (client === undefined) throw new Error(`Corrupt snapshot: no client at ${String(index)}`);
    return client;
  };

  const insertCount = reader.varint();
  const inserts: InsertOp[] = [];
  let previousSeq = 0;
  let previousLamport = 0;
  for (let i = 0; i < insertCount; i += 1) {
    const client = clientAt(reader.varint());
    const seq = previousSeq + reader.signed();
    const lamport = previousLamport + reader.signed();

    const originKind = reader.byte();
    let origin: InsertOp['origin'] = null;
    if (originKind === ORIGIN_PREVIOUS_CHARACTER) {
      origin = { client, seq: seq - 1 };
    } else if (originKind === ORIGIN_EXPLICIT) {
      const originClient = clientAt(reader.varint());
      origin = { client: originClient, seq: reader.varint() };
    } else if (originKind !== ORIGIN_NULL) {
      throw new Error(`Corrupt snapshot: unknown origin kind ${String(originKind)}`);
    }

    inserts.push({ id: { client, seq }, lamport, origin, value: reader.string() });
    previousSeq = seq;
    previousLamport = lamport;
  }

  const deleteCount = reader.varint();
  const deletes: DeleteRange[] = [];
  let previousDeleteSeq = 0;
  let previousDeleteClient = -1;
  for (let i = 0; i < deleteCount; i += 1) {
    const index = reader.varint();
    const seq = (index === previousDeleteClient ? previousDeleteSeq : 0) + reader.signed();
    deletes.push({ client: clientAt(index), seq, len: reader.varint() });
    previousDeleteSeq = seq;
    previousDeleteClient = index;
  }

  const collected: DeleteRange[] = [];
  if (version === STATE_FORMAT_COLLECTED) {
    const collectedCount = reader.varint();
    for (let i = 0; i < collectedCount; i += 1) {
      collected.push({
        client: clientAt(reader.varint()),
        seq: reader.varint(),
        len: reader.varint(),
      });
    }
  }

  return { inserts, deletes, collected };
}

/** The old format, kept readable. */
export function encodeJsonState(update: Update): Uint8Array {
  const state: JsonState = {
    v: STATE_FORMAT_JSON,
    inserts: update.inserts,
    deletes: update.deletes,
  };
  return encodeUtf8(JSON.stringify(state));
}

/**
 * Reads a snapshot in whichever format it was written.
 *
 * Dispatch is on the first byte. `{` is 0x7b; the binary format's version byte counts up
 * from 1, so the two cannot be confused now or for the next hundred and twenty-one
 * format versions.
 */
export function decodeAnyState(bytes: Uint8Array): DecodedState {
  const first = bytes[0];
  if (first === undefined) throw new Error('Corrupt snapshot: no data');

  if (first === 0x7b) {
    const state = JSON.parse(decodeUtf8(bytes)) as JsonState;
    if (state.v !== STATE_FORMAT_JSON) {
      throw new Error(`Unsupported snapshot format version ${String(state.v)}`);
    }
    return { inserts: state.inserts, deletes: state.deletes, collected: [] };
  }

  if (first === STATE_FORMAT_BINARY || first === STATE_FORMAT_COLLECTED) {
    return decodeBinaryState(bytes);
  }

  throw new Error(`Unsupported snapshot format byte 0x${first.toString(16)}`);
}
