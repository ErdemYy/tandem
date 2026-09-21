import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the development stack by default: the Fastify server on
 * 3001 and the Vite client on 5173, with the client proxying `/ws` through exactly as
 * it does in development.
 *
 * Setting E2E_BASE_URL points the same suite at an already-running deployment instead —
 * `docker compose -f deploy/compose.yml up` on http://localhost, or the real host.
 * Nothing is started or stopped in that mode. It is the same tests against three
 * instances behind a load balancer, which is the only way to find out whether the
 * cluster behaves like the single process the tests were written against.
 *
 * Retries are off locally on purpose. A collaborative editor that only converges on the
 * second attempt has a bug, and a retry would hide it.
 */
const externalBaseUrl = process.env.E2E_BASE_URL;
export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI === undefined ? 0 : 1,
  reporter: process.env.CI === undefined ? [['list']] : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: externalBaseUrl ?? 'http://localhost:5173',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer:
    externalBaseUrl === undefined
      ? [
          {
            command: 'pnpm --filter @tandem/server run dev',
            url: 'http://localhost:3001/healthz',
            reuseExistingServer: process.env.CI === undefined,
            stdout: 'pipe',
            stderr: 'pipe',
          },
          {
            command: 'pnpm --filter @tandem/web run dev',
            url: 'http://localhost:5173',
            reuseExistingServer: process.env.CI === undefined,
            stdout: 'pipe',
            stderr: 'pipe',
          },
        ]
      : [],
});
