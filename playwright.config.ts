import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the real stack: the Fastify server on 3001 and the Vite
 * client on 5173, with the client proxying `/ws` through to the server exactly as it
 * does in development.
 *
 * Retries are off locally on purpose. A collaborative editor that only converges on the
 * second attempt has a bug, and a retry would hide it.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI === undefined ? 0 : 1,
  reporter: process.env.CI === undefined ? [['list']] : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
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
  ],
});
