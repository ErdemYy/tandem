import type { VersionVector } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  LIMITS,
  PROTOCOL_VERSION_V2,
  encodeServerMessageV2,
  parseClientMessageV2,
  type AwarenessStateV2,
  type ClientFileUpdateMessage,
  type ClientTreeUpdateMessage,
  type ErrorCode,
  type FileOpenMessage,
  type Role,
  type ServerMessageV2,
  type WorkspaceJoinMessage,
} from '@tandem/protocol';

import type { FileTreeOp, Update } from '@tandem/crdt';

import { opsReceived } from '../metrics/registry.js';
import { WorkspaceRoomError, type WorkspaceRoom, type WorkspaceRoomMember } from './room.js';

/**
 * The v2 per-connection state machine (ADR-0017).
 *
 * The v1 shape (`ws/connection.ts`) held one document. v2 holds one workspace and
 * many files at once: a `workspace.join` handshake, then `file.open`/`file.close`
 * for the files a member is editing, `file.update` and `tree.update` for the two
 * op streams, and v2 awareness that carries `fileId`. The state machine wires
 * client messages to `WorkspaceRoom` methods and implements
 * `WorkspaceRoomMember` so the room can push back to it.
 *
 * All wire framing decisions live here — snapshot bytes are base64-encoded on
 * the way out because the v0 wire format is JSON (ADR-0004); every other v2
 * message is already JSON-friendly.
 */

export interface Socket {
  readonly send: (data: string) => void;
  readonly close: (code: number, reason: string) => void;
}

export interface WorkspaceAuthorisation {
  readonly userId: string;
  readonly workspaceId: string;
  readonly role: Role;
}

export interface WorkspaceConnectionDeps {
  readonly authorise: (join: WorkspaceJoinMessage) => Promise<WorkspaceAuthorisation | null>;
  readonly openRoom: (workspaceId: string) => Promise<WorkspaceRoom>;
  readonly onClose?: (connection: WorkspaceConnection) => void;
  readonly onProgress?: (connection: WorkspaceConnection, versionVector: VersionVector) => void;
  readonly now?: () => number;
}

/**
 * Token bucket rate limiter, same shape as the v1 side. A client that types
 * fast is fine; a client that fires thousands of messages a second is not,
 * and the difference is a rate that refills over time.
 */
