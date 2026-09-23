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
 *
 * Version 2 introduces workspaces (ADR-0015, ADR-0017): a single socket now carries
 * ops for several files, and the file tree itself is a CRDT (ADR-0016). Version 1 is
 * still exported for the code paths that have not migrated yet — the server and
 * client migrations happen in separate turns so each one can be reviewed on its own.
 */
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_VERSION_V2 = 2;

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

// =================================================================================
// Protocol v2 — workspaces on the wire (ADR-0017)
//
// The v2 message set is scoped to a workspace. Content ops carry a `fileId`; the
// file tree itself is a CRDT (ADR-0016) and its ops travel on the same socket. A
// single connection now serves several files at once.
//
// Everything below is additive to what precedes it. Both message sets export their
// own discriminated unions, so the server and the client can migrate in separate
// steps without either side speaking a hybrid dialect at any point.
// =================================================================================

// ---------------------------------------------------------------- CRDT primitives (v2)

/** Opaque file identity. 128 bits of entropy at creation time; never reused. */
const fileId = z.string().min(1).max(64);

const path = z.string().min(1).max(LIMITS.maxFilePathLength);
const language = z.string().min(1).max(LIMITS.maxLanguageLength).nullable();
const lamport = z.number().int().min(0);

/**
 * One operation against the file tree. Each op carries the Lamport clock the sender
 * held when it produced the op — so a tree op and a content op from the same client
 * are already totally ordered against each other, which is how the two CRDTs stay
 * consistent under adversarial delivery.
 */
export const fileTreeOpSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('file.create'),
    id: fileId,
    path,
    language,
    lamport,
    client: clientId,
  }),
  z.object({
    t: z.literal('file.rename'),
    id: fileId,
    path,
    lamport,
    client: clientId,
  }),
  z.object({
    t: z.literal('file.setLanguage'),
    id: fileId,
    language,
    lamport,
    client: clientId,
  }),
  z.object({
    t: z.literal('file.delete'),
    id: fileId,
    lamport,
    client: clientId,
  }),
]);

/**
 * A summary of a file the server hands back on join — enough to render the explorer
 * without loading any content. `lastSeq` is the highest content-op counter the
 * server has persisted for this file, so the client can decide whether it has a
 * catch-up to do on the files it has open.
 */
export const fileSummarySchema = z.object({
  id: fileId,
  path,
  language,
  lastSeq: z.number().int().min(0),
});

/** The file-tree state at join time, delivered as a flat list of records. */
export const fileTreeStateSchema = z.array(
  z.object({
    id: fileId,
    path,
    language,
    pathLamport: lamport,
    pathClient: clientId,
    languageLamport: lamport,
    languageClient: clientId,
    deleted: z.boolean(),
  }),
);

/**
 * Awareness in v2. Grows a `fileId`: a peer's cursor is only meaningful in the file
 * they are looking at, and a peer with no file open is between files.
 */
export const awarenessStateV2Schema = z.object({
  user: z.object({
    name: z.string().min(1).max(LIMITS.maxUserNameLength),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }),
  fileId: fileId.nullable(),
  cursor: z
    .object({
      anchor: opRefSchema,
      head: opRefSchema,
    })
    .nullable(),
});

// ------------------------------------------------------------- v2 client → server

export const workspaceJoinMessageSchema = z.object({
  t: z.literal('workspace.join'),
  v: z.literal(PROTOCOL_VERSION_V2),
  workspaceId: z.string().min(1).max(128),
  clientId,
  sv: versionVectorSchema,
  /**
   * Files the reloading tab is asking the server to catch it up on straight away.
   * Everything else has to wait for a `file.open`. Bounded so a tab cannot ask the
   * server to snapshot every file in a big workspace on one join.
   */
  openFileIds: z.array(fileId).max(LIMITS.maxOpenFilesPerJoin),
  ticket: z.string().min(16).max(128),
});

export const fileOpenMessageSchema = z.object({
  t: z.literal('file.open'),
  fileId,
});

export const fileCloseMessageSchema = z.object({
  t: z.literal('file.close'),
  fileId,
});

export const clientFileUpdateMessageSchema = z.object({
  t: z.literal('file.update'),
  fileId,
  mid: z.number().int().min(0),
  update: updateSchema,
});

export const clientTreeUpdateMessageSchema = z.object({
  t: z.literal('tree.update'),
  mid: z.number().int().min(0),
  ops: z.array(fileTreeOpSchema).min(1).max(LIMITS.maxTreeOpsPerMessage),
});

export const clientAwarenessV2MessageSchema = z.object({
  t: z.literal('awareness'),
  state: awarenessStateV2Schema.nullable(),
});

