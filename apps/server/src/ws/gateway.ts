import type { Server } from 'node:http';

import { CLOSE_CODES, LIMITS, type JoinMessage } from '@tandem/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import type { DocumentRepository } from '../docs/repository.js';
import { DocRoom } from '../docs/room.js';
import type { DocumentStore } from '../docs/store.js';
import { Connection, type Authorisation } from './connection.js';
import type { TicketStore } from './tickets.js';

/**
 * Wires the connection state machine to real WebSockets, and owns the room cache.
 *
 * This file deliberately contains no protocol logic. Everything that decides what a
 * message means lives in `connection.ts`; what is left here is socket lifecycle and
 * room lifetime, and both are kept boring on purpose.
 */

/**
 * `ws` hands a frame over as a Buffer, an ArrayBuffer or a list of Buffers depending on
 * how it arrived. Calling `.toString()` on the union is how a fragmented frame quietly
 * becomes the string "[object Object]".
 */
function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export interface GatewayOptions {
  /** Identifies this server instance. Phase 5 uses it to filter its own Redis echoes. */
  readonly instanceId: string;
  readonly store: DocumentStore;
  readonly repository: DocumentRepository;
  readonly tickets: TicketStore;
  /** How long a room stays in memory after its last member leaves. */
  readonly roomIdleMs?: number;
  readonly sweepIntervalMs?: number;
}

export class Gateway {
  readonly #wss: WebSocketServer;
  readonly #rooms = new Map<string, DocRoom>();
  /** In-flight loads, so two simultaneous joins do not each replay the log. */
  readonly #loading = new Map<string, Promise<DocRoom>>();
  readonly #options: Required<GatewayOptions>;
  readonly #sweeper: ReturnType<typeof setInterval>;

  constructor(server: Server, options: GatewayOptions) {
    this.#options = { roomIdleMs: 60_000, sweepIntervalMs: 30_000, ...options };

    this.#wss = new WebSocketServer({
      server,
      path: '/ws',
      // `ws` closes the socket itself when a frame exceeds this, before a single byte
      // reaches our code. That is the point: an oversize frame must never be buffered
      // into a string just so we can decide to reject it.
      maxPayload: LIMITS.maxMessageBytes,
    });

    this.#wss.on('connection', (socket: WebSocket) => {
      this.#attach(socket);
    });

    this.#sweeper = setInterval(() => {
      // Presence expires far sooner than a room does, so it is swept on every tick
      // while room eviction waits for the idle timeout.
      for (const room of this.#rooms.values()) room.sweepPresence();
      void this.sweepIdleRooms();
    }, this.#options.sweepIntervalMs);
    // Unref'd so an idle server can still exit; a room sweep is never a reason to keep
    // the process alive.
    this.#sweeper.unref();
  }

  /** Rooms currently held in memory. A metric in Phase 5; a test hook before then. */
  get roomCount(): number {
    return this.#rooms.size;
  }

  room(documentId: string): DocRoom | undefined {
    return this.#rooms.get(documentId);
  }

  #attach(socket: WebSocket): void {
    const connection = new Connection(
      {
        send: (data) => {
          if (socket.readyState === socket.OPEN) socket.send(data);
        },
        close: (code, reason) => {
          socket.close(code, reason);
        },
      },
      {
        authorise: (join) => this.#authorise(join),
        openRoom: (documentId) => this.#openRoom(documentId),
      },
    );

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        // The v0 wire format is JSON text. A binary frame is either a client bug or a
        // client built for a format this server does not speak yet.
        socket.close(CLOSE_CODES.badMessage, 'binary frames are not supported');
        return;
      }
      void connection.handleMessage(textOf(data)).catch(() => {
        socket.close(CLOSE_CODES.internal, 'internal error');
      });
    });

    socket.on('close', () => {
      connection.handleClose();
    });

    socket.on('error', () => {
      connection.handleClose();
    });
  }

  /**
   * Redeems the ticket and binds the replica id to its owner.
   *
   * The ticket says which document and which role; the replica claim says this user is
   * allowed to speak as this `clientId`. Both must hold, and the `docId` in the message
   * must match the one the ticket was issued for — otherwise a ticket for a document
   * the user can read would open any document at all.
   */
  async #authorise(join: JoinMessage): Promise<Authorisation | null> {
    const ticket = this.#options.tickets.redeem(join.ticket);
    if (ticket === null) return null;
    if (ticket.documentId !== join.docId) return null;

    const owned = await this.#options.repository.claimReplica(
      ticket.documentId,
      join.clientId,
      ticket.userId,
    );
    if (!owned) return null;

    return { userId: ticket.userId, documentId: ticket.documentId, role: ticket.role };
  }

  async #openRoom(documentId: string): Promise<DocRoom> {
    const existing = this.#rooms.get(documentId);
    if (existing !== undefined) return existing;

    const inFlight = this.#loading.get(documentId);
    if (inFlight !== undefined) return inFlight;

    const load = DocRoom.load(documentId, `server:${this.#options.instanceId}`, this.#options.store)
      .then((room) => {
        this.#rooms.set(documentId, room);
        return room;
      })
      .finally(() => {
        this.#loading.delete(documentId);
      });

    this.#loading.set(documentId, load);
    return load;
  }

  /**
   * Drops rooms that have been empty for longer than `roomIdleMs`, snapshotting first.
   *
   * A room is not evicted when its last member leaves: reconnecting after a flaky
   * network is the common case, and evicting immediately would make the returning
   * client pay for a reload from Postgres.
   */
  async sweepIdleRooms(now: number = Date.now()): Promise<number> {
    let dropped = 0;
    for (const [documentId, room] of [...this.#rooms]) {
      if (room.memberCount > 0 || now - room.lastActivity < this.#options.roomIdleMs) continue;
      // Snapshot on the way out, so the next load starts from here rather than replaying
      // everything since the last threshold crossing.
      await room.snapshotNow().catch(() => false);
      this.#rooms.delete(documentId);
      dropped += 1;
    }
    return dropped;
  }

  async close(): Promise<void> {
    clearInterval(this.#sweeper);
    for (const socket of this.#wss.clients) {
      socket.close(CLOSE_CODES.shuttingDown, 'server shutting down');
    }
    await new Promise<void>((resolve, reject) => {
      this.#wss.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    // Everything that was acknowledged is already durable; this catches operations that
    // arrived inside the last flush window.
    for (const room of this.#rooms.values()) {
      await room.flush().catch(() => undefined);
    }
    this.#rooms.clear();
  }
}
