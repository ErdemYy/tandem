import type { Server } from 'node:http';

import { CLOSE_CODES, LIMITS } from '@tandem/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { DocRoom } from '../docs/room.js';
import { Connection } from './connection.js';

/**
 * Wires the connection state machine to real WebSockets.
 *
 * This file deliberately contains no protocol logic. Everything that decides what a
 * message means lives in `connection.ts`, which can be tested without a socket; what is
 * left here is socket lifecycle, and it is kept boring on purpose.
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
  /** How long a room stays in memory after its last member leaves. */
  readonly roomIdleMs?: number;
}

export class Gateway {
  readonly #wss: WebSocketServer;
  readonly #rooms = new Map<string, DocRoom>();
  readonly #options: Required<GatewayOptions>;
  readonly #sweeper: ReturnType<typeof setInterval>;

  constructor(server: Server, options: GatewayOptions) {
    this.#options = { roomIdleMs: 60_000, ...options };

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

    this.#sweeper = setInterval(() => this.sweepIdleRooms(), 30_000);
    // Unref'd so an idle server can still exit; a room sweep is never a reason to keep
    // the process alive.
    this.#sweeper.unref();
  }

  /** Rooms currently held in memory. A metric in Phase 5; a test hook before then. */
  get roomCount(): number {
    return this.#rooms.size;
  }

  room(docId: string): DocRoom | undefined {
    return this.#rooms.get(docId);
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
      // An empty room is not dropped when its last member leaves: reconnecting after a
      // flaky network is the common case, and evicting immediately would make the
      // returning client reload the whole document. `sweepIdleRooms` collects it once it
      // has genuinely been idle.
      { openRoom: (docId) => this.#openRoom(docId) },
    );

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        // The v0 wire format is JSON text. A binary frame is either a client bug or a
        // client built for a format this server does not speak yet.
        socket.close(CLOSE_CODES.badMessage, 'binary frames are not supported');
        return;
      }
      connection.handleMessage(textOf(data));
    });

    socket.on('close', () => {
      connection.handleClose();
    });

    socket.on('error', () => {
      connection.handleClose();
    });
  }

  #openRoom(docId: string): DocRoom {
    const existing = this.#rooms.get(docId);
    if (existing !== undefined) return existing;
    const room = new DocRoom(docId, this.#options.instanceId);
    this.#rooms.set(docId, room);
    return room;
  }

  /**
   * Drops rooms that have been empty for longer than `roomIdleMs`.
   *
   * Takes `now` so tests can move time rather than wait for it.
   */
  sweepIdleRooms(now: number = Date.now()): number {
    let dropped = 0;
    for (const [docId, room] of this.#rooms) {
      if (room.memberCount === 0 && now - room.lastActivity >= this.#options.roomIdleMs) {
        this.#rooms.delete(docId);
        dropped += 1;
      }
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
    this.#rooms.clear();
  }
}