export const clientMessageV2Schema = z.discriminatedUnion('t', [
  workspaceJoinMessageSchema,
  fileOpenMessageSchema,
  fileCloseMessageSchema,
  clientFileUpdateMessageSchema,
  clientTreeUpdateMessageSchema,
  clientAwarenessV2MessageSchema,
  pingMessageSchema,
]);

// ------------------------------------------------------------- v2 server → client

export const workspaceSyncMessageSchema = z.object({
  t: z.literal('workspace.sync'),
  v: z.literal(PROTOCOL_VERSION_V2),
  workspaceId: z.string().min(1).max(128),
  role: roleSchema,
  /** Every file the workspace has, tombstones included. See ADR-0016 for why tombstones. */
  files: z.array(fileSummarySchema).max(LIMITS.maxFilesPerWorkspace),
  /** The file-tree CRDT state. */
  tree: fileTreeStateSchema,
  /** Peers currently attached to this workspace, keyed by their clientId. */
  peers: z.record(z.string(), awarenessStateV2Schema),
});

export const fileSnapshotMessageSchema = z.object({
  t: z.literal('file.snapshot'),
  fileId,
  /**
   * A binary snapshot in the format chosen at encode time (ADR-0010). Base64-encoded
   * for the JSON wire; the client decodes with `decodeAnyState`.
   */
  snapshot: z.string(),
});

export const serverFileUpdateMessageSchema = z.object({
  t: z.literal('file.update'),
  fileId,
  from: clientId,
  update: updateSchema,
});

export const serverTreeUpdateMessageSchema = z.object({
  t: z.literal('tree.update'),
  from: clientId,
  ops: z.array(fileTreeOpSchema).min(1).max(LIMITS.maxTreeOpsPerMessage),
});

export const fileAckMessageSchema = z.object({
  t: z.literal('file.ack'),
  fileId,
  mid: z.number().int().min(0),
});

export const treeAckMessageSchema = z.object({
  t: z.literal('tree.ack'),
  mid: z.number().int().min(0),
});

export const serverAwarenessV2MessageSchema = z.object({
  t: z.literal('awareness'),
  from: clientId,
  state: awarenessStateV2Schema,
});

export const awarenessGoneMessageSchema = z.object({
  t: z.literal('awareness.gone'),
  from: clientId,
});

export const serverMessageV2Schema = z.discriminatedUnion('t', [
  workspaceSyncMessageSchema,
  fileSnapshotMessageSchema,
  serverFileUpdateMessageSchema,
  serverTreeUpdateMessageSchema,
  fileAckMessageSchema,
  treeAckMessageSchema,
  serverAwarenessV2MessageSchema,
  awarenessGoneMessageSchema,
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

// v2 inferred types (ADR-0017)
export type FileId = z.infer<typeof fileId>;
export type FileTreeOp = z.infer<typeof fileTreeOpSchema>;
export type FileSummary = z.infer<typeof fileSummarySchema>;
export type FileTreeState = z.infer<typeof fileTreeStateSchema>;
export type AwarenessStateV2 = z.infer<typeof awarenessStateV2Schema>;
export type WorkspaceJoinMessage = z.infer<typeof workspaceJoinMessageSchema>;
export type FileOpenMessage = z.infer<typeof fileOpenMessageSchema>;
export type FileCloseMessage = z.infer<typeof fileCloseMessageSchema>;
export type ClientFileUpdateMessage = z.infer<typeof clientFileUpdateMessageSchema>;
export type ClientTreeUpdateMessage = z.infer<typeof clientTreeUpdateMessageSchema>;
export type ClientAwarenessV2Message = z.infer<typeof clientAwarenessV2MessageSchema>;
export type ClientMessageV2 = z.infer<typeof clientMessageV2Schema>;
export type WorkspaceSyncMessage = z.infer<typeof workspaceSyncMessageSchema>;
export type FileSnapshotMessage = z.infer<typeof fileSnapshotMessageSchema>;
export type ServerFileUpdateMessage = z.infer<typeof serverFileUpdateMessageSchema>;
export type ServerTreeUpdateMessage = z.infer<typeof serverTreeUpdateMessageSchema>;
export type FileAckMessage = z.infer<typeof fileAckMessageSchema>;
export type TreeAckMessage = z.infer<typeof treeAckMessageSchema>;
export type ServerAwarenessV2Message = z.infer<typeof serverAwarenessV2MessageSchema>;
export type AwarenessGoneMessage = z.infer<typeof awarenessGoneMessageSchema>;
export type ServerMessageV2 = z.infer<typeof serverMessageV2Schema>;
