import { CollectedOriginError, type Update, type VersionVector } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  encodeServerMessage,
  parseClientMessage,
  type AwarenessState,
  type ErrorCode,
  type JoinMessage,
  type Role,
  type ServerMessage,
} from '@tandem/protocol';

import type { DocRoom, RoomMember } from '../docs/room.js';

/**
 * The per-connection state machine.
 *
 * Written against a minimal socket interface rather than against `ws` directly, so the
 * protocol logic can be tested without opening a port. Everything that decides *what*
 * happens lives here; `gateway.ts` only wires it to a real socket.
 */

export interface Socket {
  readonly send: (data: string) => void;
  readonly close: (code: number, reason: string) => void;
}

/** What a successful ticket redemption proves about a connection. */
export interface Authorisation {
  readonly userId: string;
  readonly documentId: string;
  readonly role: Role;
}

export interface ConnectionDeps {
  /**
   * Redeems a ticket and claims the replica id for the user it names.
   *
   * Returns null when the ticket is unknown, expired, for a different document, or when
   * the replica id already belongs to somebody else.
   */
  readonly authorise: (join: JoinMessage) => Promise<Authorisation | null>;
  /** Resolves the room for a document, loading it from storage if necessary. */
  readonly openRoom: (documentId: string) => Promise<DocRoom>;
  readonly onClose?: (connection: Connection) => void;
  /** Called whenever a replica reports what it holds, for the collection frontier. */
  readonly onProgress?: (connection: Connection, versionVector: VersionVector) => void;
  /** Injected so tests can drive time instead of waiting for it. */
  readonly now?: () => number;
  /**
   * Overrides the per-document size ceiling.
   *
   * Injected for the same reason `now` is: filling a document to half a million
   * elements to watch the limit fire would make the test slower than the whole rest of
   * the suite put together, and a limit nobody tests is a limit that quietly stops
   * being enforced.
   */
  readonly maxDocumentElements?: number;
}

