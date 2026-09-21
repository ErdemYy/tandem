import { argon2id } from '@noble/hashes/argon2.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing with argon2id.
 *
 * `@noble/hashes` is a pure-JavaScript, audited implementation. The usual alternatives
 * (`argon2`, `@node-rs/argon2`) are native modules, which means a compiler or a
 * prebuilt binary on every platform the server is built for — including the Docker
 * image in Phase 5. The cost is speed, and the parameters below account for it.
 *
 * The encoded form is the standard PHC string, so the parameters travel with the hash
 * and can be raised later without invalidating existing passwords.
 */

/**
 * OWASP's minimum recommendation for argon2id is 19 MiB with t=2, p=1. This takes
 * roughly 50–100 ms in pure JavaScript, which is a deliberate trade: slow enough to
 * make offline cracking expensive, fast enough that a login is not a visible pause.
 * Raising `t` is the cheapest way to strengthen it later.
 */
const PARAMS = { m: 19_456, t: 2, p: 1 } as const;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

function toBase64(bytes: Uint8Array): string {
  // PHC strings use unpadded base64.
  return Buffer.from(bytes).toString('base64').replace(/=+$/, '');
}

function fromBase64(value: string): Buffer {
  return Buffer.from(value, 'base64');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES);
  const hash = argon2id(password, salt, { ...PARAMS, dkLen: HASH_BYTES });
  const { m, t, p } = PARAMS;
  return `$argon2id$v=19$m=${String(m)},t=${String(t)},p=${String(p)}$${toBase64(salt)}$${toBase64(hash)}`;
}

/**
 * Checks a password against an encoded hash.
 *
 * Returns false rather than throwing on a malformed hash: a corrupted row must fail the
 * login, not take the process down.
 */
export function verifyPassword(password: string, encoded: string): boolean {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(encoded);
  if (match === null) return false;

  const [, m, t, p, saltPart, hashPart] = match;
  if (m === undefined || t === undefined || p === undefined) return false;
  if (saltPart === undefined || hashPart === undefined) return false;

  try {
    const expected = fromBase64(hashPart);
    const actual = Buffer.from(
      argon2id(password, fromBase64(saltPart), {
        m: Number.parseInt(m, 10),
        t: Number.parseInt(t, 10),
        p: Number.parseInt(p, 10),
        dkLen: expected.length,
      }),
    );
    // Constant time: a length-dependent or short-circuiting comparison leaks how much
    // of the hash a guess got right.
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/**
 * Hashes a throwaway password.
 *
 * Called when a login names an address that does not exist, so that "no such user" and
 * "wrong password" take the same time. Without it, response timing is a free user
 * enumeration oracle.
 */
export function wastePasswordTime(): void {
  argon2id('timing-equalisation', randomBytes(SALT_BYTES), { ...PARAMS, dkLen: HASH_BYTES });
}
