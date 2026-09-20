import Fastify, { type FastifyInstance } from 'fastify';

import { PROTOCOL_VERSION } from '@tandem/protocol';

import { Gateway } from './ws/gateway.js';

export interface AppOptions {
  readonly instanceId: string;
  readonly roomIdleMs?: number;
}

export interface App {
  readonly fastify: FastifyInstance;
  readonly gateway: Gateway;
  listen(options: { host: string; port: number }): Promise<string>;
  close(): Promise<void>;
}

/**
 * Builds the server without starting it, so tests can drive the HTTP side through
 * `inject()` and the WebSocket side through a real port only when they need to.
 *
 * The WebSocket server is attached to Fastify's underlying Node server rather than
 * running on its own port: one port means one thing for Caddy to route in Phase 5, and
 * it is also what lets the browser reach `/ws` through the Vite dev proxy.
 */
export function buildApp(options: AppOptions): App {
  const fastify = Fastify({ logger: false });

  fastify.get('/healthz', () => ({
    status: 'ok',
    protocolVersion: PROTOCOL_VERSION,
    instanceId: options.instanceId,
  }));

  let gateway: Gateway | null = null;

  return {
    fastify,
    get gateway(): Gateway {
      if (gateway === null) throw new Error('gateway is only available after listen()');
      return gateway;
    },
    async listen({ host, port }) {
      const address = await fastify.listen({ host, port });
      gateway = new Gateway(fastify.server, {
        instanceId: options.instanceId,
        ...(options.roomIdleMs === undefined ? {} : { roomIdleMs: options.roomIdleMs }),
      });
      return address;
    },
    async close() {
      await gateway?.close();
      await fastify.close();
    },
  };
}
