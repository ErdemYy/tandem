import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { DocumentRepository } from '../docs/repository.js';
import type { TicketStore } from '../ws/tickets.js';
import { requireUser } from './auth-routes.js';

/**
 * Documents, membership, share links and WebSocket tickets.
 *
 * Every route resolves the caller's role before doing anything, and the role is read
 * from the database on each request rather than trusted from the session. A permission
 * revoked a second ago has to take effect on the next request, not on the next login.
 */

const uuid = z.uuid();

const createDocument = z.object({ title: z.string().min(1).max(200).optional() });
const renameDocument = z.object({ title: z.string().min(1).max(200) });
const setMember = z.object({ role: z.enum(['owner', 'editor', 'viewer']) });
const addMember = z.object({
  email: z.email().max(254),
  role: z.enum(['editor', 'viewer']),
});
const createShare = z.object({
  role: z.enum(['editor', 'viewer']),
  expiresAt: z.iso.datetime().nullable().optional(),
});
const requestTicket = z.object({ docId: uuid });
const createVersion = z.object({ label: z.string().min(1).max(120).nullable().optional() });

/**
 * An anchor is a pair of CRDT identities, not offsets, so a comment keeps its words
 * while people edit around it. `id` is null when the anchor is the start of the
 * document, which is what `idAt(0)` returns.
 */
const opRef = z.object({
  id: z.object({ client: z.string().min(1).max(64), seq: z.number().int().min(0) }).nullable(),
  assoc: z.union([z.literal(-1), z.literal(1)]),
});

const createComment = z.object({
  body: z.string().min(1).max(4000),
  anchor: z.object({ start: opRef, end: opRef }),
  // Kept so the comment stays readable once its anchor stops resolving. Bounded, because
  // a client could otherwise quote the whole document into every comment.
  quoted: z.string().max(2000),
});

const updateComment = z.object({ resolved: z.boolean() });

/**
 * How long must pass before an automatic version is taken again.
 *
 * The plan asks for at most one every ten minutes during active editing. The check is
 * on the server because the client that happens to ask is arbitrary — with three people
 * editing, three clients would otherwise each take their own.
 */
const AUTO_VERSION_INTERVAL_MS = 10 * 60 * 1000;

export interface DocumentRoutesOptions {
  readonly repository: DocumentRepository;
  readonly tickets: TicketStore;
  /**
   * Reads the document's current text.
   *
   * A version is taken from the server's own replica, not from whatever text a client
   * posts. Trusting the client would let one save a "version" of something that was
   * never in the document.
   */
  readonly currentText: (
    documentId: string,
  ) => Promise<{ text: string; sv: Record<string, number> } | null>;
}

