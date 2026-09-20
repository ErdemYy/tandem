/**
 * @tandem/protocol — the wire contract shared by client and server.
 *
 * Both sides import the same schemas, so "the client sends what the server expects" is
 * something the compiler and the validator agree on rather than something two files
 * separately claim. See docs/adr/0004-json-wire-protocol.md.
 */

export { CLOSE_CODES, ERROR_CODES, LIMITS, type ErrorCode } from './limits.js';

export {
  PROTOCOL_VERSION,
  ackMessageSchema,
  awarenessStateSchema,
  clientAwarenessMessageSchema,
  clientMessageSchema,
  clientUpdateMessageSchema,
  deleteRangeSchema,
  errorMessageSchema,
  insertOpSchema,
  joinMessageSchema,
  opIdSchema,
  opRefSchema,
  pingMessageSchema,
  pongMessageSchema,
  roleSchema,
  serverAwarenessMessageSchema,
  serverMessageSchema,
  serverUpdateMessageSchema,
  syncMessageSchema,
  updateSchema,
  versionVectorSchema,
  type AckMessage,
  type AwarenessState,
  type ClientAwarenessMessage,
  type ClientMessage,
  type ClientUpdateMessage,
  type ErrorMessage,
  type JoinMessage,
  type Role,
  type ServerMessage,
  type ServerUpdateMessage,
  type SyncMessage,
} from './messages.js';

export {
  encodeClientMessage,
  encodeServerMessage,
  parseClientMessage,
  parseServerMessage,
  type ParseResult,
} from './codec.js';
