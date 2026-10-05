#!/usr/bin/env node
// Run the end-to-end suite against the real three-instance compose stack.
//
// `pnpm test:e2e` runs against the dev server — one process, which cannot exercise
// the cluster bus, Caddy's load balancing, cross-instance fan-out, or the chaos
// failover spec (it skips there). This script brings up deploy/compose.yml, waits
// for Caddy to answer, points the same suite at it with E2E_BASE_URL, and tears the
// stack down afterwards no matter how the run ends.
//
// Usage:
//   pnpm test:e2e:cluster                 run the whole suite against the stack
//   pnpm test:e2e:cluster e2e/chaos.spec.ts   pass args straight through to playwright
//   KEEP_STACK=1 pnpm test:e2e:cluster    leave the stack up afterwards for debugging
//
// Windows note: this is Node, not bash, so it runs the same from PowerShell. Docker
// Desktop must be running.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const composeFile = fileURLToPath(new URL('../deploy/compose.yml', import.meta.url));
const baseUrl = 'http://localhost';
const healthUrl = `${baseUrl}/healthz`;

// Fixed, obviously-fake secrets: this stack is thrown away at the end of the run and
// never faces the internet. A real deploy supplies these from a secret store.
const stackEnv = {
  ...process.env,
  TANDEM_DOMAIN: ':80',
  TANDEM_ORIGIN: baseUrl,
  POSTGRES_PASSWORD: 'e2e-cluster-postgres',
  GRAFANA_PASSWORD: 'e2e-cluster-grafana',
  // Empty on purpose — the agent endpoint stays in preview mode, which the suite
  // does not depend on.
  ANTHROPIC_API_KEY: '',
};

const composeArgs = ['compose', '-f', composeFile];

function docker(args, opts = {}) {
  const result = spawnSync('docker', args, {
    cwd: repoRoot,
    env: stackEnv,
    stdio: 'inherit',
    ...opts,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function waitForHealth(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  process.stdout.write('waiting for the stack to answer /healthz');
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl);
      if (res.ok) {
        process.stdout.write(' ok\n');
        return true;
      }
    } catch {
      // Not up yet — Caddy or the servers are still starting.
    }
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, 2000));
  }
  process.stdout.write(' timed out\n');
  return false;
}

function teardown() {
  if (process.env.KEEP_STACK === '1') {
    console.log('\nKEEP_STACK=1 — leaving the stack up. Tear down with:');
    console.log(`  docker compose -f "${composeFile}" down -v`);
    return;
  }
  console.log('\ntearing down the stack');
  // -v drops the throwaway volumes so the next run starts from a clean database,
  // which is also what keeps the fixed test password from colliding with a volume
  // an earlier run initialised with a different one.
  docker([...composeArgs, 'down', '-v']);
}

async function main() {
  // Pass-through args become the playwright target (a spec path, -g filter, etc.).
  const passthrough = process.argv.slice(2);

  console.log('building and starting the three-instance stack');
  const up = docker([...composeArgs, 'up', '-d', '--build']);
  if (up !== 0) {
    teardown();
    process.exit(up);
  }

  if (!(await waitForHealth())) {
    docker([...composeArgs, 'logs', '--tail', '40']);
    teardown();
    process.exit(1);
  }

  console.log(`running playwright against ${baseUrl}\n`);
  const test = spawnSync(
    'pnpm',
    ['exec', 'playwright', 'test', '--project=chromium', ...passthrough],
    {
      cwd: repoRoot,
      env: { ...stackEnv, E2E_BASE_URL: baseUrl },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );

  teardown();
  process.exit(test.status ?? 1);
}

main().catch((error) => {
  console.error(error);
  teardown();
  process.exit(1);
});
