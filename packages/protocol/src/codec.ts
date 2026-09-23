import type { z } from 'zod';

import { ERROR_CODES, type ErrorCode } from './limits.js';
import {
  clientMessageSchema,
  clientMessageV2Schema,
  serverMessageSchema,
  serverMessageV2Schema,
  type ClientMessage,
  type ClientMessageV2,
  type ServerMessage,
  type ServerMessageV2,
} from './messages.js';

/**
 * Framing: JSON in, JSON out, validated at the boundary.
 *
 * Parsing returns a result rather than throwing. A malformed frame is an ordinary,
 * expected event — anyone can open a socket and send rubbish — and the server has to
 * answer it with an error code and a close, not with an exception climbing the stack.
 *
 * JSON is the v0 choice for debuggability. The binary format is post-MVP, and the
 * `v` field in the handshake is what makes swapping it possible (ADR-0004).
 */

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ErrorCode; readonly message: string };

function parseWith<T>(schema: z.ZodType<T>, raw: string): ParseResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, code: ERROR_CODES.badMessage, message: 'not valid JSON' };
  }

  const result = schema.safeParse(json);
  if (!result.success) {
    // The first issue is enough: the sender has a bug, and a full issue dump is an easy
    // way to reflect attacker-controlled content back out again.
    const issue = result.error.issues[0];
    const where = issue === undefined ? '' : ` at ${issue.path.join('.') || '(root)'}`;
    const why = issue === undefined ? 'schema mismatch' : issue.message;
    return { ok: false, code: ERROR_CODES.badMessage, message: `${why}${where}` };
  }

  return { ok: true, value: result.data };
}

export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  return parseWith(clientMessageSchema, raw);
}

export function parseServerMessage(raw: string): ParseResult<ServerMessage> {
  return parseWith(serverMessageSchema, raw);
}

export function encodeClientMessage(message: ClientMessage): string {
  return JSON.stringify(message);
}

export function encodeServerMessage(message: ServerMessage): string {
  return JSON.stringify(message);
}

// -------------------------------------------------------------------- v2 (ADR-0017)

/**
 * Parse and encode helpers for the v2 message set (workspaces + per-file CRDTs).
 *
 * They live alongside v1 rather than replacing it because the migration happens in
 * pieces — the connection state machine and the gateway are separate landings, and
 * both wire formats need to be readable during the cutover. Once v1 is retired,
 * these lose the `V2` suffix.
 */

export function parseClientMessageV2(raw: string): ParseResult<ClientMessageV2> {
  return parseWith(clientMessageV2Schema, raw);
}

export function parseServerMessageV2(raw: string): ParseResult<ServerMessageV2> {
  return parseWith(serverMessageV2Schema, raw);
}

export function encodeClientMessageV2(message: ClientMessageV2): string {
  return JSON.stringify(message);
}

export function encodeServerMessageV2(message: ServerMessageV2): string {
  return JSON.stringify(message);
}
