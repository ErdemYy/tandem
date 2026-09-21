/**
 * The primitives the binary snapshot format is built from.
 *
 * Two things live here. LEB128 variable-length integers, because almost every number in
 * a snapshot is small — a client index, a run length, a delta between two sequence
 * numbers — and spending eight bytes on each of them is most of why the JSON format is
 * large. And WTF-8, which is UTF-8 with one concession.
 *
 * That concession matters. A document holds one element per UTF-16 code unit, so a
 * surrogate pair is two elements and a concurrent insert can land between them. A block
 * can therefore genuinely contain an unpaired surrogate, which is not representable in
 * UTF-8 at all — `encodeUtf8` throws on it, deliberately. The JSON format sidesteps this
 * because `JSON.stringify` escapes such a code unit as `\uD83D` before it ever reaches
 * the encoder. A binary format writing the string directly has no such escape hatch, so
 * it encodes surrogate code points in their three-byte form and reads them back
 * unchanged. That is precisely the definition of WTF-8.
 *
 * No platform APIs, no dependencies: this package compiles with neither Node nor DOM
 * types, and that is enforced rather than promised.
 */

export class Writer {
  #bytes: number[] = [];

  /** LEB128: seven bits per byte, high bit set while more follow. */
  varint(value: number): void {
    if (!Number.isInteger(value) || value < 0) {
      throw new RangeError(`varint expects a non-negative integer, got ${String(value)}`);
    }
    let remaining = value;
    while (remaining >= 0x80) {
      this.#bytes.push((remaining & 0x7f) | 0x80);
      remaining = Math.floor(remaining / 128);
    }
    this.#bytes.push(remaining);
  }

  /**
   * Zigzag then varint, so small negative numbers stay small.
   *
   * Lamport deltas are usually +1 but can be negative when a snapshot's document order
   * does not follow its timestamp order, which happens wherever two replicas interleaved.
   */
  signed(value: number): void {
    if (!Number.isInteger(value)) {
      throw new RangeError(`signed expects an integer, got ${String(value)}`);
    }
    this.varint(value < 0 ? -2 * value - 1 : 2 * value);
  }

  byte(value: number): void {
    this.#bytes.push(value & 0xff);
  }

  /** A length-prefixed WTF-8 string. */
  string(text: string): void {
    const encoded = encodeWtf8(text);
    this.varint(encoded.length);
    for (const byte of encoded) this.#bytes.push(byte);
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
}

export class Reader {
  readonly #bytes: Uint8Array;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.#at >= this.#bytes.length;
  }

  varint(): number {
    let result = 0;
    let shift = 1;
    for (;;) {
      if (this.#at >= this.#bytes.length) throw new Error('truncated varint');
      const byte = this.#bytes[this.#at]!;
      this.#at += 1;
      result += (byte & 0x7f) * shift;
      if ((byte & 0x80) === 0) break;
      shift *= 128;
      if (shift > Number.MAX_SAFE_INTEGER) throw new Error('varint is too large');
    }
    return result;
  }

  signed(): number {
    const raw = this.varint();
    return raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2;
  }

  byte(): number {
    if (this.#at >= this.#bytes.length) throw new Error('truncated: expected a byte');
    const value = this.#bytes[this.#at]!;
    this.#at += 1;
    return value;
  }

  string(): string {
    const length = this.varint();
    if (this.#at + length > this.#bytes.length) throw new Error('truncated string');
    const slice = this.#bytes.subarray(this.#at, this.#at + length);
    this.#at += length;
    return decodeWtf8(slice);
  }
}

const MAX_ASCII = 0x7f;
const MAX_TWO_BYTE = 0x7ff;

/**
 * WTF-8: UTF-8, except that an unpaired surrogate is encoded rather than rejected.
 *
 * A well-formed pair is encoded as the single four-byte sequence UTF-8 requires, so any
 * string that *is* valid UTF-16 encodes to exactly the bytes `encodeUtf8` would produce.
 * Only the otherwise-unrepresentable case differs.
 */
export function encodeWtf8(text: string): Uint8Array {
  const bytes: number[] = [];

  for (let i = 0; i < text.length; i += 1) {
    let codePoint = text.charCodeAt(i);

    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const low = i + 1 < text.length ? text.charCodeAt(i + 1) : Number.NaN;
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = (codePoint - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }

    if (codePoint <= MAX_ASCII) {
      bytes.push(codePoint);
    } else if (codePoint <= MAX_TWO_BYTE) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      // Unpaired surrogates land here, in their three-byte form. Valid UTF-8 forbids it;
      // WTF-8 is exactly this exception.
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

export function decodeWtf8(bytes: Uint8Array): string {
  let text = '';

  for (let i = 0; i < bytes.length; i += 1) {
    const first = bytes[i]!;
    let codePoint: number;

    if (first <= MAX_ASCII) {
      codePoint = first;
    } else if ((first & 0xe0) === 0xc0) {
      codePoint = ((first & 0x1f) << 6) | continuation(bytes, i + 1);
      i += 1;
    } else if ((first & 0xf0) === 0xe0) {
      codePoint =
        ((first & 0x0f) << 12) | (continuation(bytes, i + 1) << 6) | continuation(bytes, i + 2);
      i += 2;
    } else if ((first & 0xf8) === 0xf0) {
      codePoint =
        ((first & 0x07) << 18) |
        (continuation(bytes, i + 1) << 12) |
        (continuation(bytes, i + 2) << 6) |
        continuation(bytes, i + 3);
      i += 3;
    } else {
      throw new Error(`Invalid WTF-8 lead byte 0x${first.toString(16)} at ${String(i)}`);
    }

    if (codePoint > 0x10ffff) {
      throw new Error(`Invalid code point ${String(codePoint)} at ${String(i)}`);
    }

    if (codePoint > 0xffff) {
      const offset = codePoint - 0x10000;
      text += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    } else {
      // Includes surrogate code points, which come back as the lone code units they were.
      text += String.fromCharCode(codePoint);
    }
  }

  return text;
}

function continuation(bytes: Uint8Array, at: number): number {
  const byte = bytes[at];
  if (byte === undefined || (byte & 0xc0) !== 0x80) {
    throw new Error(`Expected a continuation byte at ${String(at)}`);
  }
  return byte & 0x3f;
}
