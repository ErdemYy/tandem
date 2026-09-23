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
 * The database schema, following PROJECT_PLAN.md section 9 with the amendments in
 * ADR-0005 (the per-document operation counter) and one addition the plan omitted:
 * a `sessions` table, which section 11 requires but section 9 does not define.
 */

/** Case-insensitive text. Email addresses must not differ only by case. */
const citext = customType<{ data: string }>({
  dataType: () => 'citext',
});

/** Raw bytes. Snapshots are `encodeState()` output, which is binary from Phase 6 on. */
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
 * Section 11 of the plan calls for a server-side session record but section 9 never
 * defines the table. Without one, "log out everywhere" and revoking a stolen cookie are
 * both impossible, which is most of the reason to prefer sessions over a bare JWT.
 *
 * The cookie carries only the id; there is nothing in it worth forging.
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

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references((): AnyPgColumn => users.id),
    title: text('title').notNull().default('Untitled'),
    /**
     * Hands out `global_seq` values for this document's operations (ADR-0005).
     *
     * Incremented inside the same transaction that writes the operations, so the row
     * lock serialises concurrent writers and counter order *is* commit order. A shared
     * `bigserial` hands out its value at INSERT time rather than at COMMIT time and so
     * promises neither — which is what makes the anti-entropy cursor in section 8.3
     * unsafe as the plan describes it.
     */
    opCounter: bigint('op_counter', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [index('documents_owner').on(table.ownerId)],
);

export const documentMembers = pgTable(
  'document_members',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'editor', 'viewer'] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.userId] }),
    // Listing "documents shared with me" reads by user, which the primary key's
    // leading column cannot serve.
    index('document_members_user').on(table.userId),
  ],
);

export const shareLinks = pgTable(
  'share_links',
  {
    /** High-entropy random. This token *is* the credential. */
    token: text('token').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['editor', 'viewer'] }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('share_links_document').on(table.documentId)],
);

/**
 * Binds a replica id to the user who owns it.
 *
 * Without this, a connection could claim any `clientId` and write operations under
 * another user's replica — corrupting that replica's gapless `seq` sequence, and doing
 * it under someone else's name.
 */
/**
 * A comment on a range of the document.
 *
 * The anchor is a pair of `OpRef`s — CRDT identities, not offsets — so the comment stays
 * on its words while other people edit around it. Resolving one back to a position is
 * the same operation that places a collaborator's cursor.
 *
 * `quoted` is the text as it read when the comment was written, and it is not
 * redundant. An anchor stops resolving once its characters are deleted and then
 * collected (ADR-0011), and a comment whose subject has been deleted is semantically
 * orphaned anyway — collection only makes that permanent. The quote is what lets it stay
 * readable instead of becoming a comment about nothing.
 */
export const comments = pgTable(
  'comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    body: text('body').notNull(),
    /** `{ start: OpRef, end: OpRef }`. Stored whole because nothing queries inside it. */
    anchor: jsonb('anchor').notNull().$type<CommentAnchor>(),
    quoted: text('quoted').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => users.id),
  },
  (table) => [index('comments_document').on(table.documentId, table.createdAt)],
);

export const docReplicas = pgTable(
  'doc_replicas',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * The last version vector this replica reported holding.
     *
     * A truthful lower bound, taken from what the replica itself says on `join` and on
     * every ping. Tombstone collection takes the element-wise minimum across replicas,
     * so anything optimistic here would collect characters somebody still has — which is
     * the one failure this whole mechanism must not produce (ADR-0011).
     */
    versionVector: jsonb('version_vector').$type<Record<string, number>>().notNull().default({}),
    /**
     * When this replica last said anything.
     *
     * Replicas are minted per browser tab and never come back once the tab closes, so
     * without this the frontier would be held at zero for ever by a tab opened once, in
     * a document nobody has touched since.
     */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.clientId] }),
    index('doc_replicas_last_seen_idx').on(table.documentId, table.lastSeenAt),
  ],
);

/**
 * The append-only operation log.
 *
 * `global_seq` comes from `documents.op_counter`, not from a sequence — see ADR-0005.
 * `id` exists only to give every row an identity; ordering never uses it.
 */
