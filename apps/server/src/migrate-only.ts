import { loadConfig } from './config.js';
import { createDb, runMigrations } from './db/index.js';
import { createLogger } from './observability/logger.js';

/**
 * Applies migrations and exits.
 *
 * A deployment runs this once, before any instance starts. Migrating from inside the
 * server works for a single process and stops being the right shape the moment there
 * are three: they race, and although Postgres settles the race safely, a schema change
 * should be a deliberate step whose failure stops the deploy rather than something that
 * happens as a side effect of a restart.
 */
const config = loadConfig();
const logger = createLogger(config.instanceId);
const { db, close } = createDb(config.databaseUrl, { max: 1 });

try {
  await runMigrations(db);
  logger.info('migrations applied');
  await close();
  process.exit(0);
} catch (error) {
  logger.error({ err: error }, 'migrations failed');
  await close().catch(() => undefined);
  process.exit(1);
}
