/**
 * Configuration comes from the environment only — never from a file in the repo.
 * Phase 3 replaces this with a zod schema once there is a database URL and a session
 * secret to validate; for now it reads what the server actually needs.
 */
import { randomUUID } from 'node:crypto';

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly nodeEnv: string;
  /** Identifies this process. Phase 5 uses it to ignore its own Redis broadcasts. */
  readonly instanceId: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT ?? '3001';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT must be a valid TCP port, got: ${rawPort}`);
  }

  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    nodeEnv: env.NODE_ENV ?? 'development',
    instanceId: env.INSTANCE_ID ?? randomUUID().slice(0, 8),
  };
}