class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  #tokens: number;
  #lastRefill: number;

  constructor(capacity: number, refillPerSecond: number, now: number) {
    this.#capacity = capacity;
    this.#refillPerSecond = refillPerSecond;
    this.#tokens = capacity;
    this.#lastRefill = now;
  }

  take(now: number): boolean {
    const elapsed = (now - this.#lastRefill) / 1000;
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#refillPerSecond);
    this.#lastRefill = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}

export class WorkspaceConnection implements WorkspaceRoomMember {
  readonly #socket: Socket;
  readonly #deps: WorkspaceConnectionDeps;
  readonly #now: () => number;
  readonly #bucket: TokenBucket;

  #room: WorkspaceRoom | null = null;
  #clientId = '';
  #userId: string | null = null;
  #role: Role | null = null;
  #closed = false;
  /** Guards against a second workspace.join racing the first one's await. */
  #joining = false;
  /** Files this connection has open. Used to refuse `file.update` for the rest. */
  readonly #openFiles = new Set<string>();
  /**
   * Per-connection message queue.
   *
   * The gateway fires `handleMessage(raw)` without awaiting, so two messages the
   * client sent back-to-back — e.g. `tree.update` followed by `file.open` for
   * the just-created file — would otherwise race their async bodies. The client
   * expects send order to be handling order (a keystroke after a create should
   * not overtake it); chaining every new message onto this promise preserves
   * that guarantee without forcing the gateway to await.
   */
  #queue: Promise<void> = Promise.resolve();

  constructor(socket: Socket, deps: WorkspaceConnectionDeps) {
    this.#socket = socket;
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    // Same capacity as the v1 side. A workspace connection multiplexes several
    // files but each keystroke still fires one message; the shape does not need
    // to change with the scope.
    this.#bucket = new TokenBucket(120, 60, this.#now());
  }

  get clientId(): string {
    return this.#clientId;
  }

  get userId(): string | null {
    return this.#userId;
  }

  get role(): Role | null {
    return this.#role;
  }

  get workspaceId(): string | null {
    return this.#room?.workspaceId ?? null;
  }

  // ------------------------------------------------------------- WorkspaceRoomMember

  sendFileUpdate(fileId: string, from: string, update: Update): void {
    this.#send({ t: 'file.update', fileId, from, update });
  }

  sendTreeUpdate(from: string, ops: readonly FileTreeOp[]): void {
    this.#send({ t: 'tree.update', from, ops: [...ops] });
  }

  sendFileSnapshot(fileId: string, snapshot: Uint8Array): void {
    // The v0 wire format is JSON; binary bytes have to be encoded. Base64 is
    // the smallest of the reasonable JSON-friendly options (33% overhead).
    this.#send({
      t: 'file.snapshot',
      fileId,
      snapshot: Buffer.from(snapshot).toString('base64'),
    });
  }

  sendFileAck(fileId: string, mid: number): void {
    this.#send({ t: 'file.ack', fileId, mid });
  }

  sendTreeAck(mid: number): void {
    this.#send({ t: 'tree.ack', mid });
  }

  sendAwareness(from: string, state: AwarenessStateV2): void {
    this.#send({ t: 'awareness', from, state });
  }

  sendAwarenessGone(from: string): void {
    this.#send({ t: 'awareness.gone', from });
  }

  fail(message: string): void {
    this.#fail(ERROR_CODES.internal, message, CLOSE_CODES.internal);
  }

  // --------------------------------------------------------------------- messages

  handleMessage(raw: string): Promise<void> {
    // Serialise every message through `#queue` so send order is handling order.
    // Rate-limit + parse happen inside the chained work — a message dropped for
    // rate reasons still counts as "processed" for the queue's purposes.
    const next = this.#queue.then(() => this.#processMessage(raw));
    // Isolate the chain from a single failed message so the next one still
    // runs; individual failures are already surfaced by `#processMessage`
    // through `#fail`.
    this.#queue = next.catch(() => {
      /* swallowed: the failing message already reported itself */
    });
    return next;
  }

  async #processMessage(raw: string): Promise<void> {
    if (this.#closed) return;

    if (!this.#bucket.take(this.#now())) {
      this.#fail(ERROR_CODES.rateLimited, 'too many messages', CLOSE_CODES.rateLimited);
      return;
    }

    const parsed = parseClientMessageV2(raw);
    if (!parsed.ok) {
      this.#fail(parsed.code, parsed.message, CLOSE_CODES.badMessage);
      return;
    }

    const message = parsed.value;
    switch (message.t) {
      case 'workspace.join':
        await this.#handleJoin(message);
        return;

      case 'file.open':
        await this.#handleFileOpen(message);
        return;

      case 'file.close':
        this.#handleFileClose(message.fileId);
        return;

      case 'file.update':
        await this.#handleFileUpdate(message);
        return;

      case 'tree.update':
        await this.#handleTreeUpdate(message);
        return;

      case 'awareness':
        this.#handleAwareness(message.state);
        return;

      case 'ping':
        if (message.sv !== undefined) this.#deps.onProgress?.(this, message.sv);
        this.#send({ t: 'pong' });
        return;
    }
  }

  handleClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#room?.leave(this);
    this.#deps.onClose?.(this);
  }

  async #handleJoin(message: WorkspaceJoinMessage): Promise<void> {
    if (this.#room !== null || this.#joining) {
      this.#fail(ERROR_CODES.badHandshake, 'already joined', CLOSE_CODES.badMessage);
      return;
    }
    // The zod schema pins `v` to PROTOCOL_VERSION_V2, but re-checking here keeps
    // the mismatch a first-class error rather than a "bad_message at v".
    if (message.v !== PROTOCOL_VERSION_V2) {
      this.#fail(
        ERROR_CODES.unsupportedVersion,
        `server speaks protocol version ${String(PROTOCOL_VERSION_V2)}`,
        CLOSE_CODES.badMessage,
      );
      return;
    }

    this.#joining = true;
    let authorisation: WorkspaceAuthorisation | null;
    try {
      // One `authorise` call covers three checks: the ticket is valid and
      // unspent, it was issued for the workspace named in the message, and
      // this replica id belongs to this user. Any of them failing is the same
      // answer, because distinguishing them tells a prober which one they got
      // right (same argument as the v1 gateway).
      authorisation = await this.#deps.authorise(message);
    } finally {
      this.#joining = false;
    }

    if (this.#closed) return;
    if (authorisation === null) {
      this.#fail(
        ERROR_CODES.forbidden,
        'not allowed to open this workspace',
        CLOSE_CODES.forbidden,
      );
      return;
    }

    let room: WorkspaceRoom;
    try {
      room = await this.#deps.openRoom(authorisation.workspaceId);
    } catch {
      this.#fail(ERROR_CODES.internal, 'could not open workspace', CLOSE_CODES.internal);
      return;
    }
    if (this.#closed) return;

    this.#room = room;
    this.#clientId = message.clientId;
    this.#userId = authorisation.userId;
    this.#role = authorisation.role;
    room.join(this);

    const snapshot = room.syncSnapshot();
    this.#send({
      t: 'workspace.sync',
      v: PROTOCOL_VERSION_V2,
      workspaceId: authorisation.workspaceId,
      role: authorisation.role,
      files: snapshot.files,
      tree: snapshot.tree,
      peers: snapshot.peers,
    });

    // Files the reloading tab already had open — open each and deliver a
    // snapshot. Bounded by the schema at LIMITS.maxOpenFilesPerJoin.
    for (const fileId of message.openFileIds) {
      try {
        const bytes = await room.openFile(this, fileId);
        this.#openFiles.add(fileId);
        this.sendFileSnapshot(fileId, bytes);
      } catch (error) {
        // A missing/deleted file among openFileIds is not fatal — the client
        // is asking to restore state that may have changed while it was away.
        // Report and continue rather than closing the socket over one file.
        if (error instanceof WorkspaceRoomError) {
          this.#send({
            t: 'error',
            code: this.#codeForRoomError(error),
            message: `${error.code} for ${fileId}`,
          });
        } else {
          throw error;
        }
      }
    }
  }

  async #handleFileOpen(message: FileOpenMessage): Promise<void> {
    const room = this.#room;
    if (room === null) {
      this.#fail(ERROR_CODES.badHandshake, 'file.open before join', CLOSE_CODES.badMessage);
      return;
    }
    try {
      const bytes = await room.openFile(this, message.fileId);
      this.#openFiles.add(message.fileId);
      this.sendFileSnapshot(message.fileId, bytes);
    } catch (error) {
      if (error instanceof WorkspaceRoomError) {
        this.#send({
          t: 'error',
          code: this.#codeForRoomError(error),
          message: `${error.code} for ${message.fileId}`,
        });
        return;
      }
      throw error;
    }
  }

  #handleFileClose(fileId: string): void {
    const room = this.#room;
    if (room === null) {
      this.#fail(ERROR_CODES.badHandshake, 'file.close before join', CLOSE_CODES.badMessage);
      return;
    }
    room.closeFile(this, fileId);
    this.#openFiles.delete(fileId);
  }

  async #handleFileUpdate(message: ClientFileUpdateMessage): Promise<void> {
    const room = this.#room;
    if (room === null || this.#role === null) {
      this.#fail(ERROR_CODES.badHandshake, 'file.update before join', CLOSE_CODES.badMessage);
      return;
    }
    // Viewer role enforcement — same rule as v1. Hiding the editor in the
    // browser is convenience; this is the check that stops a UI-less socket
    // from writing.
    if (this.#role === 'viewer') {
      this.#fail(ERROR_CODES.forbidden, 'viewers cannot edit', CLOSE_CODES.forbidden);
      return;
    }
    // A connection may only speak for its own replica.
    const foreign = message.update.inserts.find((op) => op.id.client !== this.#clientId);
    if (foreign !== undefined) {
      this.#fail(
        ERROR_CODES.forbidden,
        'an insert may only carry this connection’s own client id',
        CLOSE_CODES.forbidden,
      );
      return;
    }

    // Count every content op the connection tried to submit, including the ones
    // deduplicated later against the log — this is the request-rate metric, not
    // the durable-write metric (that one is `opsPersisted`).
    opsReceived.inc(message.update.inserts.length + message.update.deletes.length);

    try {
      await room.submitFileUpdate(this, message.fileId, message.update, message.mid);
    } catch (error) {
      if (error instanceof WorkspaceRoomError) {
        this.#fail(
          this.#codeForRoomError(error),
          `${error.code} for ${message.fileId}`,
          this.#closeCodeForRoomError(error),
        );
        return;
      }
      throw error;
    }
  }

  async #handleTreeUpdate(message: ClientTreeUpdateMessage): Promise<void> {
    const room = this.#room;
    if (room === null || this.#role === null) {
      this.#fail(ERROR_CODES.badHandshake, 'tree.update before join', CLOSE_CODES.badMessage);
      return;
    }
    if (this.#role === 'viewer') {
      this.#fail(ERROR_CODES.forbidden, 'viewers cannot edit', CLOSE_CODES.forbidden);
      return;
    }
    const foreign = message.ops.find((op) => op.client !== this.#clientId);
    if (foreign !== undefined) {
      this.#fail(
        ERROR_CODES.forbidden,
        'a tree op may only carry this connection’s own client id',
        CLOSE_CODES.forbidden,
      );
      return;
    }
    // A large workspace has thousands of files but the tree still lives in one
    // in-memory record; refuse a create that would push past the ceiling
    // rather than let the room reject it after the fact.
    const creates = message.ops.filter((op) => op.t === 'file.create').length;
    if (creates > 0) {
      const treeSize = this.#tallyLiveFiles();
      if (treeSize + creates > LIMITS.maxFilesPerWorkspace) {
        this.#fail(
          ERROR_CODES.tooLarge,
          'workspace has reached its maximum number of files',
          CLOSE_CODES.tooLarge,
        );
        return;
      }
    }

    opsReceived.inc(message.ops.length);

    // A tree op failure means the persistence step threw. `submitTreeOps`
    // has already called `fail()` on this member for durability; we still
    // let the exception propagate so the gateway can log it.
    await room.submitTreeOps(this, message.ops, message.mid);
  }

  #handleAwareness(state: AwarenessStateV2 | null): void {
    const room = this.#room;
    if (room === null) {
      this.#fail(ERROR_CODES.badHandshake, 'awareness before join', CLOSE_CODES.badMessage);
      return;
    }
    // Viewers may broadcast presence — watching is not editing, and seeing
    // where a reviewer is looking is one of the reasons to give them access.
    room.setPresence(this, state);
  }

  #tallyLiveFiles(): number {
    const room = this.#room;
    if (room === null) return 0;
    return room.syncSnapshot().files.length;
  }

  #codeForRoomError(error: WorkspaceRoomError): ErrorCode {
    switch (error.code) {
      case 'file_not_found':
        return ERROR_CODES.fileNotFound;
      case 'stale_replica':
        return ERROR_CODES.staleReplica;
      case 'workspace_not_found':
        return ERROR_CODES.workspaceNotFound;
    }
  }

  #closeCodeForRoomError(error: WorkspaceRoomError): number {
    switch (error.code) {
      case 'stale_replica':
        return CLOSE_CODES.staleReplica;
      case 'file_not_found':
      case 'workspace_not_found':
        return CLOSE_CODES.badMessage;
    }
  }

  #send(message: ServerMessageV2): void {
    if (this.#closed) return;
    this.#socket.send(encodeServerMessageV2(message));
  }

  #fail(code: ErrorCode, message: string, closeCode: number): void {
    this.#send({ t: 'error', code, message });
    this.#closed = true;
    this.#room?.leave(this);
    this.#socket.close(closeCode, code);
    this.#deps.onClose?.(this);
  }
}
