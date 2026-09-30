import { Redis } from 'ioredis';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb, runMigrations } from './db/index.js';
import { MemoryLoginThrottle, RedisLoginThrottle, type LoginThrottle } from './http/throttle.js';
import { trackBusConnection } from './metrics/registry.js';
import { createLogger } from './observability/logger.js';
import { nullWorkspaceBus, redisWorkspaceBus, type WorkspaceBus } from './workspaces/bus.js';
import {
  MemoryWorkspaceTicketStore,
  RedisWorkspaceTicketStore,
  type WorkspaceTicketStore,
} from './workspaces/tickets.js';

const config = loadConfig();
const logger = createLogger(config.instanceId);
const { db, close: closeDb } = createDb(config.databaseUrl);

// In development the server migrates on startup, which keeps `pnpm dev` to one
// command. A deployment sets MIGRATE_ON_START=false and runs `migrate-only.js` once
// beforehand instead: three instances racing the same migration is safe in Postgres but
// it is still the wrong shape, and a failed migration should stop a deploy rather than
// take the fleet down with it.
if (process.env.MIGRATE_ON_START !== 'false') {
  await runMigrations(db);
}

let workspaceBus: WorkspaceBus = nullWorkspaceBus();
let workspaceTickets: WorkspaceTicketStore = new MemoryWorkspaceTicketStore();
let loginThrottle: LoginThrottle = new MemoryLoginThrottle();

if (config.redisUrl !== null) {
  workspaceBus = redisWorkspaceBus({
    url: config.redisUrl,
    onError: (error) => {
      logger.error({ err: error }, 'workspace cluster bus error');
    },
  });
  // Point the /metrics gauge at the live bus. Without this, tandem_bus_connected
  // reads 0 forever whether Redis is up or not, so the one alert the observability
  // dashboard would fire on a broken cluster fires all the time — which is worse
  // than useless, because operators learn to ignore it.
  trackBusConnection(workspaceBus.connected);
  // Tickets have to be shared: without sticky routing the socket can land on a
  // different instance from the one that issued the ticket, and every such
  // connection would be refused. Uses a dedicated Redis client so a blocking
  // command on one side never stalls the other.
  const ticketRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  ticketRedis.on('error', (error: unknown) => {
    logger.error({ err: error }, 'workspace ticket store error');
  });
  workspaceTickets = new RedisWorkspaceTicketStore(ticketRedis, {
    onError: (error) => {
      logger.error({ err: error }, 'could not redeem a workspace ticket');
    },
  });
  // Same reason as tickets: without a shared counter a brute-forcer with a
  // botnet gets 8 * N tries in the window. One Redis-backed counter closes
  // that. Own client — a blocked login should never queue behind pub/sub.
  const throttleRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  throttleRedis.on('error', (error: unknown) => {
    logger.error({ err: error }, 'login throttle store error');
  });
  loginThrottle = new RedisLoginThrottle(throttleRedis);
  logger.info('clustering enabled');
} else {
  logger.info('running as a single instance: no cluster bus');
}

const app = buildApp({
  instanceId: config.instanceId,
  db,
  allowedOrigins: config.allowedOrigins,
  secureCookies: config.secureCookies,
  workspaceBus,
  workspaceTickets,
  loginThrottle,
  agent: { apiKey: config.anthropicApiKey, model: config.anthropicModel },
  logger,
});

/**
 * Graceful shutdown.
 *
 * The gateway tells every client why it is closing, which is what makes them reconnect
 * with backoff instead of treating it as an error, and then flushes every room so an
 * edit accepted a millisecond before the signal is still durable.
 *
 * The timer is the honest part: if draining hangs, exiting late is worse than exiting
 * uncleanly, because an orchestrator will kill the process anyway and the delay only
 * extends the outage.
 */
let shuttingDown = false;
const SHUTDOWN_DEADLINE_MS = 15_000;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    const deadline = setTimeout(() => {
      logger.error('shutdown took too long, exiting anyway');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();

    void app
      .close()
      .then(() => closeDb())
      .then(() => {
        logger.info('shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'shutdown failed');
        process.exit(1);
      });
  });
}

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  logger.error({ err: error }, 'could not start');
  process.exit(1);
}
