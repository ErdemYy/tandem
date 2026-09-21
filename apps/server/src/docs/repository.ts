import { randomBytes } from 'node:crypto';

import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import {
  docReplicas,
  documentMembers,
  documents,
  shareLinks,
  users,
  type Role,
} from '../db/schema.js';

/**
 * Documents, membership and share links.
 *
 * Access is resolved through `document_members` alone — the owner gets a row there when
 * the document is created. One table to consult means there is one place for an
 * authorisation bug to hide, rather than two rules that can disagree.
 */

export interface DocumentSummary {
  readonly id: string;
  readonly title: string;
  readonly role: Role;
  readonly ownerName: string;
  readonly updatedAt: Date;
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export function canEdit(role: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK.editor;
}

export class DocumentRepository {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async create(ownerId: string, title: string): Promise<{ id: string; title: string }> {
    return this.#db.transaction(async (tx) => {
      const [created] = await tx.insert(documents).values({ ownerId, title }).returning();
      if (created === undefined) throw new Error('could not create document');
      await tx
        .insert(documentMembers)
        .values({ documentId: created.id, userId: ownerId, role: 'owner' });
      return { id: created.id, title: created.title };
    });
  }

  /** The user's role on a document, or null if they have no access at all. */
  async roleOf(documentId: string, userId: string): Promise<Role | null> {
    const [row] = await this.#db
      .select({ role: documentMembers.role })
      .from(documentMembers)
      .innerJoin(documents, eq(documents.id, documentMembers.documentId))
      .where(
        and(
          eq(documentMembers.documentId, documentId),
          eq(documentMembers.userId, userId),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);
    return row?.role ?? null;
  }

  async listForUser(userId: string): Promise<DocumentSummary[]> {
    const rows = await this.#db
      .select({
        id: documents.id,
        title: documents.title,
        role: documentMembers.role,
        ownerName: users.displayName,
        updatedAt: documents.updatedAt,
      })
      .from(documentMembers)
      .innerJoin(documents, eq(documents.id, documentMembers.documentId))
      .innerJoin(users, eq(users.id, documents.ownerId))
      .where(and(eq(documentMembers.userId, userId), isNull(documents.deletedAt)))
      .orderBy(desc(documents.updatedAt));
    return rows;
  }

  async rename(documentId: string, title: string): Promise<void> {
    await this.#db
      .update(documents)
      .set({ title, updatedAt: new Date() })
      .where(eq(documents.id, documentId));
  }

  /**
   * Soft delete.
   *
   * The operation log is the document's history, and a hard delete would take it with
   * them. Purging is a separate, deliberate job — not something a misclick does.
   */
  async softDelete(documentId: string): Promise<void> {
    await this.#db
      .update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.id, documentId));
  }

  async setMemberRole(documentId: string, userId: string, role: Role): Promise<void> {
    await this.#db
      .insert(documentMembers)
      .values({ documentId, userId, role })
      .onConflictDoUpdate({
        target: [documentMembers.documentId, documentMembers.userId],
        set: { role },
      });
  }

  async removeMember(documentId: string, userId: string): Promise<void> {
    await this.#db.delete(documentMembers).where(
      and(
        eq(documentMembers.documentId, documentId),
        eq(documentMembers.userId, userId),
        // The owner cannot be removed from their own document; there would be nobody
        // left who could manage it.
        sql`${documentMembers.role} <> 'owner'`,
      ),
    );
  }

  async listMembers(
    documentId: string,
  ): Promise<{ userId: string; email: string; displayName: string; role: Role }[]> {
    return this.#db
      .select({
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        role: documentMembers.role,
      })
      .from(documentMembers)
      .innerJoin(users, eq(users.id, documentMembers.userId))
      .where(eq(documentMembers.documentId, documentId));
  }

  async findUserByEmail(email: string): Promise<{ id: string } | null> {
    const [row] = await this.#db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return row ?? null;
  }

  /**
   * Creates a share link.
   *
   * The token is 256 bits of randomness because it *is* the credential — anyone holding
   * it gets the role it names. Short or guessable tokens turn "unlisted" into "public".
   */
  async createShareLink(
    documentId: string,
    createdBy: string,
    role: 'editor' | 'viewer',
    expiresAt: Date | null,
  ): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.#db.insert(shareLinks).values({ token, documentId, role, createdBy, expiresAt });
    return token;
  }

  /** Redeems a share link, granting membership. Never downgrades an existing role. */
  async acceptShareLink(
    token: string,
    userId: string,
  ): Promise<{ documentId: string; role: Role } | null> {
    const [link] = await this.#db
      .select()
      .from(shareLinks)
      .innerJoin(documents, eq(documents.id, shareLinks.documentId))
      .where(
        and(
          eq(shareLinks.token, token),
          isNull(documents.deletedAt),
          or(isNull(shareLinks.expiresAt), gt(shareLinks.expiresAt, new Date())),
        ),
      )
      .limit(1);

    if (link === undefined) return null;
    const { documentId, role } = link.share_links;

    const existing = await this.roleOf(documentId, userId);
    if (existing !== null && ROLE_RANK[existing] >= ROLE_RANK[role]) {
      return { documentId, role: existing };
    }

    await this.setMemberRole(documentId, userId, role);
    return { documentId, role };
  }

  /**
   * Claims a replica id for a user, or confirms they already own it.
   *
   * This is what stops one client speaking as another's replica: the first connection
   * to use a `clientId` on a document binds it, and anyone else presenting it is
   * refused. Without it, a client could forge operations under someone else's identity
   * and corrupt that replica's `seq` sequence.
   */
  async claimReplica(documentId: string, clientId: string, userId: string): Promise<boolean> {
    const [existing] = await this.#db
      .select({ userId: docReplicas.userId })
      .from(docReplicas)
      .where(and(eq(docReplicas.documentId, documentId), eq(docReplicas.clientId, clientId)))
      .limit(1);

    if (existing !== undefined) return existing.userId === userId;

    // A race between two connections claiming the same new id resolves here: the loser's
    // insert does nothing, and the follow-up read decides whether they own it.
    await this.#db
      .insert(docReplicas)
      .values({ documentId, clientId, userId })
      .onConflictDoNothing();

    const [confirmed] = await this.#db
      .select({ userId: docReplicas.userId })
      .from(docReplicas)
      .where(and(eq(docReplicas.documentId, documentId), eq(docReplicas.clientId, clientId)))
      .limit(1);

    return confirmed?.userId === userId;
  }
}
