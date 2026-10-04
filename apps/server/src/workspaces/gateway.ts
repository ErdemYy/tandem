import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';

import { CLOSE_CODES, LIMITS, type WorkspaceJoinMessage } from '@tandem/protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { nullWorkspaceBus, type WorkspaceBus } from './bus.js';
import type { WorkspaceFileStore } from './file-store.js';
import type { WorkspaceRepository } from './repository.js';
import { WorkspaceRoom } from './room.js';
import { WorkspaceConnection, type WorkspaceAuthorisation } from './connection.js';
import type { WorkspaceTicketStore } from './tickets.js';
import type { Logger } from '../observability/logger.js';
import {
  antiEntropyRepairs,
  docsInMemory,
  pendingOps,
  tombstoneRatio,
  wsConnections,
} from '../metrics/registry.js';

/**
 * The v2 gateway (ADR-0017).
 *
 * Attaches to Fastify's underlying HTTP server on `/ws2`, so it runs beside the
 * v1 gateway on `/ws` without either speaking the other's dialect. When v1 is
 * retired (Tur 3e), this becomes `/ws` and the doc gateway goes with it.
 *
 * Room lifecycle mirrors the v1 gateway: rooms are held in memory keyed by
 * `workspaceId`, loaded on first join, coalesced under the same load promise so
 * two joins do not each replay the log, and evicted after an idle period with a
 * snapshot of every open file on the way out. The bus is subscribed once and
 * dispatched to whichever room the message names.
 */

function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export interface WorkspaceGatewayOptions {
  readonly instanceId: string;
  readonly repository: WorkspaceRepository;
  readonly store: WorkspaceFileStore;
  readonly tickets: WorkspaceTicketStore;
  readonly logger: Logger;
  readonly bus?: WorkspaceBus;
  readonly roomIdleMs?: number;
  readonly sweepIntervalMs?: number;
  /** WS path; overridable so tests can attach several gateways to one process. */
  readonly path?: string;
  /**
   * When true, the gateway does not attach ws's upgrade listener to `server`.
   * `buildApp` uses this so v1 and v2 gateways can share one HTTP server; ws
   * otherwise 400-aborts every upgrade whose path does not match its own.
   */
  readonly noServer?: boolean;
}

export class WorkspaceGateway {
  readonly #wss: WebSocketServer;
  readonly #rooms = new Map<string, WorkspaceRoom>();
  readonly #loading = new Map<string, Promise<WorkspaceRoom>>();
  readonly #options: Required<Omit<WorkspaceGatewayOptions, 'bus'>> & { bus: WorkspaceBus };
  readonly #bus: WorkspaceBus;
  readonly #log: Logger;
  readonly #sweeper: ReturnType<typeof setInterval>;
  #shuttingDown = false;

  constructor(server: Server, options: WorkspaceGatewayOptions) {
    this.#options = {
      roomIdleMs: 60_000,
      sweepIntervalMs: 30_000,
      // Tur 3e-2 renamed the wire path to `/ws`; the default followed. In
      // production the caller runs in `noServer` mode and routes upgrades
      // itself (see `app.ts`), so this default only matters for tests and
      // one-off harnesses.
      path: '/ws',
      bus: options.bus ?? nullWorkspaceBus(),
      noServer: false,
      ...options,
    };
    this.#bus = this.#options.bus;
    this.#log = options.logger;

