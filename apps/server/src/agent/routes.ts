import Anthropic from '@anthropic-ai/sdk';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requireUser } from '../http/auth-routes.js';
import type { WorkspaceRepository } from '../workspaces/repository.js';

/**
 * The workspace Agent — a Claude-backed chat scoped to one workspace.
 *
 * `POST /agent/stream` accepts a rolling message history and returns a
 * text/event-stream of the assistant's tokens. The wire shape is Server-Sent
 * Events (SSE) rather than a WebSocket: the editor already runs the
 * collab socket on `/ws`, one bidirectional binary channel per client is
 * enough, and every browser fetch reader consumes SSE without a library.
 *
 * Every request is authenticated by the same session cookie the workspace
 * routes use, and the caller's membership in the target workspace is
 * checked on every message. A viewer can chat; only membership matters
 * for this v0 — no per-role gating yet.
 *
 * Behaviour when the deployment has no `ANTHROPIC_API_KEY`:
 *   - the route returns `503 { error: "agent_disabled" }` and the panel's
 *     preview banner stays. Never crashes the process; the agent is a
 *     capability, not a hard requirement.
 */

export interface AgentRoutesOptions {
  readonly repository: WorkspaceRepository;
  readonly apiKey: string | null;
  readonly model: string;
}

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(20_000),
});

const streamBody = z.object({
  workspaceId: z.uuid(),
  /** Optional file path for the currently-open document. Injected into the
   *  system prompt so the model has grounding. */
  filePath: z.string().max(1024).nullable().optional(),
  /** Optional current selection or file contents (bounded). */
  fileContext: z.string().max(40_000).nullable().optional(),
  messages: z.array(messageSchema).min(1).max(50),
});

const SYSTEM_PROMPT_BASE = [
  'You are the in-workspace assistant for Tandem, a real-time collaborative code editor.',
  'Be concise; readers are looking at code. Prefer short paragraphs and small snippets.',
  'When a file is provided, treat it as the primary context. Never invent file contents you were not given.',
].join(' ');

export function registerAgentRoutes(app: FastifyInstance, options: AgentRoutesOptions): void {
  const { repository, apiKey, model } = options;
  const client = apiKey === null ? null : new Anthropic({ apiKey });

  app.post('/agent/stream', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;

    if (client === null) {
      return reply.code(503).send({ error: 'agent_disabled' });
    }

    const parsed = streamBody.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body' });
    const { workspaceId, filePath, fileContext, messages } = parsed.data;

    const role = await repository.roleOf(workspaceId, user.id);
    // 404 like the workspace routes: don't confirm the id for a caller
    // who cannot see the workspace.
    if (role === null) return reply.code(404).send({ error: 'not_found' });

    // Compose the system prompt with the file context, if any, so the model
    // can talk about what the reader is looking at without a tool call.
    let system = SYSTEM_PROMPT_BASE;
    if (filePath !== null && filePath !== undefined) {
      system += `\n\nThe reader is currently viewing "${filePath}".`;
    }
    if (fileContext !== null && fileContext !== undefined && fileContext.length > 0) {
      system += `\n\n--- FILE CONTENTS ---\n${fileContext}\n--- END FILE ---`;
    }

    // Hijack the response for manual SSE. `reply.hijack()` tells Fastify
    // to stop managing the socket so we can write frames ourselves.
    reply.raw.setHeader('content-type', 'text/event-stream');
    reply.raw.setHeader('cache-control', 'no-cache, no-transform');
    reply.raw.setHeader('connection', 'keep-alive');
    // Disable proxy buffering (nginx, Caddy honour this) so tokens arrive
    // as they are produced rather than in one flush at the end.
    reply.raw.setHeader('x-accel-buffering', 'no');
    reply.raw.flushHeaders();
    reply.hijack();

    const write = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Client disconnects mid-stream (tab closed, panel toggled): abort the
    // upstream call so we don't burn tokens on nobody.
    const upstreamAbort = new AbortController();
    request.raw.on('close', () => {
      if (!request.raw.destroyed) return;
      upstreamAbort.abort();
    });

    try {
      const stream = client.messages.stream(
        {
          model,
          max_tokens: 4096,
          system,
          messages: messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
        },
        { signal: upstreamAbort.signal },
      );

      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          write('delta', { text: event.delta.text });
        } else if (event.type === 'message_stop') {
          write('done', {});
        }
      }
      reply.raw.end();
    } catch (error) {
      // Anthropic errors carry a status; anything else is a genuine server
      // fault. Both surface as a single SSE `error` event so the client's
      // reader path stays uniform.
      const message =
        error instanceof Error ? error.message : 'agent request failed';
      write('error', { message });
      reply.raw.end();
      request.log.error({ err: error }, 'agent stream failed');
    }
  });

  // Small capability probe so the frontend can decide whether to show
  // preview banner or the real chat.
  app.get('/agent/status', async (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    return reply.send({ enabled: client !== null, model });
  });
}
