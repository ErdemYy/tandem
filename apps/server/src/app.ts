import Fastify, { type FastifyInstance } from 'fastify';

import { PROTOCOL_VERSION } from '@tandem/protocol';

/**
 * Builds the Fastify instance without starting it, so tests can drive it through
 * `app.inject()` instead of binding a real port.
 */
export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/healthz', () => ({
    status: 'ok',
    protocolVersion: PROTOCOL_VERSION,
  }));

  return app;
}
