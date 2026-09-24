import {
  bigint,
  bigserial,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import type { DeleteRange, FileTreeOp, InsertOp, OpRef } from '@tandem/crdt';

/** Where a comment is attached: the two ends of the range it was made on. */
export interface CommentAnchor {
  readonly start: OpRef;
  readonly end: OpRef;
}

/**
 * The database schema for the workspace model (ADR-0015, ADR-0016, ADR-0017).
 *
 * The original single-document tables (`documents`, `doc_ops`, and friends) shipped
 * in Phase 3 and were replaced wholesale by workspaces. Their DROP is migration
 * 0005, produced when this file was cut down.
 */

/** Case-insensitive text. Email addresses must not differ only by case. */
const citext = customType<{ data: string }>({
  dataType: () => 'citext',
});

/** Raw bytes. Snapshots are `encodeState()` output. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: citext('email').notNull().unique(),
  /** argon2id. Never a plain hash, never reversible. */
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Server-side sessions.
 *
 * Without one, "log out everywhere" and revoking a stolen cookie are both
 * impossible, which is most of the reason to prefer sessions over a bare JWT. The
 * cookie carries only the id; there is nothing in it worth forging.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('sessions_user').on(table.userId)],
);

// =================================================================================
// Workspaces (ADR-0015, ADR-0016, ADR-0017)
//
// Naming convention: `workspaces` names a bag of files (was `documents`), plus a
// per-file bookkeeping row in `workspace_files`. `file_ops` and `file_tree_ops`
// split the two op streams — content per file, tree per workspace — and
// `workspace_replicas` carries the version vector for tombstone collection.
// =================================================================================

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    title: text('title').notNull().default('Untitled workspace'),
    /**
     * Hands out `op_counter` values for this workspace's **file-tree** op stream
     * (ADR-0016). Content ops carry their own per-file counter — see
     * `workspaceFiles.opCounter` — so the two streams are independent.
     *
     * Same "the row lock serialises writers, counter order *is* commit order"
     * argument as the original op counter (ADR-0005), scoped to tree ops.
     */
    treeCounter: bigint('tree_counter', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [index('workspaces_owner').on(table.ownerId)],
);

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'editor', 'viewer'] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index('workspace_members_user').on(table.userId),
  ],
);

export const workspaceShareLinks = pgTable(
  'workspace_share_links',
  {
    token: text('token').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['editor', 'viewer'] }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('workspace_share_links_workspace').on(table.workspaceId)],
);

/**
 * One row per file in a workspace, tombstones included (ADR-0016).
 *
 * The columns are a flattened `FileRecord` from `@tandem/crdt/file-tree`:
 * `path`/`language` values are the current LWW-register values, and the
 * `*Lamport`/`*Client` columns are the register keys. Delete is a single flag with
 * its own LWW stamp so two concurrent deletes converge on the same `deletedAt`.
 *
 * The primary key is a client-supplied opaque `id` — 128 bits of entropy from
 * `crypto.randomUUID()`. It never changes; rename does not create a new file.
 */
export const workspaceFiles = pgTable(
  'workspace_files',
  {
    id: text('id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').notNull(),
    /** Per-file content-op counter (ADR-0005 for the argument). */
    opCounter: bigint('op_counter', { mode: 'number' }).notNull().default(0),
    path: text('path').notNull(),
    pathLamport: bigint('path_lamport', { mode: 'number' }).notNull(),
    pathClient: text('path_client').notNull(),
    language: text('language'),
    languageLamport: bigint('language_lamport', { mode: 'number' }).notNull(),
    languageClient: text('language_client').notNull(),
    deleted: text('deleted', { enum: ['no', 'yes'] })
      .notNull()
      .default('no'),
    deletedLamport: bigint('deleted_lamport', { mode: 'number' }),
    deletedClient: text('deleted_client'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('workspace_files_workspace').on(table.workspaceId)],
);

/**
 * The append-only log of content ops, scoped per file.
 *
 * The per-file counter comes from `workspaceFiles.opCounter`; anti-entropy scans
 * by `(fileId, opCounter)`.
 */
export const fileOps = pgTable(
  'file_ops',
  {
    id: bigserial('id', { mode: 'number' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => workspaceFiles.id, { onDelete: 'cascade' }),
    opCounter: bigint('op_counter', { mode: 'number' }).notNull(),
    kind: text('kind', { enum: ['ins', 'del'] }).notNull(),
    clientId: text('client_id').notNull(),
    clientSeq: integer('client_seq'),
    payload: jsonb('payload').notNull().$type<InsertOp | DeleteRange[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.fileId, table.opCounter] }),
    // Secondary index for workspace-scoped catch-ups (rare; per-file is the hot path).
    index('file_ops_workspace').on(table.workspaceId, table.opCounter),
    // A retransmitted insert lands on the same (file, client, seq) triple.
    uniqueIndex('file_ops_ins_uniq')
      .on(table.fileId, table.clientId, table.clientSeq)
      .where(sql`kind = 'ins'`),
  ],
);

