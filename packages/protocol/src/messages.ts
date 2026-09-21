import { z } from 'zod';

import { ERROR_CODES, LIMITS } from './limits.js';

/**
 * The wire contract, as zod schemas.
 *
 * Every WebSocket frame is validated here before anything else looks at it, on both
 * sides. The TypeScript types are *derived* from the schemas rather than declared
 * alongside them, so the validator and the types cannot drift apart — if they were
 * written separately, the first mistake would be a type that lies about what arrived.
 *
 * Message shapes follow PROJECT_PLAN.md section 7.
 */

/**
 * The protocol version, sent in the `join` handshake.
 *
 * The plan versioned the snapshot format but not the wire format. Adding the field
 * costs one integer now and is the only thing that makes the binary format planned for
 * after the MVP introducible without a flag day.
 */
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- CRDT primitives

const clientId = z.string().min(1).max(LIMITS.maxClientIdLength);
const seq = z.number().int().min(0);

export const opIdSchema = z.object({
  client: clientId,
  seq,
});

export const opRefSchema = z.object({
  id: opIdSchema.nullable(),
  assoc: z.union([z.literal(-1), z.literal(1)]),
});

export const insertOpSchema = z.object({
  id: opIdSchema,
  lamport: z.number().int().min(0),
  origin: opIdSchema.nullable(),
  value: z.string().min(1).max(LIMITS.maxInsertLength),
});

export const deleteRangeSchema = z.object({
  client: clientId,
  seq,
  len: z.number().int().min(1),
});

export const updateSchema = z
  .object({
    inserts: z.array(insertOpSchema).max(LIMITS.maxOpsPerMessage),
    deletes: z.array(deleteRangeSchema).max(LIMITS.maxOpsPerMessage),
  })
  .refine(
    (update) => update.inserts.length + update.deletes.length <= LIMITS.maxOpsPerMessage,
    // Checking the two arrays separately would let a client send twice the intended
    // number of operations by splitting them across both.
    { message: `an update may carry at most ${String(LIMITS.maxOpsPerMessage)} operations` },
  );

export const versionVectorSchema = z
  .record(clientId, seq)
  .refine((vector) => Object.keys(vector).length <= LIMITS.maxVersionVectorSize, {
    message: `a version vector may mention at most ${String(LIMITS.maxVersionVectorSize)} replicas`,
  });

export const awarenessStateSchema = z.object({
  user: z.object({
    name: z.string().min(1).max(LIMITS.maxUserNameLength),
    // CSS hex colour. Restricted rather than free-form: this string is rendered into
    // the page, and "any string" would be a styling injection waiting to happen.
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }),
  cursor: z
    .object({
      anchor: opRefSchema,
      head: opRefSchema,
    })
    .nullable(),
});

// ------------------------------------------------------------- client → server

export const joinMessageSchema = z.object({
  t: z.literal('join'),
  v: z.number().int().min(0),
  docId: z.string().min(1).max(128),
  clientId,
  sv: versionVectorSchema,
  /**
   * A short-lived, single-use ticket from `POST /ws-ticket`.
   *
   * A browser cannot set headers on a WebSocket handshake, and relying on the cookie
   * alone would let any site open a socket with the user's ambient credentials. The
   * ticket is obtained over ordinary HTTP, where the CSRF origin check applies.
   */
  ticket: z.string().min(16).max(128),
});

export const clientUpdateMessageSchema = z.object({
  t: z.literal('update'),
  /** The client's own increasing message number, echoed back in `ack`. */
  mid: z.number().int().min(0),
  update: updateSchema,
});

export const clientAwarenessMessageSchema = z.object({
  t: z.literal('awareness'),
  state: awarenessStateSchema.nullable(),
});

/**
 * Liveness, and the client's progress.
 *
 * `sv` rides along because tombstone collection needs a truthful lower bound on what
 * every replica holds, and a long-lived connection would otherwise only ever report it
 * once, at `join`. It is optional so that a client which has not been told about
 * collection is still a valid client.
 */
export const pingMessageSchema = z.object({
  t: z.literal('ping'),
  sv: versionVectorSchema.optional(),
});

export const clientMessageSchema = z.discriminatedUnion('t', [
  joinMessageSchema,
  clientUpdateMessageSchema,
  clientAwarenessMessageSchema,
  pingMessageSchema,
]);

// ------------------------------------------------------------- server → client

export const roleSchema = z.enum(['owner', 'editor', 'viewer']);

export const syncMessageSchema = z.object({
  t: z.literal('sync'),
  v: z.number().int().min(0),
  role: roleSchema,
  update: updateSchema,
  sv: versionVectorSchema,
});

export const serverUpdateMessageSchema = z.object({
  t: z.literal('update'),
  update: updateSchema,
});

export const ackMessageSchema = z.object({
  t: z.literal('ack'),
  mid: z.number().int().min(0),
});

export const serverAwarenessMessageSchema = z.object({
  t: z.literal('awareness'),
  peers: z.record(z.string(), awarenessStateSchema),
});

export const errorMessageSchema = z.object({
  t: z.literal('error'),
  code: z.enum(Object.values(ERROR_CODES) as [string, ...string[]]),
  message: z.string().max(512),
});

export const pongMessageSchema = z.object({ t: z.literal('pong') });

export const serverMessageSchema = z.discriminatedUnion('t', [
  syncMessageSchema,
  serverUpdateMessageSchema,
  ackMessageSchema,
  serverAwarenessMessageSchema,
  errorMessageSchema,
  pongMessageSchema,
]);

// -------------------------------------------------------------------- inferred types

export type Role = z.infer<typeof roleSchema>;
export type AwarenessState = z.infer<typeof awarenessStateSchema>;
export type JoinMessage = z.infer<typeof joinMessageSchema>;
export type ClientUpdateMessage = z.infer<typeof clientUpdateMessageSchema>;
export type ClientAwarenessMessage = z.infer<typeof clientAwarenessMessageSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type SyncMessage = z.infer<typeof syncMessageSchema>;
export type ServerUpdateMessage = z.infer<typeof serverUpdateMessageSchema>;
export type AckMessage = z.infer<typeof ackMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
