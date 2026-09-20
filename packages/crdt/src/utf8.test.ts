import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { decodeUtf8, encodeUtf8 } from './utf8.js';

/**
 * A string that is guaranteed to be well-formed UTF-16: every surrogate appears as
 * part of a pair. Built from code points rather than filtered after the fact, so the
 * generator cannot waste runs on inputs it would reject.
 */
const wellFormedString = fc
  .array(
    fc
      .integer({ min: 0, max: 0x10ffff })
      .filter((cp) => cp < 0xd800 || cp > 0xdfff)
      .map((cp) => String.fromCodePoint(cp)),
    { maxLength: 64 },
  )
  .map((chars) => chars.join(''));

describe('utf8', () => {
  it('encodes each UTF-8 length class', () => {
    // 1 byte, 2 bytes, 3 bytes, 4 bytes (surrogate pair).
    expect([...encodeUtf8('A')]).toEqual([0x41]);
    expect([...encodeUtf8('é')]).toEqual([0xc3, 0xa9]);
    expect([...encodeUtf8('€')]).toEqual([0xe2, 0x82, 0xac]);
    expect([...encodeUtf8('😀')]).toEqual([0xf0, 0x9f, 0x98, 0x80]);
  });

  it('encodes the empty string to zero bytes', () => {
    expect(encodeUtf8('')).toEqual(new Uint8Array(0));
    expect(decodeUtf8(new Uint8Array(0))).toBe('');
  });

  it('agrees with the platform TextEncoder', () => {
    // The package cannot use TextEncoder itself — it has to typecheck with neither
    // Node nor DOM types available — but the test can, and it makes a far better
    // oracle than a table of hand-written expectations.
    const platform = new TextEncoder();
    fc.assert(
      fc.property(wellFormedString, (text) => {
        expect([...encodeUtf8(text)]).toEqual([...platform.encode(text)]);
      }),
      { numRuns: 2000 },
    );
  });

  it('round-trips any well-formed string', () => {
    fc.assert(
      fc.property(wellFormedString, (text) => {
        expect(decodeUtf8(encodeUtf8(text))).toBe(text);
      }),
      { numRuns: 2000 },
    );
  });

  it('rejects a lone surrogate instead of silently corrupting it', () => {
    // Callers only ever hand us JSON.stringify output, which escapes lone surrogates.
    // If one reaches here something upstream is wrong and should say so loudly.
    expect(() => encodeUtf8('\ud800')).toThrow(/surrogate/i);
    expect(() => encodeUtf8('\udc00x')).toThrow(/surrogate/i);
    expect(() => encodeUtf8('a\ud800\ud800b')).toThrow(/surrogate/i);
  });

  it('rejects truncated and malformed byte sequences', () => {
    expect(() => decodeUtf8(new Uint8Array([0xe2, 0x82]))).toThrow(/utf-8/i);
    expect(() => decodeUtf8(new Uint8Array([0x80]))).toThrow(/utf-8/i);
    expect(() => decodeUtf8(new Uint8Array([0xc3, 0x28]))).toThrow(/utf-8/i);
  });
});
