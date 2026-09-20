/**
 * UTF-8 encoding, written by hand.
 *
 * `TextEncoder` would do this in one line, but it is not visible to this package:
 * `packages/crdt` compiles with neither Node nor DOM types, which is what makes the
 * "runs unchanged in the browser and on the server" guarantee something the compiler
 * checks rather than something we promise. Fifty lines of well-understood bit
 * manipulation is a fair price for keeping that guarantee airtight.
 *
 * Correctness is not taken on trust: `utf8.test.ts` checks this against the platform
 * `TextEncoder` over thousands of generated strings.
 */

const MAX_ASCII = 0x7f;
const MAX_TWO_BYTE = 0x7ff;
const MAX_THREE_BYTE = 0xffff;

/**
 * Encodes a string to UTF-8.
 *
 * @throws if `text` is not well-formed UTF-16 (contains an unpaired surrogate).
 *   Callers hand us `JSON.stringify` output, which escapes lone surrogates rather than
 *   emitting them, so this can only fire if something upstream is broken — and a loud
 *   failure beats writing a replacement character into a user's document.
 */
export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];

  for (let i = 0; i < text.length; i += 1) {
    let codePoint = text.charCodeAt(i);

    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      const high = codePoint;
      const low = i + 1 < text.length ? text.charCodeAt(i + 1) : Number.NaN;
      const isPair = high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
      if (!isPair) {
        throw new Error(`Unpaired surrogate at index ${String(i)}: cannot encode as UTF-8`);
      }
      codePoint = (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
      i += 1;
    }

    if (codePoint <= MAX_ASCII) {
      bytes.push(codePoint);
    } else if (codePoint <= MAX_TWO_BYTE) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= MAX_THREE_BYTE) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }

  return Uint8Array.from(bytes);
}

/**
 * Decodes UTF-8 bytes back to a string.
 *
 * @throws on any malformed input: truncated sequences, stray continuation bytes,
 *   overlong encodings and out-of-range code points. A snapshot that does not decode
 *   cleanly is a corrupt snapshot, and pretending otherwise would hide the corruption.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  const chars: string[] = [];
  let i = 0;

  while (i < bytes.length) {
    const first = bytes[i]!;
    let codePoint: number;
    let length: number;
    let lowerBound: number;

    if (first <= MAX_ASCII) {
      codePoint = first;
      length = 1;
      lowerBound = 0;
    } else if ((first & 0xe0) === 0xc0) {
      codePoint = first & 0x1f;
      length = 2;
      lowerBound = MAX_ASCII + 1;
    } else if ((first & 0xf0) === 0xe0) {
      codePoint = first & 0x0f;
      length = 3;
      lowerBound = MAX_TWO_BYTE + 1;
    } else if ((first & 0xf8) === 0xf0) {
      codePoint = first & 0x07;
      length = 4;
      lowerBound = MAX_THREE_BYTE + 1;
    } else {
      throw new Error(`Invalid UTF-8: unexpected byte 0x${first.toString(16)} at ${String(i)}`);
    }

    if (i + length > bytes.length) {
      throw new Error(`Invalid UTF-8: truncated sequence at ${String(i)}`);
    }

    for (let k = 1; k < length; k += 1) {
      const continuation = bytes[i + k]!;
      if ((continuation & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8: bad continuation byte at ${String(i + k)}`);
      }
      codePoint = (codePoint << 6) | (continuation & 0x3f);
    }

    // An overlong encoding spells a small code point with more bytes than needed. It
    // decodes to something harmless-looking, which is exactly what makes it a classic
    // way to smuggle characters past a validator, so it is rejected here.
    if (codePoint < lowerBound) {
      throw new Error(`Invalid UTF-8: overlong encoding at ${String(i)}`);
    }
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error(`Invalid UTF-8: code point out of range at ${String(i)}`);
    }

    chars.push(String.fromCodePoint(codePoint));
    i += length;
  }

  return chars.join('');
}
