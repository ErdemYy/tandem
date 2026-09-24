import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { PROTOCOL_VERSION } from '@tandem/protocol';
import Fastify, { type FastifyInstance } from 'fastify';

import { SESSION_COOKIE, resolveSession } from './auth/sessions.js';
import type { ClusterBus } from './cluster/bus.js';
import type { Database } from './db/client.js';
import type { WorkspaceVersionSnapshot } from './db/schema.js';
import { DocumentRepository } from './docs/repository.js';
import { DocumentStore } from './docs/store.js';
import { registerAuthRoutes } from './http/auth-routes.js';
import { registerCsrfGuard } from './http/csrf.js';
import { registerDocumentRoutes } from './http/document-routes.js';
import { metricsText } from './metrics/registry.js';
import { createLogger, type Logger } from './observability/logger.js';
import { Gateway } from './ws/gateway.js';
import { MemoryTicketStore, type TicketStore } from './ws/tickets.js';
import { WorkspaceFileStore } from './workspaces/file-store.js';
import { WorkspaceGateway } from './workspaces/gateway.js';
import { registerWorkspaceHttpRoutes } from './workspaces/http.js';
import { WorkspaceRepository } from './workspaces/repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './workspaces/tickets.js';
import type { WorkspaceBus } from './workspaces/bus.js';

export interface AppOptions {
  readonly instanceId: string;
  readonly db: Database;
  /** Origins allowed to make state-changing requests and to read the API. */
  readonly allowedOrigins: readonly string[];
  /** False only in local development over plain HTTP. */
  readonly secureCookies: boolean;
  readonly roomIdleMs?: number;
  /** Defaults to a bus that goes nowhere, which is correct for a single instance. */
  readonly bus?: ClusterBus;
  /** Defaults to in-process tickets, which is correct for a single instance. */
  readonly tickets?: TicketStore;
  /**
   * v2 cluster bus for workspace fan-out. Independent from the v1 `bus` because
   * v2 broadcasts a different envelope (per-file content ops, tree ops, workspace
   * presence). Defaults to a bus that goes nowhere.
   */
  readonly workspaceBus?: WorkspaceBus;
  /**
   * v2 ticket store. Kept separate from `tickets` so the two ticket namespaces do
   * not share a key space and a v1 ticket can never be accepted as a v2 one.
   */
  readonly workspaceTickets?: WorkspaceTicketStore;
  readonly logger?: Logger;
  readonly repairIntervalMs?: number;
}

export interface App {
  readonly fastify: FastifyInstance;
  readonly gateway: Gateway;
  readonly workspaceGateway: WorkspaceGateway;
  readonly repository: DocumentRepository;
  readonly store: DocumentStore;
  readonly tickets: TicketStore;
  readonly workspaceRepository: WorkspaceRepository;
  readonly workspaceStore: WorkspaceFileStore;
  readonly workspaceTickets: WorkspaceTicketStore;
  readonly logger: Logger;
  listen(options: { host: string; port: number }): Promise<string>;
  close(): Promise<void>;
}

/**
 * Builds the server without starting it, so tests can drive the HTTP side through
 * `inject()` and only bind a port when they need a real socket.
 *
 * The WebSocket server is attached to Fastify's underlying Node server rather than
 * running on its own port: one port is one thing for Caddy to route, and it is what
 * lets the browser reach `/ws` through the Vite dev proxy.
 */
