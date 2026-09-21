export { createDb, type Database, type DbHandle } from './client.js';
export { runMigrations } from './migrate.js';
export * as schema from './schema.js';
export type { Document, DocOp, Role, User } from './schema.js';
