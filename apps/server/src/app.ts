import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { PROTOCOL_VERSION } from '@tandem/protocol';
import Fastify, { type FastifyInstance } from 'fastify';

import { SESSION_COOKIE, resolveSession } from './auth/sessions.js';
import type { Database } from './db/client.js';
import type { WorkspaceVersionSnapshot } from './db/schema.js';
import { registerAuthRoutes } from './http/auth-routes.js';
import { registerCsrfGuard } from './http/csrf.js';
import { metricsText } from './metrics/registry.js';
import { createLogger, type Logger } from './observability/logger.js';
import { WorkspaceFileStore } from './workspaces/file-store.js';
import { WorkspaceGateway } from './workspaces/gateway.js';
import { registerWorkspaceHttpRoutes } from './workspaces/http.js';
import { WorkspaceRepository } from './workspaces/repository.js';
import { MemoryWorkspaceTicketStore, type WorkspaceTicketStore } from './workspaces/tickets.js';
import type { WorkspaceBus } from './workspaces/bus.js';
import type { LoginThrottle } from './http/throttle.js';
import { registerAgentRoutes } from './agent/routes.js';

export interface AppOptions {
  readonly instanceId: string;
  readonly db: Database;
  /** Origins allowed to make state-changing requests and to read the API. */
  readonly allowedOrigins: readonly string[];
  /** False only in local development over plain HTTP. */
  readonly secureCookies: boolean;
  readonly roomIdleMs?: number;
  /**
   * Cluster bus for workspace fan-out. Defaults to a bus that goes nowhere, which
   * is correct for a single instance.
   */
  readonly workspaceBus?: WorkspaceBus;
  /** Defaults to in-process tickets, which is correct for a single instance. */
  readonly workspaceTickets?: WorkspaceTicketStore;
  /**
   * Login attempt throttle. Defaults to an in-memory counter, which is
   * correct for tests and single-instance dev. Production wires a
   * `RedisLoginThrottle` in `main.ts` so the limit is shared across every
   * instance.
   */
  readonly loginThrottle?: LoginThrottle;
  /**
   * Enables the workspace Agent endpoints. When `apiKey` is null the
   * endpoint refuses new sessions with 503 and the frontend keeps its
   * preview banner — the agent is a capability, not a hard requirement.
   */
  readonly agent?: {
    readonly apiKey: string | null;
    readonly model: string;
  };
  readonly logger?: Logger;
}

export interface App {
  readonly fastify: FastifyInstance;
  readonly workspaceGateway: WorkspaceGateway;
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
  // `trustProxy: true` makes `request.ip` read from X-Forwarded-For rather than the
  // socket peer. In production every request comes from Caddy on the internal network,
  // so without this the login throttle's `${request.ip}|${email}` key collapses onto a
  // single container IP and every login attempt for the same email shares one bucket
  // — a real user can be locked out by someone else's failed attempts.
  const fastify = Fastify({ logger: false, trustProxy: true });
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

  registerAuthRoutes(fastify, {
    db: options.db,
    secureCookies: options.secureCookies,
    ...(options.loginThrottle !== undefined ? { throttle: options.loginThrottle } : {}),
  });

  let workspaceGateway: WorkspaceGateway | null = null;

  /**
   * Version snapshot for a whole workspace: every non-tombstoned file, taken from
   * the room's in-memory replica when the file is loaded and from `WorkspaceFileStore`
   * otherwise. The version-taker is the server, not the client, so a saved version
   * is a picture of what the server actually holds.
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

  if (options.agent !== undefined) {
    registerAgentRoutes(fastify, {
      repository: workspaceRepository,
      apiKey: options.agent.apiKey,
      model: options.agent.model,
    });
  }

  return {
    fastify,
    workspaceRepository,
    workspaceStore,
    workspaceTickets,
    logger,
    get workspaceGateway(): WorkspaceGateway {
      if (workspaceGateway === null) {
        throw new Error('workspaceGateway is only available after listen()');
      }
      return workspaceGateway;
    },
    async listen({ host, port }) {
      const address = await fastify.listen({ host, port });
      const gateway = new WorkspaceGateway(fastify.server, {
        instanceId: options.instanceId,
        repository: workspaceRepository,
        store: workspaceStore,
        tickets: workspaceTickets,
        logger,
        noServer: true,
        ...(options.workspaceBus === undefined ? {} : { bus: options.workspaceBus }),
        ...(options.roomIdleMs === undefined ? {} : { roomIdleMs: options.roomIdleMs }),
      });
      workspaceGateway = gateway;

      // Route WebSocket upgrades to the gateway. It runs in `noServer` mode so the
      // `ws` library does not install its own 400-abort listener on the HTTP server
      // (which would kill anything we later want to run on this port too).
      fastify.server.on('upgrade', (request, socket, head) => {
        const pathname = new URL(request.url ?? '/', 'http://x').pathname;
        if (pathname === '/ws') gateway.handleUpgrade(request, socket, head);
        else socket.destroy();
      });

      logger.info({ address }, 'listening');
      return address;
    },
    async close() {
      await workspaceGateway?.close();
      await fastify.close();
      await workspaceTickets.close();
    },
  };
}
