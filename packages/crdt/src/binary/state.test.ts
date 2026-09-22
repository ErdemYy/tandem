import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { Doc } from '../reference/doc.js';
import { fuzzRuns } from '../reference/doc.testkit.js';
import { decodeWtf8, encodeWtf8, Reader, Writer } from './codec.js';
import {
  decodeAnyState,
  decodeBinaryState,
  encodeBinaryState,
  encodeJsonState,
  STATE_FORMAT_BINARY,
  STATE_FORMAT_COLLECTED,
} from './state.js';

/**
 * The binary snapshot format.
 *
 * What has to hold: anything encoded comes back identical, a document rebuilt from a
 * snapshot is the document that was saved, and snapshots written by the previous release
 * are still readable. The last one is the reason the version byte exists, and the reason
 * it is tested against bytes rather than against a round trip.
 */

describe('varints', () => {
  it('round-trips the boundaries', () => {
    const values = [0, 1, 127, 128, 129, 16383, 16384, 1_000_000, Number.MAX_SAFE_INTEGER];
    const writer = new Writer();
    for (const value of values) writer.varint(value);

    const reader = new Reader(writer.finish());
    for (const value of values) expect(reader.varint()).toBe(value);
    expect(reader.done).toBe(true);
  });

  it('round-trips signed values, small ones staying small', () => {
    const writer = new Writer();
    for (const value of [0, -1, 1, -64, 63, -1000, 1000]) writer.signed(value);
    const bytes = writer.finish();

    const reader = new Reader(bytes);
    for (const value of [0, -1, 1, -64, 63, -1000, 1000]) expect(reader.signed()).toBe(value);

    // Zigzag is the point: -1 must not cost as much as a large positive number.
    const one = new Writer();
    one.signed(-1);
    expect(one.finish()).toHaveLength(1);
  });

  it('rejects a truncated varint rather than returning a plausible number', () => {
    expect(() => new Reader(Uint8Array.from([0x80])).varint()).toThrow(/truncated/);
  });

  it('refuses to write a negative or fractional varint', () => {
    expect(() => new Writer().varint(-1)).toThrow(RangeError);
    expect(() => new Writer().varint(1.5)).toThrow(RangeError);
  });
});

describe('WTF-8', () => {
  it('matches the platform encoder for well-formed text', () => {
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(fc.string(), (text) => {
        // fast-check can generate lone surrogates; those are the next test's business.
        if (/[\uD800-\uDFFF]/.test(text) && text !== decodeWtf8(encodeWtf8(text))) return;
        expect([...encodeWtf8(text)]).toEqual([...encoder.encode(text)]);
      }),
      { numRuns: fuzzRuns(500) },
    );
  });

  it('carries an unpaired surrogate through unchanged', () => {
    // The case the JSON format never had to face, because JSON.stringify escapes it.
    // A document can hold one: a surrogate pair is two elements, and a concurrent insert
    // can land between them.
    for (const text of ['\uD83D', '\uDE00', 'a\uD83Db', '\uD83D\uD83D', '\uDE00\uD83D']) {
      expect(decodeWtf8(encodeWtf8(text))).toBe(text);
    }
  });

  it('keeps a valid surrogate pair as one code point', () => {
    const pair = '😀';
    expect(encodeWtf8(pair)).toHaveLength(4);
    expect(decodeWtf8(encodeWtf8(pair))).toBe(pair);
  });

  it('round-trips arbitrary code unit sequences', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 40 }), (units) => {
        const text = String.fromCharCode(...units);
        expect(decodeWtf8(encodeWtf8(text))).toBe(text);
      }),
      { numRuns: fuzzRuns(500) },
    );
  });

  it('rejects bytes that are not WTF-8 at all', () => {
    expect(() => decodeWtf8(Uint8Array.from([0xff]))).toThrow(/lead byte/);
    expect(() => decodeWtf8(Uint8Array.from([0xc2]))).toThrow(/continuation/);
  });
});

