import { describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';

describe('@tandem/server', () => {
  it('answers /healthz with the protocol version it speaks', async () => {
    const app = buildApp({ instanceId: 'test' });
    const response = await app.fastify.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', protocolVersion: 1, instanceId: 'test' });
    await app.close();
  });

  it('rejects a nonsensical PORT instead of silently defaulting', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow(/PORT/);
  });

  it('gives every process a distinct instance id by default', () => {
    // Phase 5 uses this to ignore the server's own Redis broadcasts, so two processes
    // sharing one would echo each other's updates back to themselves.
    expect(loadConfig({}).instanceId).not.toBe(loadConfig({}).instanceId);
  });

  it('refuses to hand out a gateway before the server is listening', () => {
    const app = buildApp({ instanceId: 'test' });
    expect(() => app.gateway).toThrow(/listen/);
  });
});
