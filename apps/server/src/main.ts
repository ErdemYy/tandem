import { Redis } from 'ioredis';

import { buildApp } from './app.js';
import { nullBus, redisBus, type ClusterBus } from './cluster/bus.js';
import { loadConfig } from './config.js';
import { createDb, runMigrations } from './db/index.js';
import { createLogger } from './observability/logger.js';
import { MemoryTicketStore, RedisTicketStore, type TicketStore } from './ws/tickets.js';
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

let bus: ClusterBus = nullBus();
let tickets: TicketStore = new MemoryTicketStore();
let workspaceBus: WorkspaceBus = nullWorkspaceBus();
let workspaceTickets: WorkspaceTicketStore = new MemoryWorkspaceTicketStore();

if (config.redisUrl !== null) {
  bus = redisBus({
    url: config.redisUrl,
    onError: (error) => {
      logger.error({ err: error }, 'cluster bus error');
    },
  });
  workspaceBus = redisWorkspaceBus({
    url: config.redisUrl,
    onError: (error) => {
      logger.error({ err: error }, 'workspace cluster bus error');
    },
  });
  const ticketRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  ticketRedis.on('error', (error: unknown) => {
    logger.error({ err: error }, 'ticket store error');
  });
  // Tickets have to be shared: without sticky routing the socket can land on a
  // different instance from the one that issued the ticket, and every such connection
  // would be refused.
  tickets = new RedisTicketStore(ticketRedis, {
    onError: (error) => {
      logger.error({ err: error }, 'could not redeem a ticket');
    },
  });
  // A dedicated Redis client for the workspace ticket store — the key namespace
  // (`tandem:ws-ticket:`) is different from v1's, but sharing a client would let
  // one side's blocking command stall the other.
  const workspaceTicketRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  workspaceTicketRedis.on('error', (error: unknown) => {
    logger.error({ err: error }, 'workspace ticket store error');
  });
  workspaceTickets = new RedisWorkspaceTicketStore(workspaceTicketRedis, {
    onError: (error) => {
      logger.error({ err: error }, 'could not redeem a workspace ticket');
    },
  });
  logger.info('clustering enabled');
} else {
  logger.info('running as a single instance: no cluster bus');
}

const app = buildApp({
  instanceId: config.instanceId,
  db,
  allowedOrigins: config.allowedOrigins,
  secureCookies: config.secureCookies,
  bus,
  tickets,
  workspaceBus,
  workspaceTickets,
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
