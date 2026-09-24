import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import { CLOSE_CODES, LIMITS, type JoinMessage } from '@tandem/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { nullBus, type ClusterBus, type DocumentBroadcast } from '../cluster/bus.js';
import type { DocumentRepository } from '../docs/repository.js';
import { DocRoom } from '../docs/room.js';
import type { DocumentStore } from '../docs/store.js';
import * as metrics from '../metrics/registry.js';
import type { Logger } from '../observability/logger.js';
import { Connection, type Authorisation } from './connection.js';
import type { TicketStore } from './tickets.js';

/**
 * Wires the connection state machine to real WebSockets, and owns the room cache.
 *
 * This file deliberately contains no protocol logic. Everything that decides what a
 * message means lives in `connection.ts`; what is left here is socket lifecycle, room
 * lifetime, and keeping this instance's rooms in step with the other instances.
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
  /** Identifies this server instance, so it can ignore the echo of its own broadcasts. */
  readonly instanceId: string;
  readonly store: DocumentStore;
  readonly repository: DocumentRepository;
  readonly tickets: TicketStore;
  readonly logger: Logger;
  readonly bus?: ClusterBus;
  /** How long a room stays in memory after its last member leaves. */
  readonly roomIdleMs?: number;
  readonly sweepIntervalMs?: number;
  /** How often to check the log for operations the bus did not deliver. */
  readonly repairIntervalMs?: number;
  /** How often to look for collectable tombstones. Rarely: being late only costs memory. */
  readonly collectIntervalMs?: number;
  /**
   * How long a replica may go unheard before it stops holding the frontier back.
   *
   * Replica ids are minted per browser tab and never return once the tab closes, so
   * without a cut-off a single tab opened once would keep a document's tombstones alive
   * for ever. A replica that comes back after this is refused and reconciles at the
   * level of text (ADR-0011).
   */
  readonly replicaStaleAfterMs?: number;
  /**
   * When true, the gateway does not attach ws's upgrade listener to `server`.
   * The caller must route HTTP upgrade events and call `handleUpgrade` — used
   * by `buildApp` because two gateways cannot share the same HTTP server in
   * attached mode (ws 400-aborts every path that does not match its own).
   */
  readonly noServer?: boolean;
}

export class Gateway {
  readonly #wss: WebSocketServer;
  readonly #rooms = new Map<string, DocRoom>();
  /** In-flight loads, so two simultaneous joins do not each replay the log. */
  readonly #loading = new Map<string, Promise<DocRoom>>();
  readonly #options: Required<Omit<GatewayOptions, 'noServer'>> & { noServer: boolean };
  readonly #bus: ClusterBus;
  readonly #log: Logger;
  readonly #sweeper: ReturnType<typeof setInterval>;
  readonly #collector: ReturnType<typeof setInterval>;
  readonly #repairer: ReturnType<typeof setInterval>;
  #shuttingDown = false;

  constructor(server: Server, options: GatewayOptions) {
    this.#options = {
      roomIdleMs: 60_000,
      sweepIntervalMs: 30_000,
      repairIntervalMs: 5_000,
      collectIntervalMs: 60_000,
      replicaStaleAfterMs: 7 * 24 * 60 * 60_000,
      bus: options.bus ?? nullBus(),
      noServer: false,
      ...options,
    };
    this.#bus = this.#options.bus;
    this.#log = options.logger;

