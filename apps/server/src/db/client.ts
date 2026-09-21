import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from './schema.js';

/**
 * The database handle.
 *
 * `postgres-js` is used rather than `pg` because Drizzle's transaction support on it is
 * straightforward, and the write path leans on transactions heavily: the per-document
 * counter in ADR-0005 is only correct because the counter bump and the operation insert
 * happen in the same one.
 */
export type Database = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  readonly db: Database;
  readonly close: () => Promise<void>;
}

export function createDb(url: string, options: { max?: number } = {}): DbHandle {
  const sql = postgres(url, {
    max: options.max ?? 10,
    // Drizzle handles its own type parsing; leaving `postgres` to guess dates and
    // numbers as well produces two layers that disagree at the edges.
    transform: { undefined: null },
  });

  return {
    db: drizzle(sql, { schema }),
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}