describe('the binary snapshot format', () => {
  it('starts with its version byte', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello');
    // Written as format 2 now, which carries the collected ranges as well. Format 1 is
    // still read — the constant stays exported for exactly that reason.
    expect(encodeBinaryState(doc.updateSince({}))[0]).toBe(STATE_FORMAT_COLLECTED);
    expect(STATE_FORMAT_BINARY).toBe(1);
  });

  it('round-trips a document', () => {
    const doc = new Doc('A');
    doc.insert(0, 'hello world');
    doc.delete(5, 1);

    const decoded = decodeBinaryState(encodeBinaryState(doc.updateSince({})));
    const rebuilt = new Doc('B');
    rebuilt.applyUpdate(decoded);

    expect(rebuilt.toString()).toBe(doc.toString());
    expect(rebuilt.versionVector()).toEqual(doc.versionVector());
  });

  it('round-trips a document several replicas wrote', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            replica: fc.nat({ max: 2 }),
            at: fc.nat({ max: 20 }),
            text: fc.string({ minLength: 1, maxLength: 5 }),
            remove: fc.boolean(),
          }),
          { maxLength: 30 },
        ),
        (operations) => {
          const docs = [new Doc('A'), new Doc('B'), new Doc('C')];
          const log: ReturnType<Doc['insert']>[] = [];

          for (const operation of operations) {
            const doc = docs[operation.replica % docs.length]!;
            for (const update of log) doc.applyUpdate(update);
            if (operation.remove && doc.length > 0) {
              const at = Math.min(operation.at, doc.length - 1);
              log.push(doc.delete(at, 1));
            } else {
              log.push(doc.insert(Math.min(operation.at, doc.length), operation.text));
            }
          }
          const source = docs[0]!;
          for (const update of log) source.applyUpdate(update);

          const rebuilt = new Doc('Z');
          rebuilt.applyUpdate(decodeBinaryState(encodeBinaryState(source.updateSince({}))));

          expect(rebuilt.toString()).toBe(source.toString());
          expect(rebuilt.versionVector()).toEqual(source.versionVector());
        },
      ),
      { numRuns: fuzzRuns(300) },
    );
  });

  it('is several times smaller than the JSON it replaces', () => {
    // The saving is per operation, so the workload has to contain operations rather than
    // one long run. Typing at the front produces a fresh block every time, because each
    // insert originates at the start of the document rather than at the character before
    // it — which is also why appending, the case that coalesces into a single insert,
    // would show almost no difference at all. On the real traces this ratio is about 5.
    const doc = new Doc('replica-01');
    for (let i = 0; i < 400; i += 1) doc.insert(0, 'word ');
    doc.delete(10, 50);

    const update = doc.updateSince({});
    expect(update.inserts.length).toBeGreaterThan(100);

    const binary = encodeBinaryState(update).byteLength;
    const json = encodeJsonState(update).byteLength;

    expect(binary).toBeLessThan(json / 3);
  });
});

describe('reading either format', () => {
  it('still reads a JSON snapshot', () => {
    const doc = new Doc('A');
    doc.insert(0, 'written by the previous release');
    doc.delete(0, 8);

    const rebuilt = new Doc('B');
    rebuilt.applyUpdate(decodeAnyState(encodeJsonState(doc.updateSince({}))));

    expect(rebuilt.toString()).toBe(doc.toString());
  });

  it('reads a binary snapshot', () => {
    const doc = new Doc('A');
    doc.insert(0, 'written by this release');

    const rebuilt = new Doc('B');
    rebuilt.applyUpdate(decodeAnyState(encodeBinaryState(doc.updateSince({}))));

    expect(rebuilt.toString()).toBe(doc.toString());
  });

  it('tells the two apart by their first byte', () => {
    const doc = new Doc('A');
    doc.insert(0, 'x');
    const update = doc.updateSince({});

    expect(encodeJsonState(update)[0]).toBe(0x7b);
    expect(encodeBinaryState(update)[0]).toBe(STATE_FORMAT_COLLECTED);
  });

  it('still reads a format 1 snapshot, which has no collected section', () => {
    // Format 2 appends the collected ranges and nothing else, so a format 1 buffer is
    // this one with the trailing empty section removed and the version byte rewound.
    // Built that way rather than from a checked-in fixture because the fixture would
    // stop being a format 1 snapshot the moment the earlier sections changed.
    const doc = new Doc('A');
    doc.insert(0, 'written before collection existed');
    doc.delete(0, 8);

    const current = encodeBinaryState(doc.updateSince({}));
    expect(current[current.length - 1]).toBe(0); // the empty collected count
    const asFormatOne = current.slice(0, current.length - 1);
    asFormatOne[0] = STATE_FORMAT_BINARY;

    const decoded = decodeAnyState(asFormatOne);
    expect(decoded.collected).toEqual([]);

    const rebuilt = new Doc('B');
    rebuilt.applyUpdate(decoded);
    expect(rebuilt.toString()).toBe(doc.toString());
  });

  it('refuses anything it does not recognise', () => {
    expect(() => decodeAnyState(Uint8Array.from([]))).toThrow(/no data/);
    expect(() => decodeAnyState(Uint8Array.from([0x99]))).toThrow(/Unsupported snapshot format/);
  });

  it('refuses a JSON snapshot claiming a version it is not', () => {
    const bytes = new TextEncoder().encode('{"v":99,"inserts":[],"deletes":[]}');
    expect(() => decodeAnyState(bytes)).toThrow(/Unsupported snapshot format version 99/);
  });
});