    // See `Gateway`: in noServer mode the caller routes upgrades. `maxPayload`
    // still applies — ws refuses oversize frames before they reach us.
    this.#wss = this.#options.noServer
      ? new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessageBytes })
      : new WebSocketServer({
          server,
          path: this.#options.path,
          maxPayload: LIMITS.maxMessageBytes,
        });

    this.#wss.on('connection', (socket: WebSocket) => {
      this.#attach(socket);
    });

    void this.#bus.subscribe((workspaceId, message) => {
      // Only dispatch when we hold the workspace. Loading it just to apply an
      // op nobody here is looking at would turn every instance into a replica
      // of every workspace.
      this.#rooms.get(workspaceId)?.applyBroadcast(message);
    });

    this.#bus.onReconnect(() => {
      this.#log.warn({ rooms: this.#rooms.size }, 'workspace bus reconnected');
      // Anti-entropy: any op we missed while the bus was down is still in
      // Postgres. Ask every loaded room to catch up from its own cursor. Fire
      // and forget — a failure logs and moves on rather than blocking the
      // subscriber callback ioredis is running us on.
      for (const [workspaceId, room] of this.#rooms) {
        void room.repair().then(
          (repaired) => {
            if (repaired.tree > 0 || repaired.file > 0) {
              antiEntropyRepairs.inc(repaired.tree + repaired.file);
              this.#log.info(
                { workspaceId, ...repaired },
                'workspace repaired after bus reconnect',
              );
            }
          },
          (error: unknown) => {
            this.#log.error({ err: error, workspaceId }, 'workspace repair failed');
          },
        );
      }
    });

    this.#sweeper = setInterval(() => {
      for (const room of this.#rooms.values()) room.sweepPresence();
      this.#collectDocGauges();
      void this.sweepIdleRooms();
    }, this.#options.sweepIntervalMs);
    this.#sweeper.unref();
  }

  /**
   * Walks every loaded doc on this instance to refresh gauges that would otherwise
   * never move — `pendingOps` is a point-in-time depth, and `tombstoneRatio` is a
   * running fraction of the doc's own history. Both are read off the CRDT, not
   * written by any single op, so they only reach Prometheus if something samples
   * them. The sweep tick is already walking rooms for presence; one more pass over
   * their files is cheap at this fan-out and keeps the gauge in step with reality
   * up to one sweep interval.
   */
  #collectDocGauges(): void {
    let pending = 0;
    let tombstones = 0;
    let visible = 0;
    for (const room of this.#rooms.values()) {
      for (const doc of room.loadedDocs()) {
        pending += doc.pendingCount;
        // Both measured in characters: `deletedCount` is tombstoned chars,
        // `length` is visible chars. `blockCount` is a block count (memory
        // shape) and would mix units if it stood in for either here.
        tombstones += doc.deletedCount;
        visible += doc.length;
      }
    }
    pendingOps.set(pending);
    // Deleted / all-ever-inserted. Zero on an instance that holds no content
    // yet — report 0 rather than NaN so the panel stays readable.
    const total = visible + tombstones;
    tombstoneRatio.set(total === 0 ? 0 : tombstones / total);
  }

  get roomCount(): number {
    return this.#rooms.size;
  }

  room(workspaceId: string): WorkspaceRoom | undefined {
    return this.#rooms.get(workspaceId);
  }

  /**
   * Handle an HTTP upgrade routed here by the caller. Only valid in noServer
   * mode. Delegates to ws so the code path is identical to attached mode.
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
    // Bookkeep the socket as one connection for the lifetime of this handler. The
    // decrement runs on either close or error — WebSocket close usually fires after
    // an error, but not always, so guard against a double count instead of relying
    // on that.
    wsConnections.inc();
    let counted = true;
    const decrement = (): void => {
      if (!counted) return;
      counted = false;
      wsConnections.dec();
    };

    const connection = new WorkspaceConnection(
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
        openRoom: (workspaceId) => this.#openRoom(workspaceId),
        onProgress: (which, versionVector) => {
          const workspaceId = which.workspaceId;
          const userId = which.userId;
          if (workspaceId === null || userId === null) return;
          void this.#options.repository
            .recordReplicaProgress(workspaceId, which.clientId, userId, versionVector)
            .catch(() => undefined);
        },
      },
    );

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        socket.close(CLOSE_CODES.badMessage, 'binary frames are not supported');
        return;
      }
      void connection.handleMessage(textOf(data)).catch((error: unknown) => {
        this.#log.error(
          { err: error, workspaceId: connection.workspaceId },
          'failed to handle a v2 message',
        );
        socket.close(CLOSE_CODES.internal, 'internal error');
      });
    });

    socket.on('close', () => {
      connection.handleClose();
      decrement();
    });
    socket.on('error', () => {
      connection.handleClose();
      decrement();
    });
  }

  async #authorise(join: WorkspaceJoinMessage): Promise<WorkspaceAuthorisation | null> {
    const ticket = await this.#options.tickets.redeem(join.ticket);
    if (ticket === null) return null;
    if (ticket.workspaceId !== join.workspaceId) return null;

    const owned = await this.#options.repository.claimReplica(
      ticket.workspaceId,
      join.clientId,
      ticket.userId,
    );
    if (!owned) return null;

    return { userId: ticket.userId, workspaceId: ticket.workspaceId, role: ticket.role };
  }

  async #openRoom(workspaceId: string): Promise<WorkspaceRoom> {
    const existing = this.#rooms.get(workspaceId);
    if (existing !== undefined) return existing;

    const inFlight = this.#loading.get(workspaceId);
    if (inFlight !== undefined) return inFlight;

    const load = WorkspaceRoom.load(
      workspaceId,
      `server:${this.#options.instanceId}`,
      { repository: this.#options.repository, store: this.#options.store },
      { instanceId: this.#options.instanceId, bus: this.#bus },
    )
      .then((room) => {
        this.#rooms.set(workspaceId, room);
        docsInMemory.set(this.#rooms.size);
        this.#log.info({ workspaceId }, 'workspace loaded into memory');
        return room;
      })
      .finally(() => {
        this.#loading.delete(workspaceId);
      });

    this.#loading.set(workspaceId, load);
    return load;
  }

  /**
   * Drops rooms that have been empty for longer than `roomIdleMs`, snapshotting
   * every loaded file first so the next load starts from disk rather than
   * replaying the log.
   */
  async sweepIdleRooms(now: number = Date.now()): Promise<number> {
    let dropped = 0;
    for (const [workspaceId, room] of [...this.#rooms]) {
      if (room.memberCount > 0 || now - room.lastActivity < this.#options.roomIdleMs) continue;
      await room.snapshotAll().catch((error: unknown) => {
        this.#log.error(
          { err: error, workspaceId },
          'failed to snapshot workspace before eviction',
        );
      });
      this.#rooms.delete(workspaceId);
      dropped += 1;
    }
    if (dropped > 0) docsInMemory.set(this.#rooms.size);
    return dropped;
  }

  async close(): Promise<void> {
    this.#shuttingDown = true;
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

    for (const room of this.#rooms.values()) {
      await room.flushAll().catch((error: unknown) => {
        this.#log.error(
          { err: error, workspaceId: room.workspaceId },
          'failed to flush workspace during shutdown',
        );
      });
    }
    this.#rooms.clear();
    await this.#bus.close();
  }
}
