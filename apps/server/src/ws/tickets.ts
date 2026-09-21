import { randomBytes } from 'node:crypto';

import type { Redis } from 'ioredis';

import type { Role } from '../db/schema.js';

/**
 * Short-lived, single-use WebSocket tickets.
 *
 * A browser cannot set headers on a WebSocket handshake, so the usual `Authorization`
 * header is not available. The cookie *is* sent — but relying on it alone would mean
 * any site could open a socket to us with the user's ambient credentials, which is
 * cross-site request forgery with a long-lived channel attached.
 *
 * So the client asks for a ticket over ordinary HTTP, where the CSRF origin check
 * applies, and presents it in the WebSocket URL. A ticket is valid once, for thirty
 * seconds, for one document.
 */

const TICKET_TTL_MS = 30_000;
const TICKET_BYTES = 32;
const KEY_PREFIX = 'tandem:ticket:';

export interface Ticket {
  readonly userId: string;
  readonly documentId: string;
  readonly role: Role;
}

export interface TicketStore {
  readonly issue: (ticket: Ticket) => Promise<string>;
  /** Redeems a ticket, consuming it. Returns null if it is unknown or expired. */
  readonly redeem: (token: string) => Promise<Ticket | null>;
  readonly close: () => Promise<void>;
}

function newToken(): string {
  return randomBytes(TICKET_BYTES).toString('base64url');
}

interface StoredTicket extends Ticket {
  readonly expiresAt: number;
}

/**
 * Tickets held in this process.
 *
 * Correct for a single server, and for tests. With more than one instance behind a load
 * balancer it is not: the socket can land on a different server from the one that
 * issued the ticket, and every such connection would be refused.
 */
export class MemoryTicketStore implements TicketStore {
  readonly #tickets = new Map<string, StoredTicket>();
  readonly #ttlMs: number;

  constructor(ttlMs: number = TICKET_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  issue(ticket: Ticket, now: number = Date.now()): Promise<string> {
    const token = newToken();
    this.#tickets.set(token, { ...ticket, expiresAt: now + this.#ttlMs });
    return Promise.resolve(token);
  }

  redeem(token: string, now: number = Date.now()): Promise<Ticket | null> {
    const found = this.#tickets.get(token);
    // Deleted before the expiry check: a redeemed-but-expired ticket is still spent, so
    // a caller cannot retry the same token hoping for a different answer.
    this.#tickets.delete(token);
    if (found === undefined || found.expiresAt <= now) return Promise.resolve(null);
    return Promise.resolve({
      userId: found.userId,
      documentId: found.documentId,
      role: found.role,
    });
  }

  /** Drops expired tickets. Called on a timer so an unredeemed ticket is not a leak. */
  prune(now: number = Date.now()): number {
    let removed = 0;
    for (const [token, ticket] of this.#tickets) {
      if (ticket.expiresAt <= now) {
        this.#tickets.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return this.#tickets.size;
  }

  close(): Promise<void> {
    this.#tickets.clear();
    return Promise.resolve();
  }
}

/**
 * Tickets held in Redis, so any instance can redeem one any instance issued.
 *
 * Expiry is Redis's own TTL rather than a timestamp we compare, and redemption is
 * `GETDEL` — one round trip that reads and deletes atomically. Reading and then
 * deleting would let two connections racing the same token both be admitted, which is
 * precisely what "single use" is supposed to prevent.
 */
export class RedisTicketStore implements TicketStore {
  readonly #redis: Redis;
  readonly #ttlMs: number;
  readonly #onError: (error: unknown) => void;

  constructor(redis: Redis, options: { ttlMs?: number; onError?: (error: unknown) => void } = {}) {
    this.#redis = redis;
    this.#ttlMs = options.ttlMs ?? TICKET_TTL_MS;
    this.#onError = options.onError ?? ((): void => undefined);
  }

  async issue(ticket: Ticket): Promise<string> {
    const token = newToken();
    await this.#redis.set(`${KEY_PREFIX}${token}`, JSON.stringify(ticket), 'PX', this.#ttlMs);
    return token;
  }

  async redeem(token: string): Promise<Ticket | null> {
    try {
      const payload = await this.#redis.getdel(`${KEY_PREFIX}${token}`);
      if (payload === null) return null;
      return JSON.parse(payload) as Ticket;
    } catch (error) {
      // Redis being unreachable must not admit a connection that cannot be verified.
      this.#onError(error);
      return null;
    }
  }

  async close(): Promise<void> {
    await this.#redis.quit();
  }
}
