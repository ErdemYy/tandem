/**
 * Abuse limits enforced at the WebSocket boundary.
 *
 * These live in their own module because both the schemas and the server's frame-size
 * configuration need them, and because a limit that is written down in two places will
 * eventually be two different limits.
 *
 * See PROJECT_PLAN.md section 11.
 */
export const LIMITS = {
  /** Maximum size of a single WebSocket frame, in bytes. Enforced by the ws server too. */
  maxMessageBytes: 256 * 1024,
  /** Maximum number of operations carried by one `update` message. */
  maxOpsPerMessage: 512,
  /** Maximum number of UTF-16 code units in a single insert operation. */
  maxInsertLength: 16 * 1024,
  /** Maximum number of causally-blocked operations buffered per connection. */
  maxPendingOps: 10_000,
  /**
   * Maximum elements in one document: visible characters plus tombstones.
   *
   * This is a memory limit wearing a size limit's clothes. A replica costs a measured
   * 132 bytes per element (see docs/BENCHMARKS.md), and every instance serving a
   * document holds its own copy, so half a million elements bounds one document at
   * roughly 66 MB per instance. Five hundred thousand characters is longer than most
   * novels, so no honest document comes near it.
   *
   * **Tombstones count**, which is the uncomfortable part: a short document that has
   * been heavily edited can reach the limit while looking small. That is not an
   * oversight — deleted characters cost exactly as much memory as live ones, and
   * excluding them would make the limit describe something other than the cost it
   * exists to bound. It is also what makes tombstone collection the first thing worth
   * building after this phase rather than a nicety.
   */
  maxDocumentElements: 500_000,
  /** Maximum length of a replica id. Generated as nanoid(10); the slack is deliberate. */
  maxClientIdLength: 64,
  /** Maximum number of replicas a version vector may mention. */
  maxVersionVectorSize: 1024,
  /** Maximum length of a display name in an awareness message. */
  maxUserNameLength: 64,
  /**
   * Maximum number of files in one workspace (visible + tombstoned).
   *
   * A workspace CRDT grows one record per file ever created, including deleted ones,
   * because a tombstone is monotonic (ADR-0016). Ten thousand caps that per-workspace
   * memory footprint at a few megabytes on the server and stays well above what any
   * real project needs.
   */
  maxFilesPerWorkspace: 10_000,
  /** Maximum length of a file path. Enforced on rename and create. */
  maxFilePathLength: 512,
  /** Maximum length of a language identifier (e.g. 'typescript'). */
  maxLanguageLength: 64,
  /** Maximum number of file-tree operations in one `tree.update` message. */
  maxTreeOpsPerMessage: 128,
  /** Maximum number of files a client may report as `openFileIds` on join. */
  maxOpenFilesPerJoin: 64,
} as const;

/** Error codes the server can send before closing a connection. */
export const ERROR_CODES = {
  /** The message did not match its schema, or was not valid JSON. */
  badMessage: 'bad_message',
  /** The message was structurally valid but exceeded a limit in `LIMITS`. */
  tooLarge: 'too_large',
  /** A message arrived before `join`, or `join` arrived twice. */
  badHandshake: 'bad_handshake',
  /** The protocol version in `join` is not one this server speaks. */
  unsupportedVersion: 'unsupported_version',
  /** The connection is not allowed to edit this document. */
  forbidden: 'forbidden',
  /** The client is sending faster than the server will accept. */
  rateLimited: 'rate_limited',
  /** Something failed on the server. The client should reconnect. */
  internal: 'internal',
  /**
   * This replica's operations depend on characters that have been collected.
   *
   * It has been away long enough that the document moved past it, and its edits can no
   * longer be placed — what collection discards is exactly the ordering information they
   * need (ADR-0011). The work is not lost: the client starts a fresh replica and
   * re-applies the difference between its text and the server's as a new edit.
   */
  staleReplica: 'stale_replica',
  /** The workspace named in `workspace.join` does not exist, or the caller cannot see it. */
  workspaceNotFound: 'workspace_not_found',
  /** `file.open`, `file.update` or `tree.update` names an unknown or deleted file. */
  fileNotFound: 'file_not_found',
  /**
   * A `tree.update` create used a `fileId` that already exists in this workspace.
   *
   * Ids are 128-bit random per ADR-0016, so this should never happen honestly; the
   * error is here as a safety net rather than a normal failure mode.
   */
  fileCollision: 'file_collision',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/**
 * WebSocket close codes in the application range (4000–4999).
 *
 * 1008 and 1009 exist for policy violations and oversized frames, but a code of our own
 * makes it unambiguous in a log whether *we* closed the connection or the runtime did.
 */
export const CLOSE_CODES = {
  badMessage: 4400,
  forbidden: 4403,
  tooLarge: 4413,
  rateLimited: 4429,
  internal: 4500,
  shuttingDown: 4503,
  staleReplica: 4410,
} as const;
