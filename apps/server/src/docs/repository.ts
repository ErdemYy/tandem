import { randomBytes } from 'node:crypto';

import { and, asc, desc, eq, gt, gte, isNull, or, sql } from 'drizzle-orm';

import type { VersionVector } from '@tandem/crdt';

import type { CommentAnchor } from '../db/schema.js';

/** A comment as the API hands it out: no internal ids beyond the author's. */
export interface Comment {
  readonly id: string;
  readonly body: string;
  readonly anchor: CommentAnchor;
  /** The text as it read when the comment was written. See the schema for why. */
  readonly quoted: string;
  readonly createdAt: string;
  readonly resolved: boolean;
  readonly authorId: string;
  readonly authorName: string;
}

import type { Database } from '../db/client.js';
import {
  comments,
  docReplicas,
  docVersions,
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

  // ------------------------------------------------------------------- versions

  /**
   * Records a version: the document's text at a moment, with the version vector that
   * produced it.
   *
   * The text is stored rather than a reference into the operation log, because that is
   * what restoring needs. Reconstructing a past state from the log would mean replaying
   * it with some operations withheld, and a CRDT has no notion of "the document without
   * these" — every operation it has seen is part of the document.
   */
  async createVersion(
    documentId: string,
    text: string,
    versionVector: Record<string, number>,
    createdBy: string | null,
    label: string | null,
  ): Promise<{ id: string; createdAt: Date }> {
    const [created] = await this.#db
      .insert(docVersions)
      .values({ documentId, text, versionVector, createdBy, label })
      .returning({ id: docVersions.id, createdAt: docVersions.createdAt });
    if (created === undefined) throw new Error('could not create version');
    return created;
  }

  /** The version list for the history panel. Without the text, which can be large. */
  async listVersions(
    documentId: string,
    limit = 50,
  ): Promise<
    { id: string; label: string | null; createdAt: Date; createdBy: string | null; size: number }[]
  > {
    const rows = await this.#db
      .select({
        id: docVersions.id,
        label: docVersions.label,
        createdAt: docVersions.createdAt,
        createdBy: users.displayName,
        size: sql<number>`length(${docVersions.text})`,
      })
      .from(docVersions)
      .leftJoin(users, eq(users.id, docVersions.createdBy))
      .where(eq(docVersions.documentId, documentId))
      .orderBy(desc(docVersions.createdAt))
      .limit(limit);
    return rows;
  }

  async getVersion(
    documentId: string,
    versionId: string,
  ): Promise<{ id: string; text: string; label: string | null; createdAt: Date } | null> {
    const [row] = await this.#db
      .select({
        id: docVersions.id,
        text: docVersions.text,
        label: docVersions.label,
        createdAt: docVersions.createdAt,
      })
      .from(docVersions)
      .where(and(eq(docVersions.id, versionId), eq(docVersions.documentId, documentId)))
      .limit(1);
    return row ?? null;
  }

  /** When the newest version was taken, so an automatic one is not taken too often. */
  async latestVersionAt(documentId: string): Promise<Date | null> {
    const [row] = await this.#db
      .select({ createdAt: docVersions.createdAt })
      .from(docVersions)
      .where(eq(docVersions.documentId, documentId))
      .orderBy(desc(docVersions.createdAt))
      .limit(1);
    return row?.createdAt ?? null;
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

  // --------------------------------------------------------------------- comments

  /**
   * Adds a comment on a range.
   *
   * Any member may comment, including a viewer. Commenting is not editing: the point of
   * giving somebody read access to a draft is usually so they can say something about it,
   * and the socket already refuses their edits (ADR-0002's role rule) whatever they do
   * here.
   */
  async addComment(input: {
    documentId: string;
    authorId: string;
    body: string;
    anchor: CommentAnchor;
    quoted: string;
  }): Promise<Comment> {
    const [created] = await this.#db.insert(comments).values(input).returning();
    if (created === undefined) throw new Error('comment insert returned nothing');
    return this.#withAuthor(created);
  }

  /** Every comment on a document, oldest first, with its author's display name. */
  async listComments(documentId: string): Promise<Comment[]> {
    const rows = await this.#db
      .select({
        id: comments.id,
        body: comments.body,
        anchor: comments.anchor,
        quoted: comments.quoted,
        createdAt: comments.createdAt,
        resolvedAt: comments.resolvedAt,
        authorId: comments.authorId,
        authorName: users.displayName,
      })
      .from(comments)
      .innerJoin(users, eq(users.id, comments.authorId))
      .where(eq(comments.documentId, documentId))
      .orderBy(asc(comments.createdAt));

    return rows.map((row) => ({
      id: row.id,
      body: row.body,
      anchor: row.anchor,
      quoted: row.quoted,
      createdAt: row.createdAt.toISOString(),
      resolved: row.resolvedAt !== null,
      authorId: row.authorId,
      authorName: row.authorName,
    }));
  }

  /** Marks a comment resolved or unresolved. Any member may; it is not a deletion. */
  async setCommentResolved(
    documentId: string,
    commentId: string,
    userId: string,
    resolved: boolean,
  ): Promise<boolean> {
    const updated = await this.#db
      .update(comments)
      .set(
        resolved
          ? { resolvedAt: new Date(), resolvedBy: userId }
          : { resolvedAt: null, resolvedBy: null },
      )
      .where(and(eq(comments.documentId, documentId), eq(comments.id, commentId)))
      .returning({ id: comments.id });

    return updated.length > 0;
  }

  /**
   * Deletes a comment.
   *
   * Only its author or the document's owner. A comment is somebody's words, and letting
   * any editor remove them is a different product decision from letting them edit the
   * text.
   */
  async deleteComment(
    documentId: string,
    commentId: string,
    userId: string,
    isOwner: boolean,
  ): Promise<boolean> {
    const where = isOwner
      ? and(eq(comments.documentId, documentId), eq(comments.id, commentId))
      : and(
          eq(comments.documentId, documentId),
          eq(comments.id, commentId),
          eq(comments.authorId, userId),
        );

    const deleted = await this.#db.delete(comments).where(where).returning({ id: comments.id });
    return deleted.length > 0;
  }

  async #withAuthor(row: typeof comments.$inferSelect): Promise<Comment> {
    const [author] = await this.#db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, row.authorId))
      .limit(1);

    return {
      id: row.id,
      body: row.body,
      anchor: row.anchor,
      quoted: row.quoted,
      createdAt: row.createdAt.toISOString(),
      resolved: row.resolvedAt !== null,
      authorId: row.authorId,
      authorName: author?.displayName ?? 'unknown',
    };
  }

  /**
   * Records what a replica says it holds, and that it is still there.
   *
   * Taken from the replica's own report rather than from what the server believes it has
   * sent. The frontier is a *lower* bound by construction, and an optimistic one would
   * collect characters somebody still has — the one failure collection must not produce.
   */
  async recordReplicaProgress(
    documentId: string,
    clientId: string,
    versionVector: VersionVector,
  ): Promise<void> {
    await this.#db
      .update(docReplicas)
      .set({ versionVector, lastSeenAt: new Date() })
      .where(and(eq(docReplicas.documentId, documentId), eq(docReplicas.clientId, clientId)));
  }

  /**
   * What every replica that still counts is known to hold.
   *
   * The element-wise minimum over replicas seen within `staleAfterMs`. A replica missing
   * a client entirely contributes zero for it, which is what makes the minimum a lower
   * bound rather than an average.
   *
   * Replicas older than that are left out deliberately. Ids are minted per browser tab
   * and never return once the tab closes, so counting them all would hold the frontier at
   * zero for ever because of a tab opened once, months ago. A replica that does come back
   * after being left out is refused and reconciles at the level of text (ADR-0011).
   */
  async stabilityFrontier(documentId: string, staleAfterMs: number): Promise<VersionVector> {
    const since = new Date(Date.now() - staleAfterMs);
    const rows = await this.#db
      .select({ versionVector: docReplicas.versionVector })
      .from(docReplicas)
      .where(and(eq(docReplicas.documentId, documentId), gte(docReplicas.lastSeenAt, since)));

    if (rows.length === 0) return {};

    const clients = new Set<string>();
    for (const row of rows)
      for (const client of Object.keys(row.versionVector)) clients.add(client);

    const frontier: VersionVector = {};
    for (const client of clients) {
      frontier[client] = Math.min(...rows.map((row) => row.versionVector[client] ?? 0));
    }
    return frontier;
  }
}
