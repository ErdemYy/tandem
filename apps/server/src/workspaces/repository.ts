import { randomBytes } from 'node:crypto';

import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';

import type { FileTreeOp } from '@tandem/crdt';

import type { Database } from '../db/client.js';
import {
  fileTreeOps,
  users,
  workspaceFiles,
  workspaceMembers,
  workspaceReplicas,
  workspaceShareLinks,
  workspaces,
  type Role,
} from '../db/schema.js';

/**
 * Workspaces, files, and the file-tree op log.
 *
 * The API mirrors `DocumentRepository` where the shapes overlap (roles, listing,
 * soft delete) and is scoped to files + the tree CRDT where they diverge (ADR-0015,
 * ADR-0016, ADR-0017). Access is resolved through `workspace_members` alone — the
 * owner gets a row there when the workspace is created — so there is one place for
 * an authorisation bug to hide, not two rules that can disagree.
 *
 * Content ops (`file_ops`) are added by a follow-up turn. This one covers the
 * workspace itself, membership, the file-tree op stream and per-workspace replica
 * progress.
 */

export interface WorkspaceSummary {
  readonly id: string;
  readonly title: string;
  readonly role: Role;
  readonly ownerName: string;
  readonly updatedAt: Date;
}

/** The workspace as `/workspaces/:id` returns it. Same shape as the listing row, minus the role. */
export interface WorkspaceRecord {
  readonly id: string;
  readonly title: string;
  readonly ownerId: string;
  readonly updatedAt: Date;
}

export interface WorkspaceFileSummary {
  readonly id: string;
  readonly path: string;
  readonly language: string | null;
  readonly opCounter: number;
}

/**
 * A tree op with the counter the server assigned when it wrote it. Returned so the
 * caller can broadcast the counter to peers via the cluster bus (ADR-0007) and
 * update its own anti-entropy cursor without a second query.
 */
export interface StoredTreeOp {
  readonly opCounter: number;
  readonly clientId: string;
  readonly clientSeq: number;
  readonly payload: FileTreeOp;
  readonly createdAt: Date;
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export function canEdit(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.editor;
}

export class WorkspaceRepository {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  // ------------------------------------------------------------ workspaces

