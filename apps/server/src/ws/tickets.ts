import { randomBytes, timingSafeEqual } from 'node:crypto';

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
 *
 * Kept in memory: a ticket outlives its usefulness in seconds, and putting it in
 * Postgres would add a write to every page load. Phase 5 moves it to Redis so a ticket
 * issued by one instance can be redeemed at another.
 */

const TICKET_TTL_MS = 30_000;
const TICKET_BYTES = 32;

export interface Ticket {
  readonly userId: string;
  readonly documentId: string;
  readonly role: Role;
}

interface StoredTicket extends Ticket {
  readonly expiresAt: number;
}

export class TicketStore {
  readonly #tickets = new Map<string, StoredTicket>();
  readonly #ttlMs: number;

  constructor(ttlMs: number = TICKET_TTL_MS) {
    this.#ttlMs = ttlMs;
  }

  issue(ticket: Ticket, now: number = Date.now()): string {
    const token = randomBytes(TICKET_BYTES).toString('base64url');
    this.#tickets.set(token, { ...ticket, expiresAt: now + this.#ttlMs });
    return token;
  }

  /**
   * Redeems a ticket, consuming it.
   *
   * Single use: a ticket that survived its first redemption could be replayed from a
   * proxy log or a browser history entry.
   */
  redeem(token: string, now: number = Date.now()): Ticket | null {
    const found = this.#tickets.get(token);
    // Delete before checking expiry: a redeemed-but-expired ticket is still spent, so a
    // caller cannot retry the same token hoping to catch a different answer.
    this.#tickets.delete(token);
    if (found === undefined || found.expiresAt <= now) return null;

    return { userId: found.userId, documentId: found.documentId, role: found.role };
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
}

/** Constant-time string comparison, for places where the compared value is not random. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