/**
 * Token bucket. A client that types fast is normal; a client that sends thousands of
 * messages a second is not, and the difference is a rate that refills over time rather
 * than a fixed count.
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

export class Connection implements RoomMember {
  readonly #socket: Socket;
  readonly #deps: ConnectionDeps;
  readonly #now: () => number;
  readonly #bucket: TokenBucket;

  #room: DocRoom | null = null;
  #clientId = '';
  #role: Role | null = null;
  #userId: string | null = null;
  #closed = false;
  /** Guards against a second `join` racing the first one's await. */
  #joining = false;

  constructor(socket: Socket, deps: ConnectionDeps) {
    this.#socket = socket;
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#bucket = new TokenBucket(120, 60, this.#now());
  }

  /** The document this connection joined, or null before `join`. */
  get documentId(): string | null {
    return this.#room?.docId ?? null;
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

  get docId(): string | null {
    return this.#room?.docId ?? null;
  }

  // --------------------------------------------------------------- RoomMember

  send(update: Update): void {
    this.#send({ t: 'update', update });
  }

  ack(mid: number): void {
    this.#send({ t: 'ack', mid });
  }

  fail(message: string): void {
    this.#fail(ERROR_CODES.internal, message, CLOSE_CODES.internal);
  }

  sendAwareness(peers: Record<string, AwarenessState>): void {
    this.#send({ t: 'awareness', peers });
  }

  // ------------------------------------------------------------------ messages

  async handleMessage(raw: string): Promise<void> {
    if (this.#closed) return;

    if (!this.#bucket.take(this.#now())) {
      this.#fail(ERROR_CODES.rateLimited, 'too many messages', CLOSE_CODES.rateLimited);
      return;
    }

    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.#fail(parsed.code, parsed.message, CLOSE_CODES.badMessage);
      return;
    }

    const message = parsed.value;
    switch (message.t) {
      case 'join':
        await this.#handleJoin(message);
        return;

      case 'update':
        this.#handleUpdate(message.update, message.mid);
        return;

      case 'awareness':
        this.#handleAwareness(message.state);
        return;

      case 'ping':
        // The vector rides along so a long-lived connection keeps reporting what it
        // holds. Tombstone collection takes the minimum across replicas, and without
        // this a client that never reconnects would only ever report once, at `join`.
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

  async #handleJoin(message: JoinMessage): Promise<void> {
    if (this.#room !== null || this.#joining) {
      this.#fail(ERROR_CODES.badHandshake, 'already joined', CLOSE_CODES.badMessage);
      return;
    }
    if (message.v !== PROTOCOL_VERSION) {
      this.#fail(
        ERROR_CODES.unsupportedVersion,
        `server speaks protocol version ${String(PROTOCOL_VERSION)}`,
        CLOSE_CODES.badMessage,
      );
      return;
    }

    this.#joining = true;
    let authorisation: Authorisation | null;
    try {
      // One call covers three checks: the ticket is valid and unspent, it was issued for
      // this document, and this replica id belongs to this user. Any of them failing is
      // the same answer, because distinguishing them tells a prober which one they got
      // right.
      authorisation = await this.#deps.authorise(message);
    } finally {
      this.#joining = false;
    }

    if (this.#closed) return;
    if (authorisation === null) {
      this.#fail(ERROR_CODES.forbidden, 'not allowed to open this document', CLOSE_CODES.forbidden);
      return;
    }

    const room = await this.#deps.openRoom(authorisation.documentId);
    if (this.#closed) {
      // The socket went away while the document was loading.
      return;
    }

    this.#room = room;
    this.#clientId = message.clientId;
    this.#role = authorisation.role;
    this.#userId = authorisation.userId;
    room.join(this);

    const { update, sv } = room.catchUp(message.sv);
    this.#send({ t: 'sync', v: PROTOCOL_VERSION, role: authorisation.role, update, sv });
    // Who is already here. Without this a joiner sees no cursors until somebody moves.
    this.sendAwareness(room.presenceFor(this));
  }

  #handleUpdate(update: Update, mid: number): void {
    const room = this.#room;
    if (room === null || this.#role === null) {
      this.#fail(ERROR_CODES.badHandshake, 'update before join', CLOSE_CODES.badMessage);
      return;
    }

    // Hiding the editor from a viewer in the browser is a convenience. This is the
    // enforcement, and it has to be here because the socket is reachable without the UI.
    if (this.#role === 'viewer') {
      this.#fail(ERROR_CODES.forbidden, 'viewers cannot edit', CLOSE_CODES.forbidden);
      return;
    }

    // A connection may only speak for its own replica. Without this, one client could
    // forge operations under another's id and corrupt that replica's seq sequence.
    const foreign = update.inserts.find((op) => op.id.client !== this.#clientId);
    if (foreign !== undefined) {
      this.#fail(
        ERROR_CODES.forbidden,
        'an insert may only carry this connection’s own client id',
        CLOSE_CODES.forbidden,
      );
      return;
    }

    // Refused before it is applied, not after. Once the characters are in the replica
    // the memory is already spent, and the operation log would carry them to every other
    // instance as well.
    const incoming = update.inserts.reduce((total, op) => total + op.value.length, 0);
    const ceiling = this.#deps.maxDocumentElements ?? LIMITS.maxDocumentElements;
    if (room.elementCount + incoming > ceiling) {
      this.#fail(
        ERROR_CODES.tooLarge,
        'this document has reached its maximum size',
        CLOSE_CODES.tooLarge,
      );
      return;
    }

    try {
      room.submit(this, update, mid);
    } catch (error: unknown) {
      if (!(error instanceof CollectedOriginError)) throw error;
      // This replica has been away long enough that the characters its edits are
      // anchored to have been collected, and their place in the order went with them.
      // Nothing is lost: the client starts fresh and re-applies the difference between
      // its text and the server's as a new edit. See ADR-0011.
      this.#fail(
        ERROR_CODES.staleReplica,
        'this replica is too far behind; reconcile and reconnect',
        CLOSE_CODES.staleReplica,
      );
      return;
    }

    if (room.pendingCount > LIMITS.maxPendingOps) {
      this.#fail(ERROR_CODES.tooLarge, 'too many unresolved operations', CLOSE_CODES.tooLarge);
    }
  }

  /**
   * Records this connection's cursor.
   *
   * A viewer may broadcast presence: watching is not editing, and seeing where a
   * reviewer is looking is the point of having them in the room.
   */
  #handleAwareness(state: AwarenessState | null): void {
    const room = this.#room;
    if (room === null) {
      this.#fail(ERROR_CODES.badHandshake, 'awareness before join', CLOSE_CODES.badMessage);
      return;
    }
    room.setPresence(this, state);
  }

  #send(message: ServerMessage): void {
    if (this.#closed) return;
    this.#socket.send(encodeServerMessage(message));
  }

  #fail(code: ErrorCode, message: string, closeCode: number): void {
    this.#send({ t: 'error', code, message });
    this.#closed = true;
    this.#room?.leave(this);
    this.#socket.close(closeCode, code);
    this.#deps.onClose?.(this);
  }
}
