import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryLoginThrottle, RedisLoginThrottle } from './throttle.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

describe('MemoryLoginThrottle', () => {
  it('lets the first N attempts through and refuses the next', async () => {
    const throttle = new MemoryLoginThrottle(3, 60_000);
    expect(await throttle.allow('k')).toBe(true);
    expect(await throttle.allow('k')).toBe(true);
    expect(await throttle.allow('k')).toBe(true);
    expect(await throttle.allow('k')).toBe(false);
    expect(await throttle.allow('k')).toBe(false);
  });

  it('a success clears the counter', async () => {
    const throttle = new MemoryLoginThrottle(2, 60_000);
    await throttle.allow('k');
    await throttle.allow('k');
    expect(await throttle.allow('k')).toBe(false);
    await throttle.succeeded('k');
    expect(await throttle.allow('k')).toBe(true);
  });

  it('the window rolls forward when it expires', async () => {
    const throttle = new MemoryLoginThrottle(2, 100);
    const t0 = 1_000_000;
    expect(await throttle.allow('k', t0)).toBe(true);
    expect(await throttle.allow('k', t0)).toBe(true);
    expect(await throttle.allow('k', t0)).toBe(false);
    expect(await throttle.allow('k', t0 + 200)).toBe(true);
  });

  it('prune drops keys whose window has passed', () => {
    const throttle = new MemoryLoginThrottle(2, 100);
    const t0 = 1_000_000;
    void throttle.allow('a', t0);
    void throttle.allow('b', t0);
    void throttle.allow('c', t0 + 60);
    expect(throttle.size).toBe(3);
    expect(throttle.prune(t0 + 150)).toBe(2);
    expect(throttle.size).toBe(1);
  });
});

describe('RedisLoginThrottle', () => {
  const clients: Redis[] = [];

  afterEach(async () => {
    for (const client of clients) {
      try {
        // Only clean up keys with our test prefix; other tests in the file
        // don't share this instance. Skip when the client is already down
        // (the "fails open" test closes its own).
        if (client.status === 'ready' || client.status === 'connecting') {
          const keys = await client.keys('test-throttle:*');
          if (keys.length > 0) await client.del(...keys);
          await client.quit();
        }
      } catch {
        // Best-effort — a closed client throws from `keys` before we can
        // check its status.
      }
    }
    clients.length = 0;
  });

  function newThrottle(maxAttempts = 3, windowMs = 60_000): RedisLoginThrottle {
    const client = new Redis(REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: false });
    clients.push(client);
    return new RedisLoginThrottle(client, {
      maxAttempts,
      windowMs,
      keyPrefix: 'test-throttle:',
    });
  }

  it('lets N attempts through and refuses the next, sharing state across handles', async () => {
    const a = newThrottle(3);
    const b = newThrottle(3);
    const key = `shared-${String(Date.now())}`;
    expect(await a.allow(key)).toBe(true);
    expect(await a.allow(key)).toBe(true);
    expect(await b.allow(key)).toBe(true);
    // Any handle beyond the third refuses — the counter is Redis, not the object.
    expect(await b.allow(key)).toBe(false);
    expect(await a.allow(key)).toBe(false);
  });

  it('succeeded clears the counter for that key', async () => {
    const throttle = newThrottle(2);
    const key = `success-${String(Date.now())}`;
    await throttle.allow(key);
    await throttle.allow(key);
    expect(await throttle.allow(key)).toBe(false);
    await throttle.succeeded(key);
    expect(await throttle.allow(key)).toBe(true);
  });

  it('fails open on Redis error rather than locking users out', async () => {
    const client = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
    clients.push(client);
    await client.quit(); // hard shutdown
    const throttle = new RedisLoginThrottle(client, { keyPrefix: 'test-throttle:' });
    expect(await throttle.allow('anything')).toBe(true);
  });
});
