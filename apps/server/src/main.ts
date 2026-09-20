import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = buildApp({ instanceId: config.instanceId });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    // Graceful shutdown proper — draining pending writes and telling clients why —
    // arrives in Phase 5. Closing the sockets deliberately is already better than
    // letting the process die underneath them.
    void app.close().then(() => process.exit(0));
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