export function buildApp(options: AppOptions): App {
  const logger = options.logger ?? createLogger(options.instanceId);
  const fastify = Fastify({ logger: false });
  const repository = new DocumentRepository(options.db);
  const store = new DocumentStore(options.db);
  const tickets = options.tickets ?? new MemoryTicketStore();
  const workspaceRepository = new WorkspaceRepository(options.db);
  const workspaceStore = new WorkspaceFileStore(options.db);
  const workspaceTickets = options.workspaceTickets ?? new MemoryWorkspaceTicketStore();

  void fastify.register(helmet, {
    // The client is served by Vite in development and by Caddy in production, not by
    // this process, so a content security policy here would only constrain API
    // responses nobody renders.
    contentSecurityPolicy: false,
  });
  void fastify.register(cors, {
    origin: [...options.allowedOrigins],
    // Without this the browser will not send the session cookie cross-origin, which is
    // exactly the setup in development: the client is on 5173 and the API on 3001.
    credentials: true,
  });
  void fastify.register(cookie);

  registerCsrfGuard(fastify, { allowedOrigins: options.allowedOrigins });

  // Resolve the session once per request. Routes read `request.user`; nothing else
  // looks at the cookie, so there is one place where a session becomes an identity.
  fastify.addHook('onRequest', async (request) => {
    const id = request.cookies[SESSION_COOKIE];
    if (id === undefined) return;
    const user = await resolveSession(options.db, id);
    if (user !== null) request.user = user;
  });

  fastify.get('/healthz', () => ({
    status: 'ok',
    protocolVersion: PROTOCOL_VERSION,
    instanceId: options.instanceId,
  }));

  /**
   * Prometheus scrape endpoint.
   *
   * Deliberately unauthenticated and deliberately not exposed by Caddy: in the compose
   * stack Prometheus reaches the instances on the internal network, and nothing
   * publishes this port. Operational numbers are not secrets, but they are a map of
   * the system, and there is no reason to hand one out.
   */
  fastify.get('/metrics', async (_request, reply) => {
    reply.header('content-type', 'text/plain; version=0.0.4');
    return reply.send(await metricsText());
  });

  registerAuthRoutes(fastify, { db: options.db, secureCookies: options.secureCookies });

  let gateway: Gateway | null = null;
  let workspaceGateway: WorkspaceGateway | null = null;

  registerDocumentRoutes(fastify, {
    repository,
    tickets,
    // Read from the room when the document is open, and from storage when it is not.
    // Either way the text comes from the server's replica rather than from a client.
    currentText: async (documentId) => {
      const room = gateway?.room(documentId);
      if (room !== undefined) {
        return { text: room.doc.toString(), sv: room.doc.versionVector() };
      }
      const loaded = await store.load(documentId, `version-reader:${options.instanceId}`);
      return { text: loaded.doc.toString(), sv: loaded.doc.versionVector() };
    },
  });

  /**
   * Version snapshot for a whole workspace: every non-tombstoned file, taken from
   * the room's in-memory replica when the file is loaded and from `WorkspaceFileStore`
   * otherwise. The version-taker is the server, not the client, so a saved version
   * is a picture of what the server actually holds — mirrors v1's `currentText`.
   */
  const currentWorkspaceFiles = async (
    workspaceId: string,
  ): Promise<WorkspaceVersionSnapshot | null> => {
    const files = await workspaceRepository.listFiles(workspaceId);
    if (files.length === 0) return { files: [] };
    const room = workspaceGateway?.room(workspaceId);
    const captured = await Promise.all(
      files.map(async (file) => {
        const inRoom = room?.docFor(file.id) ?? null;
        if (inRoom !== null) {
          return {
            fileId: file.id,
            path: file.path,
            language: file.language,
            text: inRoom.toString(),
            versionVector: inRoom.versionVector(),
          };
        }
        const loaded = await workspaceStore.load(file.id, `version-reader:${options.instanceId}`);
        return {
          fileId: file.id,
          path: file.path,
          language: file.language,
          text: loaded.doc.toString(),
          versionVector: loaded.doc.versionVector(),
        };
      }),
    );
    return { files: captured };
  };

  registerWorkspaceHttpRoutes(fastify, {
    repository: workspaceRepository,
    tickets: workspaceTickets,
    currentFiles: currentWorkspaceFiles,
  });

  return {
    fastify,
    repository,
    store,
    tickets,
    workspaceRepository,
    workspaceStore,
    workspaceTickets,
    logger,
    get gateway(): Gateway {
      if (gateway === null) throw new Error('gateway is only available after listen()');
      return gateway;
    },
    get workspaceGateway(): WorkspaceGateway {
      if (workspaceGateway === null) {
        throw new Error('workspaceGateway is only available after listen()');
      }
      return workspaceGateway;
    },
    async listen({ host, port }) {
      const address = await fastify.listen({ host, port });
      const v1 = new Gateway(fastify.server, {
        instanceId: options.instanceId,
        store,
        repository,
        tickets,
        logger,
        noServer: true,
        ...(options.bus === undefined ? {} : { bus: options.bus }),
        ...(options.roomIdleMs === undefined ? {} : { roomIdleMs: options.roomIdleMs }),
        ...(options.repairIntervalMs === undefined
          ? {}
          : { repairIntervalMs: options.repairIntervalMs }),
      });
      const v2 = new WorkspaceGateway(fastify.server, {
        instanceId: options.instanceId,
        repository: workspaceRepository,
        store: workspaceStore,
        tickets: workspaceTickets,
        logger,
        noServer: true,
        ...(options.workspaceBus === undefined ? {} : { bus: options.workspaceBus }),
        ...(options.roomIdleMs === undefined ? {} : { roomIdleMs: options.roomIdleMs }),
      });
      gateway = v1;
      workspaceGateway = v2;

      // Single upgrade router across both gateways. Two `new WebSocketServer(
      // { server, path })` on one HTTP server would each 400-abort any path
      // that does not match their own, so both gateways run in noServer mode
      // and we dispatch here.
      fastify.server.on('upgrade', (request, socket, head) => {
        const pathname = new URL(request.url ?? '/', 'http://x').pathname;
        if (pathname === '/ws') v1.handleUpgrade(request, socket, head);
        else if (pathname === '/ws2') v2.handleUpgrade(request, socket, head);
        else socket.destroy();
      });

      logger.info({ address }, 'listening');
      return address;
    },
    async close() {
      await gateway?.close();
      await workspaceGateway?.close();
      await fastify.close();
      await tickets.close();
      await workspaceTickets.close();
    },
  };
}
