/**
 * The implementations under measurement, behind one interface.
 *
 * Yjs is here as the reference point, not as a target. It is a mature library with years
 * of optimisation behind it, and the useful question is not whether a hand-written CRDT
 * beats it — it is how far off it is, and what the distance is made of. A benchmark that
 * only compares an implementation against its own earlier self cannot answer that.
 */

import { Doc } from '@tandem/crdt';
import * as Y from 'yjs';

/** What every subject must do to be measured on a trace. */
export interface Replica {
  insert(index: number, text: string): void;
  delete(index: number, length: number): void;
  toString(): string;
  /** Bytes of the full encoded state, for the size comparison. */
  encodedSize(): number;
}

/**
 * A subject that can also exchange state, for the merge measurements.
 *
 * Both a full-state and a delta path are required, and the merge benchmark uses the
 * delta one, because that is how both libraries are actually used. Measuring Tandem's
 * delta path against Yjs's full-state path would have flattered this project by a
 * factor it did not earn: Tandem would integrate only what it was missing while Yjs
 * re-parsed operations it already had.
 */
export interface Mergeable extends Replica {
  /** Everything this replica holds, as bytes the same implementation can absorb. */
  encode(): Uint8Array;
  /** Absorbs another replica's full state. */
  merge(state: Uint8Array): void;
  /** A compact description of what this replica already has. */
  stateVector(): Uint8Array;
  /** Only what this replica holds and the given state vector does not. */
  deltaSince(stateVector: Uint8Array): Uint8Array;
  /** Absorbs such a delta. */
  applyDelta(delta: Uint8Array): void;
}

export interface Subject {
  readonly name: string;
  create(clientId: string): Mergeable;
}

class TandemReplica implements Mergeable {
  readonly #doc: Doc;

  constructor(clientId: string) {
    this.#doc = new Doc(clientId);
  }

  insert(index: number, text: string): void {
    this.#doc.insert(index, text);
  }

  delete(index: number, length: number): void {
    this.#doc.delete(index, length);
  }

  toString(): string {
    return this.#doc.toString();
  }

  encode(): Uint8Array {
    return this.#doc.encodeState();
  }

  encodedSize(): number {
    return this.#doc.encodeState().byteLength;
  }

  merge(state: Uint8Array): void {
    // Decoding into a throwaway replica and taking everything it has is the only merge
    // path the public API offers, and it is what the client does on load.
    const other = Doc.decodeState(state, 'merge-source');
    this.#doc.applyUpdate(other.updateSince(this.#doc.versionVector()));
  }

  // The wire protocol is JSON (ADR-0004), so the delta path is measured as the server
  // and client actually use it, encoding included.
  stateVector(): Uint8Array {
    return encodeJson(this.#doc.versionVector());
  }

  deltaSince(stateVector: Uint8Array): Uint8Array {
    return encodeJson(this.#doc.updateSince(decodeJson(stateVector) as Record<string, number>));
  }

  applyDelta(delta: Uint8Array): void {
    this.#doc.applyUpdate(decodeJson(delta) as ReturnType<Doc['updateSince']>);
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeJson(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(textDecoder.decode(bytes));
}

class YjsReplica implements Mergeable {
  readonly #doc: Y.Doc;
  readonly #text: Y.Text;

  constructor(clientId: string) {
    this.#doc = new Y.Doc();
    // Yjs wants a numeric client id; the traces use short strings, so they are hashed
    // into one. Collisions would corrupt a merge, which is why it is checked below.
    this.#doc.clientID = hashClientId(clientId);
    this.#text = this.#doc.getText('t');
  }

  insert(index: number, text: string): void {
    this.#text.insert(index, text);
  }

  delete(index: number, length: number): void {
    this.#text.delete(index, length);
  }

  toString(): string {
    // toJSON rather than toString: Y.Text declares both, and the typed-lint rule cannot
    // tell the inherited Object.toString from the real one.
    return this.#text.toJSON();
  }

  encode(): Uint8Array {
    return Y.encodeStateAsUpdate(this.#doc);
  }

  encodedSize(): number {
    return Y.encodeStateAsUpdate(this.#doc).byteLength;
  }

  merge(state: Uint8Array): void {
    Y.applyUpdate(this.#doc, state);
  }

  stateVector(): Uint8Array {
    return Y.encodeStateVector(this.#doc);
  }

  deltaSince(stateVector: Uint8Array): Uint8Array {
    return Y.encodeStateAsUpdate(this.#doc, stateVector);
  }

  applyDelta(delta: Uint8Array): void {
    Y.applyUpdate(this.#doc, delta);
  }
}

function hashClientId(clientId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < clientId.length; i += 1) {
    hash ^= clientId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export const TANDEM_V0: Subject = {
  name: 'Tandem v0',
  create: (clientId) => new TandemReplica(clientId),
};

export const YJS: Subject = {
  name: 'Yjs',
  create: (clientId) => new YjsReplica(clientId),
};

export const SUBJECTS: readonly Subject[] = [TANDEM_V0, YJS];
