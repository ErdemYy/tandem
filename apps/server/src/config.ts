import { randomUUID } from 'node:crypto';

import { z } from 'zod';

/**
 * Configuration comes from the environment only — never from a file in the repo.
 *
 * Validated with zod like every other boundary. A server that starts with a missing
 * database URL and fails on the first request is worse than one that refuses to start.
 */
const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  /** Identifies this process. Phase 5 uses it to ignore its own Redis broadcasts. */
  INSTANCE_ID: z.string().min(1).optional(),
  /** Comma-separated origins allowed to call the API and open sockets. */
  ALLOWED_ORIGINS: z.string().default('http://localhost:5173'),
  /**
   * Optional. Without it the server runs as a single instance: no cross-instance
   * broadcast, and tickets held in this process. That is a valid deployment, not a
   * degraded one, so an absent URL is not an error.
   */
  REDIS_URL: z.string().min(1).optional(),
  /**
   * Optional Anthropic API key for the workspace's Agent panel. Absent means
   * the agent endpoint refuses new sessions with 503 and the panel keeps its
   * preview banner. Never checked in — comes from the deploy's secret store.
   */
  // Optional, but the compose file passes `${ANTHROPIC_API_KEY:-}` which lands here
  // as an empty string when the host has not set it — treat that the same as unset
  // so the agent panel just stays in preview mode.
  ANTHROPIC_API_KEY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(1).optional(),
  ),
  /** Model id used by the agent endpoint when the key is set. */
  ANTHROPIC_MODEL: z.string().min(1).default('claude-opus-4-7'),
});

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly databaseUrl: string;
  readonly instanceId: string;
  readonly allowedOrigins: string[];
  readonly secureCookies: boolean;
  readonly redisUrl: string | null;
  readonly anthropicApiKey: string | null;
  readonly anthropicModel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`invalid configuration — ${problems}`);
  }

  const config = parsed.data;
  return {
    host: config.HOST,
    port: config.PORT,
    nodeEnv: config.NODE_ENV,
    databaseUrl: config.DATABASE_URL,
    instanceId: config.INSTANCE_ID ?? randomUUID().slice(0, 8),
    redisUrl: config.REDIS_URL ?? null,
    allowedOrigins: config.ALLOWED_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    // Secure cookies require HTTPS, which local development over http://localhost does
    // not have. Anywhere else, a session cookie sent in the clear is a session given away.
    secureCookies: config.NODE_ENV === 'production',
    anthropicApiKey: config.ANTHROPIC_API_KEY ?? null,
    anthropicModel: config.ANTHROPIC_MODEL,
  };
}
