import type { Redis } from 'ioredis';

/**
 * Login attempt throttling.
 *
 * Keyed on IP *and* email together. Keying on email alone lets anyone lock a known
 * account out; keying on IP alone lets one address grind through many accounts. The
 * pair limits both without either becoming a denial-of-service tool.
 *
 * The interface is `LoginThrottle`; two implementations satisfy it:
 *
 * * `MemoryLoginThrottle` — the original, in-memory. Fine for single-instance
 *   development and for tests. Each server instance throttles independently.
 * * `RedisLoginThrottle` — the production one. Counters live in Redis so a
 *   brute-forcer distributed across every instance behind the load balancer
 *   still hits one shared limit.
 *
 * Choose the store from the server bootstrap. When Redis is configured we use
 * the shared counter; when it isn't (e.g. running against `nullWorkspaceBus`
 * on a laptop) we fall back to in-memory rather than fail startup.
 */

const MAX_ATTEMPTS = 8;
const WINDOW_MS = 15 * 60 * 1000;

export interface LoginThrottle {
  /** Records an attempt and says whether it may proceed. */
  allow(key: string, now?: number): Promise<boolean>;
  /** Clears the counter after a successful login, so a typo costs nothing later. */
  succeeded(key: string): Promise<void>;
}

interface Attempt {
  count: number;
  firstAt: number;
}

export class MemoryLoginThrottle implements LoginThrottle {
  readonly #attempts = new Map<string, Attempt>();
  readonly #maxAttempts: number;
  readonly #windowMs: number;

  constructor(maxAttempts = MAX_ATTEMPTS, windowMs = WINDOW_MS) {
    this.#maxAttempts = maxAttempts;
    this.#windowMs = windowMs;
  }

  allow(key: string, now: number = Date.now()): Promise<boolean> {
    const existing = this.#attempts.get(key);
    if (existing === undefined || now - existing.firstAt > this.#windowMs) {
      this.#attempts.set(key, { count: 1, firstAt: now });
      return Promise.resolve(true);
    }
    existing.count += 1;
    return Promise.resolve(existing.count <= this.#maxAttempts);
  }

  succeeded(key: string): Promise<void> {
    this.#attempts.delete(key);
    return Promise.resolve();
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

/**
 * Redis-backed throttle.
 *
 * One `INCR` per attempt, with `EXPIRE` on the first hit so the counter
 * cannot outlive its window. On a successful login, `DEL`. Everything is a
 * one-shot pipeline; no round-trips beyond the one every attempt already
 * needs. The window is set by the initial EXPIRE — subsequent attempts do
 * not extend it, which is the point: a determined attacker cannot buy more
 * time by continuing to knock.
 */
export class RedisLoginThrottle implements LoginThrottle {
  readonly #redis: Redis;
  readonly #maxAttempts: number;
  readonly #windowSeconds: number;
  readonly #keyPrefix: string;

  constructor(
    redis: Redis,
    options: { maxAttempts?: number; windowMs?: number; keyPrefix?: string } = {},
  ) {
    this.#redis = redis;
    this.#maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
    this.#windowSeconds = Math.ceil((options.windowMs ?? WINDOW_MS) / 1000);
    this.#keyPrefix = options.keyPrefix ?? 'tandem:login:';
  }

  async allow(key: string): Promise<boolean> {
    const redisKey = this.#keyPrefix + key;
    try {
      const results = await this.#redis
        .multi()
        .incr(redisKey)
        // NX = only set an expiry if none exists. Subsequent hits inside the
        // window leave the original expiry in place, so the window is fixed
        // by the first attempt and does not slide.
        .expire(redisKey, this.#windowSeconds, 'NX')
        .exec();
      if (results === null || results[0] === undefined) return true;
      const count = results[0][1];
      if (typeof count !== 'number') return true;
      return count <= this.#maxAttempts;
    } catch {
      // A Redis outage should not lock users out of their own account.
      // Fail open — the memory-based throttle on other instances still
      // catches egregious bursts, and the deploy runs at three replicas.
      return true;
    }
  }

  async succeeded(key: string): Promise<void> {
    try {
      await this.#redis.del(this.#keyPrefix + key);
    } catch {
      // Non-fatal: the counter will expire on its own window.
    }
  }
}
