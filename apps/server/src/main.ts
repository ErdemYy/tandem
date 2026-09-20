import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = buildApp();

try {
  await app.listen({ host: config.host, port: config.port });
  console.log(`tandem server listening on http://${config.host}:${config.port}`);
} catch (error) {
  console.error(error);
  process.exit(1);
}
