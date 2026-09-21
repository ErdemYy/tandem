import postgres from 'postgres';

import { createDb, type Database, type DbHandle } from './client.js';
import { runMigrations } from './migrate.js';

/**
 * A throwaway database per test file.
 *
 * Not a mock and not an in-memory stand-in: the write path's correctness rests on
 * PostgreSQL semantics — row locks, `ON CONFLICT`, advisory locks, transaction
 * visibility — and none of those can be tested against a fake. ADR-0005 exists because
 * of a subtlety in how a real sequence behaves; testing it against an imitation would
 * have proved nothing.
 *
 * Each file gets its own database so tests never see each other's rows and can run in
 * any order.
 */

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://tandem:tandem@localhost:5432/tandem';

export interface TestDb extends DbHandle {
  readonly db: Database;
  readonly url: string;
  readonly drop: () => Promise<void>;
}

function adminConnection(): postgres.Sql {
  return postgres(ADMIN_URL, { max: 1 });
}

/**
 * Creates a fresh database, migrates it, and hands back a handle plus a `drop`.
 *
 * Throws with an actionable message when Postgres is unreachable: an integration test
 * that silently turns into a no-op is worse than one that fails.
 */
export async function createTestDb(label: string): Promise<TestDb> {
  const name = `tandem_test_${label.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_${String(
    Math.floor(Math.random() * 1e9),
  )}`;

  const admin = adminConnection();
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end({ timeout: 5 });
    throw new Error(
      `could not create a test database at ${ADMIN_URL}. Is Postgres running? ` +
        `Start it with: docker compose up -d postgres`,
      { cause: error },
    );
  }
  await admin.end({ timeout: 5 });

  const url = ADMIN_URL.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
  const handle = createDb(url, { max: 5 });
  await runMigrations(handle.db);

  return {
    db: handle.db,
    url,
    close: handle.close,
    drop: async () => {
      await handle.close();
      const cleanup = adminConnection();
      // Terminate stragglers first: a connection left open by a failed test would keep
      // the database alive and leak it until someone noticed.
      await cleanup.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
      );
      await cleanup.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
      await cleanup.end({ timeout: 5 });
    },
  };
}