/**
 * The append-only log of file-tree ops (ADR-0016).
 *
 * One stream per workspace — creates, renames, language changes, deletes.
 */
export const fileTreeOps = pgTable(
  'file_tree_ops',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    opCounter: bigint('op_counter', { mode: 'number' }).notNull(),
    clientId: text('client_id').notNull(),
    /** The client's `seq` for causality tracking — same as content ops. */
    clientSeq: integer('client_seq').notNull(),
    payload: jsonb('payload').notNull().$type<FileTreeOp>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.opCounter] })],
);

/**
 * Per-workspace replica progress.
 *
 * The `versionVector` is a truthful lower bound, taken from what the replica itself
 * says on `workspace.join` and on every ping. Tombstone collection takes the
 * element-wise minimum across replicas, so anything optimistic here would collect
 * characters somebody still has — which is the one failure this whole mechanism
 * must not produce (ADR-0011).
 */
export const workspaceReplicas = pgTable(
  'workspace_replicas',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    versionVector: jsonb('version_vector').$type<Record<string, number>>().notNull().default({}),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.clientId] }),
    index('workspace_replicas_last_seen').on(table.workspaceId, table.lastSeenAt),
  ],
);

/**
 * A comment on a range of a file inside a workspace.
 *
 * Comments are per-file — the anchor is a pair of `OpRef`s that resolve inside a
 * single file's CRDT, not across files (ADR-0016). `quoted` is preserved so a
 * comment whose anchor's characters have been collected (ADR-0011) can still be
 * read rather than becoming a comment about nothing.
 *
 * `workspaceId` is stored alongside `fileId` even though `fileId` is globally
 * unique — it lets the access check use the pair without an extra join, and it
 * makes cross-workspace forgery impossible at the schema level (ON DELETE CASCADE
 * on the workspace also cleans the comments up).
 */
export const workspaceComments = pgTable(
  'workspace_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => workspaceFiles.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    body: text('body').notNull(),
    anchor: jsonb('anchor').notNull().$type<CommentAnchor>(),
    quoted: text('quoted').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => users.id),
  },
  (table) => [index('workspace_comments_file').on(table.fileId, table.createdAt)],
);

/** One file's contribution to a workspace version — the state at that moment. */
export interface WorkspaceVersionFile {
  readonly fileId: string;
  readonly path: string;
  readonly language: string | null;
  readonly text: string;
  readonly versionVector: Record<string, number>;
}

/** A workspace-scoped named snapshot: everything the tree held at a moment. */
export interface WorkspaceVersionSnapshot {
  readonly files: readonly WorkspaceVersionFile[];
}

/**
 * A user-visible version of a whole workspace.
 *
 * The snapshot is the text of every non-tombstoned file plus the version vector
 * that produced each one, extended over the file tree. Stored whole (`jsonb`)
 * because restoring reads it whole and nothing queries inside it.
 *
 * Auto-throttling: at most one automatic version per interval, checked against
 * `latestVersionAt(workspaceId)`. A named version bypasses the throttle.
 */
export const workspaceVersions = pgTable(
  'workspace_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    label: text('label'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    snapshot: jsonb('snapshot').notNull().$type<WorkspaceVersionSnapshot>(),
  },
  (table) => [index('workspace_versions_workspace').on(table.workspaceId, table.createdAt)],
);

/** Per-file compaction snapshots so loading a long-lived file is not a full replay. */
export const fileSnapshots = pgTable(
  'file_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => workspaceFiles.id, { onDelete: 'cascade' }),
    upTo: bigint('up_to', { mode: 'number' }).notNull(),
    state: bytea('state').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('file_snapshots_latest').on(table.fileId, table.upTo)],
);

export type Role = 'owner' | 'editor' | 'viewer';
export type User = typeof users.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type WorkspaceFile = typeof workspaceFiles.$inferSelect;
export type FileOp = typeof fileOps.$inferSelect;
export type FileTreeOpRow = typeof fileTreeOps.$inferSelect;