export const docOps = pgTable(
  'doc_ops',
  {
    id: bigserial('id', { mode: 'number' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    globalSeq: bigint('global_seq', { mode: 'number' }).notNull(),
    kind: text('kind', { enum: ['ins', 'del'] }).notNull(),
    clientId: text('client_id').notNull(),
    /** The insert's `seq`. Null for deletes, which consume none. */
    clientSeq: integer('client_seq'),
    payload: jsonb('payload').notNull().$type<InsertOp | DeleteRange[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.globalSeq] }),
    // An insert is identified by (document, client, seq), so a retransmission collides
    // here and is dropped by ON CONFLICT DO NOTHING rather than duplicated.
    uniqueIndex('doc_ops_ins_uniq')
      .on(table.documentId, table.clientId, table.clientSeq)
      .where(sql`kind = 'ins'`),
  ],
);

/** Compaction snapshots, so loading a long-lived document is not a full replay. */
export const docSnapshots = pgTable(
  'doc_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    upToGlobal: bigint('up_to_global', { mode: 'number' }).notNull(),
    state: bytea('state').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('doc_snapshots_latest').on(table.documentId, table.upToGlobal)],
);

/** User-visible version history. Phase 4 builds the UI; the table belongs to the schema. */
export const docVersions = pgTable(
  'doc_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    versionVector: jsonb('version_vector').notNull().$type<Record<string, number>>(),
    text: text('text').notNull(),
    label: text('label'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('doc_versions_document').on(table.documentId, table.createdAt)],
);

// =================================================================================
// Workspaces (ADR-0015, ADR-0016, ADR-0017)
//
// v2 tables land alongside the v1 tables above. Server code migrates in steps —
// this turn brings the schema and the repository; later turns migrate the room, the
// WebSocket handlers, and the HTTP routes. Nothing here is wired into the running
// server yet.
//
// Naming convention: `workspaces` mirrors `documents`, `workspace_files` names the
// per-file bookkeeping, `file_ops` and `file_tree_ops` split the two op streams
// (content per file, tree per workspace), and `workspace_replicas` carries the VV.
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
     * argument as `documents.opCounter` (ADR-0005), only scoped to tree ops.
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
    /** Per-file counter, same shape as `documents.op_counter`. */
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
 * Same shape as `docOps` but keyed on `file_id`. The per-file counter comes from
 * `workspaceFiles.opCounter`; anti-entropy scans by `(fileId, opCounter)`.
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
 * One stream per workspace — creates, renames, language changes, deletes. Persisted
 * so anti-entropy replays them in commit order. `payload` is a `FileTreeOp` from
 * `@tandem/crdt`, stored whole.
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

/** Per-workspace replica progress. Same shape as `docReplicas`, workspace-scoped. */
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
 * single file's CRDT, not across files (ADR-0016). `quoted` is preserved for the
 * same reason as `comments.quoted`: once the anchor's characters have been
 * collected (ADR-0011) the comment stops resolving to a position, and the quote
 * is what lets it stay readable instead of becoming a comment about nothing.
 *
 * `workspaceId` is stored alongside `fileId` even though `fileId` is globally
 * unique — it lets the "does the caller have access here?" check use the pair
 * without an extra join, and it makes cross-workspace forgery impossible at the
 * schema level (ON DELETE CASCADE on the workspace also cleans the comments up).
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
 * that produced each one — same rationale as `docVersions.text`, extended over
 * the file tree. Stored whole (`jsonb`) because restoring reads it whole and
 * nothing queries inside it.
 *
 * Auto-throttling matches v1: at most one automatic version per interval, checked
 * against `latestVersionAt(workspaceId)`. A named version bypasses the throttle.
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

/** Per-file compaction snapshots. Same rationale as `docSnapshots`, file-scoped. */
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
export type Document = typeof documents.$inferSelect;
export type DocOp = typeof docOps.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type WorkspaceFile = typeof workspaceFiles.$inferSelect;
export type FileOp = typeof fileOps.$inferSelect;
export type FileTreeOpRow = typeof fileTreeOps.$inferSelect;
