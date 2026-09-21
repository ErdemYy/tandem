import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://tandem:tandem@localhost:5432/tandem',
  },
  // Migrations are generated and committed, never applied by guesswork at runtime.
  strict: true,
  verbose: true,
});
