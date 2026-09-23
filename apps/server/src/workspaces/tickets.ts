import { randomBytes } from 'node:crypto';

import type { Redis } from 'ioredis';

import type { Role } from '../db/schema.js';

/**
 * Short-lived, single-use WebSocket tickets scoped to a workspace (ADR-0017).
 *
 * The v1 tickets in `ws/tickets.ts` are keyed on `documentId`; v2 is keyed on
 * `workspaceId`. The parallel implementation is deliberate: the ticket store is
 * a small, contained surface and the two id kinds are enforced at parse time,
 * so trying to share a single generic store would only introduce a way for one
 * side to accept the other's tickets.
 *
 * Same discipline as the v1 side — the ticket is 32 bytes of random, held for
 * 30 seconds, redeemed atomically (`GETDEL` on Redis) so the same token cannot
 * be admitted twice by racing connections.
 */

const TICKET_TTL_MS = 30_000;
const TICKET_BYTES = 32;
const KEY_PREFIX = 'tandem:ws-ticket:';

export interface WorkspaceTicket {
  readonly userId: string;
  readonly workspaceId: string;
  readonly role: Role;
}

export interface WorkspaceTicketStore {
  readonly issue: (ticket: WorkspaceTicket) => Promise<string>;
  readonly redeem: (token: string) => Promise<WorkspaceTicket | null>;
  readonly close: () => Promise<void>;
}

function newToken(): string {
  return randomBytes(TICKET_BYTES).toString('base64url');
}

interface StoredTicket extends WorkspaceTicket {
  readonly expiresAt: number;
}

/** In-process store. Correct for single-instance deployments and for tests. */
export class MemoryWorkspaceTicketStore implements WorkspaceTicketStore {
  readonly #tickets = new Map<string, StoredTicket>();
  readonly #ttlMs: number;

  constructor(ttlMs: number = TICKET_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  issue(ticket: WorkspaceTicket, now: number = Date.now()): Promise<string> {
    const token = newToken();
    this.#tickets.set(token, { ...ticket, expiresAt: now + this.#ttlMs });
    return Promise.resolve(token);
  }

  redeem(token: string, now: number = Date.now()): Promise<WorkspaceTicket | null> {
    const found = this.#tickets.get(token);
    // Delete before the expiry check: a redeemed-but-expired ticket is still
    // spent, so a caller cannot retry the same token hoping for a different
    // answer on a clock edge.
    this.#tickets.delete(token);
    if (found === undefined || found.expiresAt <= now) return Promise.resolve(null);
    return Promise.resolve({
      userId: found.userId,
      workspaceId: found.workspaceId,
      role: found.role,
    });
  }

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

/** Redis-backed store so any instance can redeem any instance's ticket. */
export class RedisWorkspaceTicketStore implements WorkspaceTicketStore {
  readonly #redis: Redis;
  readonly #ttlMs: number;
  readonly #onError: (error: unknown) => void;

  constructor(redis: Redis, options: { ttlMs?: number; onError?: (error: unknown) => void } = {}) {
    this.#redis = redis;
    this.#ttlMs = options.ttlMs ?? TICKET_TTL_MS;
    this.#onError = options.onError ?? ((): void => undefined);
  }

  async issue(ticket: WorkspaceTicket): Promise<string> {
    const token = newToken();
    await this.#redis.set(`${KEY_PREFIX}${token}`, JSON.stringify(ticket), 'PX', this.#ttlMs);
    return token;
  }

  async redeem(token: string): Promise<WorkspaceTicket | null> {
    try {
      // GETDEL is one round trip that reads and deletes atomically. GET then DEL
      // would let two connections racing the same token both be admitted —
      // exactly the failure "single use" is meant to prevent.
      const payload = await this.#redis.getdel(`${KEY_PREFIX}${token}`);
      if (payload === null) return null;
      return JSON.parse(payload) as WorkspaceTicket;
    } catch (error) {
      // Redis being unreachable must not admit an unverifiable connection.
      this.#onError(error);
      return null;
    }
  }

  async close(): Promise<void> {
    await this.#redis.quit();
  }
}
