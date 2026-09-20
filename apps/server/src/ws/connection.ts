import type { Update } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  encodeServerMessage,
  parseClientMessage,
  type ErrorCode,
  type ServerMessage,
} from '@tandem/protocol';

import type { DocRoom } from '../docs/room.js';
import type { RoomMember } from '../docs/room.js';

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

export interface ConnectionDeps {
  /** Resolves the room for a document, creating it if necessary. */
  readonly openRoom: (docId: string) => DocRoom;
  /** Called when the connection ends, so the gateway can drop the room if it is empty. */
  readonly onClose?: (connection: Connection) => void;
  /** Injected so tests can drive time instead of waiting for it. */
  readonly now?: () => number;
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
  #socket: Socket;
  #deps: ConnectionDeps;
  #now: () => number;
  #bucket: TokenBucket;

  #room: DocRoom | null = null;
  #clientId = '';
  #closed = false;

  constructor(socket: Socket, deps: ConnectionDeps) {
    this.#socket = socket;
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#bucket = new TokenBucket(120, 60, this.#now());
  }

  get clientId(): string {
    return this.#clientId;
  }

  get docId(): string | null {
    return this.#room?.docId ?? null;
  }

  get joined(): boolean {
    return this.#room !== null;
  }

  /** Part of `RoomMember`: how the room pushes other people's edits to this client. */
  send(update: Update): void {
    this.#send({ t: 'update', update });
  }

  handleMessage(raw: string): void {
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
        this.#handleJoin(message.v, message.docId, message.clientId, message.sv);
        return;

      case 'update': {
        const room = this.#room;
        if (room === null) {
          this.#fail(ERROR_CODES.badHandshake, 'update before join', CLOSE_CODES.badMessage);
          return;
        }
        // A connection may only speak for its own replica. Without this, one client
        // could forge operations under another's id and corrupt that replica's seq
        // sequence — the same identity that Phase 3 will bind to a user account.
        const foreign = message.update.inserts.find((op) => op.id.client !== this.#clientId);
        if (foreign !== undefined) {
          this.#fail(
            ERROR_CODES.forbidden,
            'an insert may only carry this connection’s own client id',
            CLOSE_CODES.forbidden,
          );
          return;
        }
        room.applyFromMember(this, message.update);
        if (room.pendingCount > LIMITS.maxPendingOps) {
          this.#fail(ERROR_CODES.tooLarge, 'too many unresolved operations', CLOSE_CODES.tooLarge);
          return;
        }
        // Phase 2 acknowledges as soon as the operation is in memory. Phase 3 moves this
        // to after the database commit, which is the only point at which an ack is a
        // real promise that the edit survives a restart.
        this.#send({ t: 'ack', mid: message.mid });
        return;
      }

      case 'awareness':
        // Presence is Phase 4. The message is accepted and validated so that a client
        // built against the full protocol is not disconnected for sending it.
        return;

      case 'ping':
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

  #handleJoin(version: number, docId: string, clientId: string, sv: Record<string, number>): void {
    if (this.#room !== null) {
      this.#fail(ERROR_CODES.badHandshake, 'already joined', CLOSE_CODES.badMessage);
      return;
    }
    if (version !== PROTOCOL_VERSION) {
      this.#fail(
        ERROR_CODES.unsupportedVersion,
        `server speaks protocol version ${String(PROTOCOL_VERSION)}`,
        CLOSE_CODES.badMessage,
      );
      return;
    }

    const room = this.#deps.openRoom(docId);
    this.#room = room;
    this.#clientId = clientId;
    room.join(this);

    const { update, sv: serverSv } = room.catchUp(sv);
    // Phase 2 has no accounts, so everyone is an editor. Phase 3 replaces this with the
    // role from the document's membership table.
    this.#send({ t: 'sync', v: PROTOCOL_VERSION, role: 'editor', update, sv: serverSv });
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
