/**
 * Login attempt throttling.
 *
 * Keyed on IP *and* email together. Keying on email alone lets anyone lock a known
 * account out; keying on IP alone lets one address grind through many accounts. The
 * pair limits both without either becoming a denial-of-service tool.
 *
 * In-memory, so each server instance throttles independently. Phase 5 moves the counter
 * to Redis, where the limit becomes global rather than per instance.
 */

const MAX_ATTEMPTS = 8;
const WINDOW_MS = 15 * 60 * 1000;

interface Attempt {
  count: number;
  firstAt: number;
}

export class LoginThrottle {
  readonly #attempts = new Map<string, Attempt>();
  readonly #maxAttempts: number;
  readonly #windowMs: number;

  constructor(maxAttempts = MAX_ATTEMPTS, windowMs = WINDOW_MS) {
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
  }

  /** Records an attempt and says whether it may proceed. */
  allow(key: string, now: number = Date.now()): boolean {
    const existing = this.#attempts.get(key);
    if (existing === undefined || now - existing.firstAt > this.#windowMs) {
      this.#attempts.set(key, { count: 1, firstAt: now });
      return true;
    }
    existing.count += 1;
    return existing.count <= this.#maxAttempts;
  }

  /** Clears the counter after a successful login, so a typo costs nothing later. */
  succeeded(key: string): void {
    this.#attempts.delete(key);
  }

  /** Drops windows that have expired. Called on a timer to bound memory. */
  prune(now: number = Date.now()): number {
    let removed = 0;
    for (const [key, attempt] of this.#attempts) {
      if (now - attempt.firstAt > this.#windowMs) {
        this.#attempts.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return this.#attempts.size;
  }
}
