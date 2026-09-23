import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requireUser } from '../http/auth-routes.js';
import type { WorkspaceRepository } from './repository.js';
import type { WorkspaceTicketStore } from './tickets.js';

/**
 * HTTP routes for the v2 workspace flow.
 *
 * Only the WebSocket ticket lives here for now — full CRUD arrives in Tur 3d
 * with the rest of the workspace HTTP surface. The ticket has to land first
 * because the gateway cannot admit a socket without one.
 */

export interface WorkspaceHttpOptions {
  readonly repository: WorkspaceRepository;
  readonly tickets: WorkspaceTicketStore;
}

const ticketBody = z.object({
  workspaceId: z.string().min(1).max(128),
});

export function registerWorkspaceHttpRoutes(
  app: FastifyInstance,
  options: WorkspaceHttpOptions,
): void {
  const { repository, tickets } = options;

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
