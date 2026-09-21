import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb, runMigrations } from './db/index.js';

const config = loadConfig();
const { db, close: closeDb } = createDb(config.databaseUrl);

// Migrations run at startup rather than in a separate step. With one server this is
// simpler and safe; Phase 5 moves it to a job that runs once before the instances start,
// because three servers racing the same migration is not something to find out in
// production.
await runMigrations(db);

const app = buildApp({
  instanceId: config.instanceId,
  db,
  allowedOrigins: config.allowedOrigins,
  secureCookies: config.secureCookies,
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Closing the gateway flushes anything inside the last write window, so an edit
    // that was accepted a millisecond before the signal is not lost.
    void app
      .close()
      .then(() => closeDb())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

try {
  await app.listen({ host: config.host, port: config.port });
  console.log(
    `tandem server ${config.instanceId} listening on http://${config.host}:${String(config.port)}`,
  );
} catch (error) {
  console.error(error);
  process.exit(1);
}
