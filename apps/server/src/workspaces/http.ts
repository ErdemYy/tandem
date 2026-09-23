import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requireUser } from '../http/auth-routes.js';
import type { WorkspaceRepository } from './repository.js';
import type { WorkspaceTicketStore } from './tickets.js';

/**
 * HTTP routes for the v2 workspace flow.
 *
 * Every route resolves the caller's role before doing anything, and the role is read
 * from the database on each request rather than trusted from the session. A permission
 * revoked a second ago has to take effect on the next request, not on the next login.
 *
 * The shape mirrors `document-routes.ts` where the two overlap — one place to look for
 * any authorisation bug — and diverges only where workspace semantics differ (the
 * `/workspaces/:id/files` listing is workspace-specific; comments and versions arrive
 * in Tur 3d-2 as the workspace scoping of those tables lands).
 */

export interface WorkspaceHttpOptions {
  readonly repository: WorkspaceRepository;
  readonly tickets: WorkspaceTicketStore;
}

const uuid = z.uuid();

const createWorkspace = z.object({ title: z.string().min(1).max(200).optional() });
const renameWorkspace = z.object({ title: z.string().min(1).max(200) });
const setMember = z.object({ role: z.enum(['owner', 'editor', 'viewer']) });
const addMember = z.object({
  email: z.email().max(254),
  role: z.enum(['editor', 'viewer']),
});
const createShare = z.object({
  role: z.enum(['editor', 'viewer']),
  expiresAt: z.iso.datetime().nullable().optional(),
});
const ticketBody = z.object({
  workspaceId: z.string().min(1).max(128),
});

export function registerWorkspaceHttpRoutes(
  app: FastifyInstance,
  options: WorkspaceHttpOptions,
): void {
  const { repository, tickets } = options;

  // ---------------------------------------------------------------- workspaces

  app.post('/workspaces', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const parsed = createWorkspace.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid title' });

    const created = await repository.create(user.id, parsed.data.title ?? 'Untitled workspace');
    return reply.code(201).send({ ...created, role: 'owner' });
  });

  app.get('/workspaces', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    return reply.send(await repository.listForUser(user.id));
  });

  app.get('/workspaces/:id', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    // 404 rather than 403 for a workspace the caller cannot see. Telling them it
    // exists would confirm the id, which is the only thing a guesser wants to know.
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const summary = await repository.getSummary(id.data);
    if (summary === null) return reply.code(404).send({ error: 'not found' });
    return reply.send({ id: summary.id, title: summary.title, role });
  });

  app.patch('/workspaces/:id', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = renameWorkspace.safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: 'not found' });
    if (!body.success) return reply.code(400).send({ error: 'invalid title' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    if (role === 'viewer') return reply.code(403).send({ error: 'viewers cannot rename' });

    await repository.rename(id.data, body.data.title);
    return reply.send({ id: id.data, title: body.data.title });
  });

  app.delete('/workspaces/:id', async (request, reply) => {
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

  // ---------------------------------------------------------------- files

  app.get('/workspaces/:id/files', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(await repository.listFiles(id.data));
  });

  // ---------------------------------------------------------------- members

  app.get('/workspaces/:id/members', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send({ error: 'not found' });

    const role = await repository.roleOf(id.data, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });
    return reply.send(await repository.listMembers(id.data));
  });

  app.post('/workspaces/:id/members', async (request, reply) => {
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

  app.put('/workspaces/:id/members/:userId', async (request, reply) => {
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

  app.delete('/workspaces/:id/members/:userId', async (request, reply) => {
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

  // ---------------------------------------------------------------- share links

  app.post('/workspaces/:id/share-links', async (request, reply) => {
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

  app.post('/workspace-share/:token/accept', async (request, reply) => {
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

  // ---------------------------------------------------------------- ticket

  /**
   * Mints a workspace WebSocket ticket for the caller.
   *
   * Same shape as the v1 `/ws-ticket` — HTTP is what carries the session cookie
   * and where the CSRF origin check applies, so the ticket is minted here and
   * presented on the WS handshake. The role travels with the ticket so the
   * socket can enforce it without a second database round-trip on every
   * message.
   */
  app.post('/ws-ticket-workspace', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    const body = ticketBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid workspace id' });

    const role = await repository.roleOf(body.data.workspaceId, user.id);
    if (role === null) return reply.code(404).send({ error: 'not found' });

    const token = await tickets.issue({
      userId: user.id,
      workspaceId: body.data.workspaceId,
      role,
    });
    return reply.send({ ticket: token, role });
  });
}