    // `noServer` mode: skip ws's own upgrade listener. The caller (`buildApp`)
    // routes upgrades and calls `handleUpgrade` — needed when two gateways
    // share one HTTP server, because ws otherwise 400-aborts every path that
    // does not match its own `path`.
    //
    // `maxPayload` still applies: ws closes the socket itself when a frame
    // exceeds it, before a byte reaches our code, so an oversize frame is
    // never buffered into a string just to be rejected.
    this.#wss = this.#options.noServer
      ? new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessageBytes })
      : new WebSocketServer({
          server,
          path: '/ws',
          maxPayload: LIMITS.maxMessageBytes,
        });

    this.#wss.on('connection', (socket: WebSocket) => {
      this.#attach(socket);
    });

    void this.#bus.subscribe((documentId, message) => {
      this.#receiveBroadcast(documentId, message);
    });

    // Anything published while this instance was reconnecting is gone — pub/sub does
    // not replay. Every room re-reads the log instead.
    this.#bus.onReconnect(() => {
      this.#log.warn({ rooms: this.#rooms.size }, 'cluster bus reconnected, repairing rooms');
      void this.repairAll();
    });

    metrics.trackBusConnection(() => this.#bus.connected());

    this.#sweeper = setInterval(() => {
      for (const room of this.#rooms.values()) room.sweepPresence();
      void this.sweepIdleRooms();
      this.#reportMetrics();
    }, this.#options.sweepIntervalMs);
    this.#sweeper.unref();

    this.#repairer = setInterval(() => {
      void this.repairAll();
    }, this.#options.repairIntervalMs);
    this.#repairer.unref();

    this.#collector = setInterval(() => {
      void this.collectAll();
    }, this.#options.collectIntervalMs);
    this.#collector.unref();
  }

  /** Rooms currently held in memory. */
  get roomCount(): number {
    return this.#rooms.size;
  }

  room(documentId: string): DocRoom | undefined {
    return this.#rooms.get(documentId);
  }

  /**
   * Handle an HTTP upgrade routed here by the caller.
   *
   * Only valid when the gateway was built with `noServer: true`. Delegates to
   * ws's `handleUpgrade`, which completes the handshake and emits `connection`
   * — same code path as attached mode, minus the path check ws would do.
   */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#wss.handleUpgrade(request, socket, head, (ws) => {
      this.#wss.emit('connection', ws, request);
    });
  }

  #attach(socket: WebSocket): void {
    if (this.#shuttingDown) {
      socket.close(CLOSE_CODES.shuttingDown, 'server shutting down');
      return;
    }

    metrics.wsConnections.inc();
    let counted = true;
    const uncount = (): void => {
      if (!counted) return;
      counted = false;
      metrics.wsConnections.dec();
    };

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
        onProgress: (which, versionVector) => {
          const documentId = which.documentId;
          if (documentId === null) return;
          // Best effort: a report that fails to land only means the frontier stays
          // where it was, which is the safe direction.
          void this.#options.repository
            .recordReplicaProgress(documentId, which.clientId, versionVector)
            .catch(() => undefined);
        },
      },
    );

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        // The v0 wire format is JSON text. A binary frame is either a client bug or a
        // client built for a format this server does not speak yet.
        socket.close(CLOSE_CODES.badMessage, 'binary frames are not supported');
        return;
      }
      void connection.handleMessage(textOf(data)).catch((error: unknown) => {
        this.#log.error({ err: error, docId: connection.docId }, 'failed to handle a message');
        socket.close(CLOSE_CODES.internal, 'internal error');
      });
    });

    socket.on('close', () => {
      uncount();
      connection.handleClose();
    });

    socket.on('error', () => {
      uncount();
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
    const ticket = await this.#options.tickets.redeem(join.ticket);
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

    const load = DocRoom.load(
      documentId,
      `server:${this.#options.instanceId}`,
      this.#options.store,
      {
        instanceId: this.#options.instanceId,
        bus: this.#bus,
      },
    )
      .then((room) => {
        this.#rooms.set(documentId, room);
        this.#log.info({ docId: documentId }, 'document loaded into memory');
        return room;
      })
      .finally(() => {
        this.#loading.delete(documentId);
      });

    this.#loading.set(documentId, load);
    return load;
  }

  /**
   * Applies a broadcast from another instance.
   *
   * Ignored when this instance published it: the room has already applied, written and
   * fanned it out, and doing it again would send every client a duplicate.
   *
   * Ignored, too, for a document this instance does not hold. Loading it in order to
   * apply an update nobody here is reading would turn every instance into a replica of
   * every document.
   */
  #receiveBroadcast(documentId: string, message: DocumentBroadcast): void {
    if (message.instanceId === this.#options.instanceId) return;
    const room = this.#rooms.get(documentId);
    if (room === undefined) return;

    if (message.kind === 'ops') room.applyRemote(message.update, message.lastGlobalSeq);
    else room.applyRemotePresence(message.clientId, message.state);
  }

  /**
   * Re-reads the log for every room, in case the bus dropped something.
   *
   * Runs on a timer as well as on reconnection, because a single lost message leaves no
   * trace: the bus never knows it failed to deliver, and neither does the receiver.
   */
  /**
   * Frees tombstones every replica is known to have deleted, across every open room.
   *
   * Runs far less often than the repair sweep: it reads the replica table per document
   * and walks the whole block tree, and nothing goes wrong if it is late. Collecting
   * late costs memory; collecting early costs correctness.
   */
  async collectAll(): Promise<number> {
    let freed = 0;
    for (const room of this.#rooms.values()) {
      try {
        freed += await this.#collectRoom(room);
      } catch (error: unknown) {
        this.#log.warn({ err: error, docId: room.docId }, 'could not collect tombstones');
      }
    }
    return freed;
  }

  /** One room, against the frontier every instance computes from the same table. */
  async #collectRoom(room: DocRoom): Promise<number> {
    const frontier = await this.#options.repository.stabilityFrontier(
      room.docId,
      this.#options.replicaStaleAfterMs,
    );
    if (Object.keys(frontier).length === 0) return 0;

    const freed = room.collect(frontier);
    if (freed > 0) metrics.tombstonesCollected.inc(freed);
    return freed;
  }

  async repairAll(): Promise<number> {
    let recovered = 0;
    for (const room of [...this.#rooms.values()]) {
      try {
        const count = await room.repair();
        if (count > 0) {
          recovered += count;
          metrics.antiEntropyRepairs.inc(count);
          this.#log.warn(
            { docId: room.docId, operations: count },
            'recovered operations from the log',
          );
        }
      } catch (error) {
        this.#log.error({ err: error, docId: room.docId }, 'anti-entropy read failed');
      }
    }
    return recovered;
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

      // Collect before the snapshot, not after: the snapshot is what survives the
      // eviction, so this is the only moment where freeing tombstones becomes permanent
      // rather than being thrown away with the room. Measured without it, a document
      // opened for less than a collection interval was never compacted at all — and a
      // document nobody has open is exactly the one worth compacting.
      await this.#collectRoom(room).catch((error: unknown) => {
        this.#log.warn({ err: error, docId: documentId }, 'could not collect before eviction');
      });

      // Snapshot on the way out, so the next load starts from here rather than replaying
      // everything since the last threshold crossing.
      await room.snapshotNow().catch((error: unknown) => {
        this.#log.error({ err: error, docId: documentId }, 'failed to snapshot before eviction');
        return false;
      });
      this.#rooms.delete(documentId);
      dropped += 1;
    }
    return dropped;
  }

  #reportMetrics(): void {
    metrics.docsInMemory.set(this.#rooms.size);

    let pending = 0;
    let deleted = 0;
    let total = 0;
    for (const room of this.#rooms.values()) {
      pending += room.pendingCount;
      deleted += room.doc.deletedCount;
      total += room.doc.length + room.doc.deletedCount;
    }
    metrics.pendingOps.set(pending);
    metrics.tombstoneRatio.set(total === 0 ? 0 : deleted / total);
  }

  /**
   * Stops taking work and lets what is in flight finish.
   *
   * New connections are refused first, then the open ones are told why they are being
   * closed — a close code the client understands means it reconnects with backoff
   * instead of treating the disconnection as an error. Finally every room is flushed,
   * so an edit accepted a millisecond before the signal is still durable.
   */
  async close(): Promise<void> {
    this.#shuttingDown = true;
    clearInterval(this.#sweeper);
    clearInterval(this.#repairer);
    clearInterval(this.#collector);

    for (const socket of this.#wss.clients) {
      socket.close(CLOSE_CODES.shuttingDown, 'server shutting down');
    }
    await new Promise<void>((resolve, reject) => {
      this.#wss.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    for (const room of this.#rooms.values()) {
      await room.flush().catch((error: unknown) => {
        this.#log.error({ err: error, docId: room.docId }, 'failed to flush during shutdown');
      });
    }
    this.#rooms.clear();
    await this.#bus.close();
  }
}
