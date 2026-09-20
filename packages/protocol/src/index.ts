/**
 * @tandem/protocol — the wire contract shared by client and server.
 *
 * Phase 2 fills this in: every WebSocket message and REST body gets a zod schema,
 * and the TypeScript types are derived from those schemas so the two can never
 * drift apart. Phase 0 only pins the limits that the message validators will
 * enforce, so they live in one place from the start.
 */

/** Protocol version carried in the `join` handshake. */
export const PROTOCOL_VERSION = 1;

/** Abuse limits enforced at the WebSocket boundary (see PROJECT_PLAN.md section 11). */
export const LIMITS = {
  /** Maximum size of a single WebSocket frame, in bytes. */
  maxMessageBytes: 256 * 1024,
  /** Maximum number of operations carried by one `update` message. */
  maxOpsPerMessage: 512,
  /** Maximum number of UTF-16 code units in a single insert operation. */
  maxInsertLength: 16 * 1024,
  /** Maximum number of causally-blocked operations buffered per connection. */
  maxPendingOps: 10_000,
} as const;
