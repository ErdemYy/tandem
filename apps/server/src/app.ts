import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { PROTOCOL_VERSION } from '@tandem/protocol';
import Fastify, { type FastifyInstance } from 'fastify';

import { SESSION_COOKIE, resolveSession } from './auth/sessions.js';
import type { ClusterBus } from './cluster/bus.js';
import type { Database } from './db/client.js';
import { DocumentRepository } from './docs/repository.js';
import { DocumentStore } from './docs/store.js';
import { registerAuthRoutes } from './http/auth-routes.js';
import { registerCsrfGuard } from './http/csrf.js';
import { registerDocumentRoutes } from './http/document-routes.js';
import { metricsText } from './metrics/registry.js';
import { createLogger, type Logger } from './observability/logger.js';
import { Gateway } from './ws/gateway.js';
import { MemoryTicketStore, type TicketStore } from './ws/tickets.js';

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
  readonly logger?: Logger;
  readonly repairIntervalMs?: number;
}

export interface App {
  readonly fastify: FastifyInstance;
  readonly gateway: Gateway;
  readonly repository: DocumentRepository;
  readonly store: DocumentStore;
  readonly tickets: TicketStore;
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

  return {
    fastify,
    repository,
    store,
    tickets,
    logger,
    get gateway(): Gateway {
      if (gateway === null) throw new Error('gateway is only available after listen()');
      return gateway;
    },
    async listen({ host, port }) {
      const address = await fastify.listen({ host, port });
      gateway = new Gateway(fastify.server, {
        instanceId: options.instanceId,
        store,
        repository,
        tickets,
        logger,
        ...(options.bus === undefined ? {} : { bus: options.bus }),
        ...(options.roomIdleMs === undefined ? {} : { roomIdleMs: options.roomIdleMs }),
        ...(options.repairIntervalMs === undefined
          ? {}
          : { repairIntervalMs: options.repairIntervalMs }),
      });
      logger.info({ address }, 'listening');
      return address;
    },
    async close() {
      await gateway?.close();
      await fastify.close();
      await tickets.close();
    },
  };
}