export function registerDocumentRoutes(
  app: FastifyInstance,
  { repository, tickets, currentText }: DocumentRoutesOptions,
): void {
  app.post('/docs', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const parsed = createDocument.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid title' });

    const created = await repository.create(user.id, parsed.data.title ?? 'Untitled');
    return reply.code(201).send({ ...created, role: 'owner' });
  });

  app.get('/docs', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    return reply.send(await repository.listForUser(user.id));
  });

  app.get('/docs/:id', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    // 404 rather than 403 for a document the caller cannot see. Telling them it exists
    // would confirm the id, which is the only thing a guesser wants to know.
    if (role === null) return reply.code(404).send({ error: 'not found' });

    return reply.send({ id: id.data, role });
  });

  app.patch('/docs/:id', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = renameDocument.safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid title' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role === 'viewer') return reply.code(403).send({ error: 'viewers cannot rename' });

    await repository.rename(id.data, body.data.title);
    return reply.send({ id: id.data, title: body.data.title });
  });

  app.delete('/docs/:id', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role !== 'owner') return reply.code(403).send({ error: 'only the owner can delete' });

    await repository.softDelete(id.data);
    return reply.code(204).send();
  });

  app.get('/docs/:id/members', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(await repository.listMembers(id.data));
  });

  app.post('/docs/:id/members', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = addMember.safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid member' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role !== 'owner') return reply.code(403).send({ error: 'only the owner can share' });

    const invitee = await repository.findUserByEmail(body.data.email);
    if (invitee === null) return reply.code(404).send({ error: 'no such user' });

    await repository.setMemberRole(id.data, invitee.id, body.data.role);
    return reply.code(201).send({ userId: invitee.id, role: body.data.role });
  });

  app.put('/docs/:id/members/:userId', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const params = request.params as { id?: string; userId?: string };
    const id = uuid.safeParse(params.id);
    const target = uuid.safeParse(params.userId);
    const body = setMember.safeParse(request.body);
    if (!id.success || !target.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid role' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role !== 'owner') return reply.code(403).send({ error: 'only the owner can change roles' });

    await repository.setMemberRole(id.data, target.data, body.data.role);
    return reply.send({ userId: target.data, role: body.data.role });
  });

  app.delete('/docs/:id/members/:userId', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const params = request.params as { id?: string; userId?: string };
    const id = uuid.safeParse(params.id);
    const target = uuid.safeParse(params.userId);
    if (!id.success || !target.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    // Anyone may remove themselves; only the owner may remove somebody else.
    if (role !== 'owner' && target.data !== user.id) {
      return reply.code(403).send({ error: 'not allowed' });
    }

    await repository.removeMember(id.data, target.data);
    return reply.code(204).send();
  });

  app.post('/docs/:id/share-links', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = createShare.safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid share link' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role !== 'owner') return reply.code(403).send({ error: 'only the owner can share' });

    const expiresAt = body.data.expiresAt == null ? null : new Date(body.data.expiresAt);
    const token = await repository.createShareLink(id.data, user.id, body.data.role, expiresAt);
    return reply.code(201).send({ token, role: body.data.role });
  });

  app.post('/share/:token/accept', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const token = (request.params as { token?: string }).token;
    if (token === undefined || token.length < 16) {
      return reply.code(404).send({ error: 'invalid or expired link' });
    }

    const accepted = await repository.acceptShareLink(token, user.id);
    if (accepted === null) return reply.code(404).send({ error: 'invalid or expired link' });
    return reply.send(accepted);
  });

  // ------------------------------------------------------------------- versions

  app.get('/docs/:id/versions', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(await repository.listVersions(id.data));
  });

  app.get('/docs/:id/versions/:versionId', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const params = request.params as { id?: string; versionId?: string };
    const id = uuid.safeParse(params.id);
    const versionId = uuid.safeParse(params.versionId);
    if (!id.success || !versionId.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const version = await repository.getVersion(id.data, versionId.data);
    if (version === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(version);
  });

  app.post('/docs/:id/versions', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = createVersion.safeParse(request.body ?? {});
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid label' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role === 'viewer') return reply.code(403).send({ error: 'viewers cannot save versions' });

    const label = body.data.label ?? null;
    if (label === null) {
      // An automatic version. Declining is the normal outcome — every client asks, and
      // only the first one after the interval should succeed.
      const latest = await repository.latestVersionAt(id.data);
      if (latest !== null && Date.now() - latest.getTime() < AUTO_VERSION_INTERVAL_MS) {
        return reply.code(200).send({ created: false });
      }
    }

    const current = await currentText(id.data);
    if (current === null) return reply.code(409).send({ error: 'document is not loaded' });

    const created = await repository.createVersion(
      id.data,
      current.text,
      current.sv,
      user.id,
      label,
    );
    return reply.code(201).send({ created: true, ...created });
  });

  /**
   * Issues a WebSocket ticket.
   *
   * This is an ordinary HTTP POST, so the CSRF origin check applies to it. That is the
   * point: the socket itself cannot be protected that way, so the authorisation happens
   * here and the socket only presents the result.
   */
  // ------------------------------------------------------------------- comments

  app.get('/docs/:id/comments', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(await repository.listComments(id.data));
  });

  app.post('/docs/:id/comments', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = createComment.safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid comment' });

    // Any member, viewers included: commenting is not editing, and read access to a
    // draft is usually given so the reader can say something about it.
    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const created = await repository.addComment({
      documentId: id.data,
      authorId: user.id,
      body: body.data.body,
      anchor: body.data.anchor,
      quoted: body.data.quoted,
    });
    return reply.code(201).send(created);
  });

  app.patch('/docs/:id/comments/:commentId', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const params = request.params as { id?: string; commentId?: string };
    const id = uuid.safeParse(params.id);
    const commentId = uuid.safeParse(params.commentId);
    const body = updateComment.safeParse(request.body);
    if (!id.success || !commentId.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid update' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const changed = await repository.setCommentResolved(
      id.data,
      commentId.data,
      user.id,
      body.data.resolved,
    );
    if (!changed) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true });
  });

  app.delete('/docs/:id/comments/:commentId', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const params = request.params as { id?: string; commentId?: string };
    const id = uuid.safeParse(params.id);
    const commentId = uuid.safeParse(params.commentId);
    if (!id.success || !commentId.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    // Its author, or the owner. A comment is somebody's words, and removing them is a
    // different permission from editing the text around them.
    const removed = await repository.deleteComment(
      id.data,
      commentId.data,
      user.id,
      role === 'owner',
    );
    if (!removed) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true });
  });

  app.post('/ws-ticket', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const body = requestTicket.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid document id' });

    const role = await repository.roleOf(body.data.docId, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const token = await tickets.issue({ userId: user.id, documentId: body.data.docId, role });
    return reply.send({ ticket: token, role });
  });
}