  async create(ownerId: string, title: string): Promise<{ id: string; title: string }> {
    return this.#db.transaction(async (tx) => {
      const [created] = await tx.insert(workspaces).values({ ownerId, title }).returning();
      if (created === undefined) throw new Error('could not create workspace');
      await tx
        .insert(workspaceMembers)
        .values({ workspaceId: created.id, userId: ownerId, role: 'owner' });
      return { id: created.id, title: created.title };
    });
  }

  /** The user's role on a workspace, or null if they have no access at all. */
  async roleOf(workspaceId: string, userId: string): Promise<Role | null> {
    const [row] = await this.#db
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          isNull(workspaces.deletedAt),
        ),
      )
      .limit(1);
    return row?.role ?? null;
  }

  async listForUser(userId: string): Promise<WorkspaceSummary[]> {
    const rows = await this.#db
      .select({
        id: workspaces.id,
        title: workspaces.title,
        role: workspaceMembers.role,
        ownerName: users.displayName,
        updatedAt: workspaces.updatedAt,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .innerJoin(users, eq(users.id, workspaces.ownerId))
      .where(and(eq(workspaceMembers.userId, userId), isNull(workspaces.deletedAt)))
      .orderBy(desc(workspaces.updatedAt));
    return rows;
  }

  async rename(workspaceId: string, title: string): Promise<void> {
    await this.#db
      .update(workspaces)
      .set({ title, updatedAt: new Date() })
      .where(eq(workspaces.id, workspaceId));
  }

  async softDelete(workspaceId: string): Promise<void> {
    await this.#db
      .update(workspaces)
      .set({ deletedAt: new Date() })
      .where(eq(workspaces.id, workspaceId));
  }

  // ------------------------------------------------------------ members

  async setMemberRole(workspaceId: string, userId: string, role: Role): Promise<void> {
    await this.#db
      .insert(workspaceMembers)
      .values({ workspaceId, userId, role })
      .onConflictDoUpdate({
        target: [workspaceMembers.workspaceId, workspaceMembers.userId],
        set: { role },
      });
  }

  async removeMember(workspaceId: string, userId: string): Promise<void> {
    await this.#db.delete(workspaceMembers).where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        // The owner cannot be removed from their own workspace; there would be nobody
        // left who could manage it.
        sql`${workspaceMembers.role} <> 'owner'`,
      ),
    );
  }

  async listMembers(
    workspaceId: string,
  ): Promise<{ userId: string; email: string; displayName: string; role: Role }[]> {
    return this.#db
      .select({
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId));
  }

  /** Looks up a user by their email address. Used when inviting by email. */
  async findUserByEmail(email: string): Promise<{ id: string } | null> {
    const [row] = await this.#db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return row ?? null;
  }

  /** The workspace row itself. Returns null for a workspace that has been soft-deleted. */
  async getSummary(workspaceId: string): Promise<WorkspaceRecord | null> {
    const [row] = await this.#db
      .select({
        id: workspaces.id,
        title: workspaces.title,
        ownerId: workspaces.ownerId,
        updatedAt: workspaces.updatedAt,
      })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.deletedAt)))
      .limit(1);
    return row ?? null;
  }

  // ------------------------------------------------------------ share links

  /**
   * Creates a share link.
   *
   * The token is 256 bits from `crypto.randomBytes` because it *is* the credential —
   * anyone holding it gets the role it names. Short or guessable tokens turn an
   * "unlisted" workspace into a public one. Same argument as `shareLinks` for v1.
   */
  async createShareLink(
    workspaceId: string,
    createdBy: string,
    role: 'editor' | 'viewer',
    expiresAt: Date | null,
  ): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.#db
      .insert(workspaceShareLinks)
      .values({ token, workspaceId, role, createdBy, expiresAt });
    return token;
  }

  /**
   * Redeems a share link, granting membership. Never downgrades an existing role.
   *
   * If the caller is already a member with an equal or greater role than the link's
   * role, the existing role is returned unchanged; otherwise their role is upgraded.
   * A link to a soft-deleted workspace is treated as invalid.
   */
  async acceptShareLink(
    token: string,
    userId: string,
  ): Promise<{ workspaceId: string; role: Role } | null> {
    const [link] = await this.#db
      .select({
        workspaceId: workspaceShareLinks.workspaceId,
        role: workspaceShareLinks.role,
      })
      .from(workspaceShareLinks)
      .innerJoin(workspaces, eq(workspaces.id, workspaceShareLinks.workspaceId))
      .where(
        and(
          eq(workspaceShareLinks.token, token),
          isNull(workspaces.deletedAt),
          or(isNull(workspaceShareLinks.expiresAt), gt(workspaceShareLinks.expiresAt, new Date())),
        ),
      )
      .limit(1);

    if (link === undefined) return null;

    const existing = await this.roleOf(link.workspaceId, userId);
    if (existing !== null && ROLE_RANK[existing] >= ROLE_RANK[link.role]) {
      return { workspaceId: link.workspaceId, role: existing };
    }

    await this.setMemberRole(link.workspaceId, userId, link.role);
    return { workspaceId: link.workspaceId, role: link.role };
  }

  // ------------------------------------------------------------ files

  /**
   * Every file the workspace has, tombstones excluded. Ordered by path so the
   * default explorer render is stable across replicas — the CRDT's `list()` uses
   * the same rule (see `FileTreeReference.list`).
   */
  async listFiles(workspaceId: string): Promise<WorkspaceFileSummary[]> {
    const rows = await this.#db
      .select({
        id: workspaceFiles.id,
        path: workspaceFiles.path,
        language: workspaceFiles.language,
        opCounter: workspaceFiles.opCounter,
      })
      .from(workspaceFiles)
      .where(and(eq(workspaceFiles.workspaceId, workspaceId), eq(workspaceFiles.deleted, 'no')))
      .orderBy(workspaceFiles.path);
    return rows;
  }

  async getFile(workspaceId: string, fileId: string): Promise<WorkspaceFileSummary | null> {
    const [row] = await this.#db
      .select({
        id: workspaceFiles.id,
        path: workspaceFiles.path,
        language: workspaceFiles.language,
        opCounter: workspaceFiles.opCounter,
      })
      .from(workspaceFiles)
      .where(
        and(
          eq(workspaceFiles.workspaceId, workspaceId),
          eq(workspaceFiles.id, fileId),
          eq(workspaceFiles.deleted, 'no'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  // ------------------------------------------------------------ tree ops

  /**
   * Persists a batch of file-tree ops and updates the derived `workspace_files`
   * rows.
   *
   * Each op takes the next `workspaces.tree_counter` value under a row lock, so the
   * op-log is guaranteed to be gapless and in commit order (the same argument as
   * ADR-0005 for content ops). Row updates for the file records use SQL-side LWW
   * comparisons — `path` only changes when the incoming `(lamport, client)` is
   * strictly greater than the stored one — so re-applying the same op is a no-op
   * and out-of-order deliveries converge.
   *
   * Returns the persisted ops with the counter values the server assigned, so the
   * caller can put them on the cluster bus without a second read.
   */
  async applyTreeOps(
    workspaceId: string,
    clientId: string,
    ops: readonly FileTreeOp[],
  ): Promise<StoredTreeOp[]> {
    if (ops.length === 0) return [];
    return this.#db.transaction(async (tx) => {
      // Serialise on the workspaces row so counter allocation is atomic.
      const [reserved] = await tx
        .update(workspaces)
        .set({ treeCounter: sql`${workspaces.treeCounter} + ${ops.length}` })
        .where(eq(workspaces.id, workspaceId))
        .returning({ treeCounter: workspaces.treeCounter });
      if (reserved === undefined) throw new Error('workspace not found');
      const firstCounter = reserved.treeCounter - ops.length + 1;

      const stored: StoredTreeOp[] = [];
      for (let i = 0; i < ops.length; i += 1) {
        const op = ops[i]!;
        const opCounter = firstCounter + i;
        // Persist the op in the log first — even if the derived-state update below
        // does nothing (an LWW-loser or a tombstoned target), the op stays visible
        // in `file_tree_ops` so anti-entropy replays it consistently on peers.
        await tx.insert(fileTreeOps).values({
          workspaceId,
          opCounter,
          clientId,
          clientSeq: op.client === clientId ? Math.trunc(op.lamport) : op.lamport,
          payload: op,
        });
        await applyToDerivedState(tx, workspaceId, op);
        stored.push({
          opCounter,
          clientId,
          clientSeq: op.lamport,
          payload: op,
          createdAt: new Date(),
        });
      }
      return stored;
    });
  }

  /**
   * All tree ops with `op_counter > cursor`, in commit order. Used by anti-entropy
   * (ADR-0007) to catch a room up to the latest state after a bus outage.
   */
  async readTreeOpsSince(workspaceId: string, cursor: number): Promise<StoredTreeOp[]> {
    const rows = await this.#db
      .select({
        opCounter: fileTreeOps.opCounter,
        clientId: fileTreeOps.clientId,
        clientSeq: fileTreeOps.clientSeq,
        payload: fileTreeOps.payload,
        createdAt: fileTreeOps.createdAt,
      })
      .from(fileTreeOps)
      .where(and(eq(fileTreeOps.workspaceId, workspaceId), gt(fileTreeOps.opCounter, cursor)))
      .orderBy(fileTreeOps.opCounter);
    return rows;
  }

  // ------------------------------------------------------------ replicas

  /**
   * Claims a replica id for a user, or confirms they already own it.
   *
   * The workspace analogue of `DocumentRepository.claimReplica`: the first
   * connection to use a `clientId` on a workspace binds it, and anyone else
   * presenting it is refused. Without this a client could forge tree ops or
   * content ops under someone else's replica identity and corrupt that
   * replica's `seq` sequence. Progress reports (`recordReplicaProgress`) may
   * later update the VV, but the `userId` on the row is fixed at claim time
   * and never overwritten.
   */
  async claimReplica(workspaceId: string, clientId: string, userId: string): Promise<boolean> {
    const [existing] = await this.#db
      .select({ userId: workspaceReplicas.userId })
      .from(workspaceReplicas)
      .where(
        and(
          eq(workspaceReplicas.workspaceId, workspaceId),
          eq(workspaceReplicas.clientId, clientId),
        ),
      )
      .limit(1);

    if (existing !== undefined) return existing.userId === userId;

    // A race between two connections claiming the same new id resolves here:
    // the loser's insert does nothing, and the follow-up read decides
    // whether they own it.
    await this.#db
      .insert(workspaceReplicas)
      .values({ workspaceId, clientId, userId })
      .onConflictDoNothing();

    const [confirmed] = await this.#db
      .select({ userId: workspaceReplicas.userId })
      .from(workspaceReplicas)
      .where(
        and(
          eq(workspaceReplicas.workspaceId, workspaceId),
          eq(workspaceReplicas.clientId, clientId),
        ),
      )
      .limit(1);

    return confirmed?.userId === userId;
  }

  /**
   * Records this replica's latest reported version vector.
   *
   * Same shape as `DocumentRepository.recordReplicaProgress`: the truthful lower
   * bound the client reported on ping or join, needed for the stability frontier
   * that tombstone collection reads (ADR-0011). Extended to workspace scope but
   * unchanged in mechanics. Note it does NOT overwrite `userId` — the claim
   * path above is the only writer for that column.
   */
  async recordReplicaProgress(
    workspaceId: string,
    clientId: string,
    userId: string,
    versionVector: Record<string, number>,
  ): Promise<void> {
    await this.#db
      .insert(workspaceReplicas)
      .values({ workspaceId, clientId, userId, versionVector, lastSeenAt: new Date() })
      .onConflictDoUpdate({
        target: [workspaceReplicas.workspaceId, workspaceReplicas.clientId],
        set: { versionVector, lastSeenAt: new Date() },
      });
  }
}

/**
 * Applies one tree op to the derived `workspace_files` state using SQL-side LWW.
 *
 * The op log is the source of truth; this table is a materialised view over it.
 * Re-applying the same op is a no-op — `create` uses `ON CONFLICT DO NOTHING`, the
 * update paths compare `(lamport, client)` in the `WHERE` clause and refuse to move
 * backwards, and delete is compared the same way — so a replay from anti-entropy
 * converges to the same rows as first delivery.
 */
async function applyToDerivedState(
  tx: Database,
  workspaceId: string,
  op: FileTreeOp,
): Promise<void> {
  switch (op.t) {
    case 'file.create': {
      // ON CONFLICT DO NOTHING makes create idempotent — a second create for the
      // same id (retransmit, redelivery from another peer) is silently ignored.
      await tx
        .insert(workspaceFiles)
        .values({
          id: op.id,
          workspaceId,
          createdBy: op.client,
          path: op.path,
          pathLamport: op.lamport,
          pathClient: op.client,
          language: op.language,
          languageLamport: op.lamport,
          languageClient: op.client,
          deleted: 'no',
        })
        .onConflictDoNothing({ target: workspaceFiles.id });
      return;
    }
    case 'file.rename': {
      await tx
        .update(workspaceFiles)
        .set({
          path: op.path,
          pathLamport: op.lamport,
          pathClient: op.client,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workspaceFiles.id, op.id),
            // LWW: refuse the update when what we already have is greater or equal.
            // Postgres compares tuples lexicographically — same rule as the CRDT.
            sql`(${workspaceFiles.pathLamport}, ${workspaceFiles.pathClient}) < (${op.lamport}, ${op.client})`,
          ),
        );
      return;
    }
    case 'file.setLanguage': {
      await tx
        .update(workspaceFiles)
        .set({
          language: op.language,
          languageLamport: op.lamport,
          languageClient: op.client,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workspaceFiles.id, op.id),
            sql`(${workspaceFiles.languageLamport}, ${workspaceFiles.languageClient}) < (${op.lamport}, ${op.client})`,
          ),
        );
      return;
    }
    case 'file.delete': {
      // Delete is monotonic: `deleted` never goes back to 'no'. The tombstone stamp
      // itself is LWW, though, so two concurrent deletes converge on the greater
      // `(lamport, client)` — matching the CRDT (ADR-0016).
      await tx
        .update(workspaceFiles)
        .set({
          deleted: 'yes',
          deletedLamport: op.lamport,
          deletedClient: op.client,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workspaceFiles.id, op.id),
            sql`
              ${workspaceFiles.deleted} = 'no'
              OR (
                ${workspaceFiles.deleted} = 'yes'
                AND (
                  ${workspaceFiles.deletedLamport} IS NULL
                  OR (${workspaceFiles.deletedLamport}, ${workspaceFiles.deletedClient}) < (${op.lamport}, ${op.client})
                )
              )
            `,
          ),
        );
    }
  }
}
