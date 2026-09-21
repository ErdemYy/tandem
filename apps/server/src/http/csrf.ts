import type { FastifyInstance } from 'fastify';

/**
 * CSRF protection by origin check.
 *
 * The session cookie is `SameSite=Lax`, which already withholds it from cross-site
 * POSTs. This is the second layer, because `Lax` depends on the browser getting it
 * right and because a bug in one defence should not be the whole story.
 *
 * State-changing requests must carry an `Origin` (or `Referer`) header naming a host we
 * accept. Browsers always send `Origin` on cross-origin requests and on same-origin
 * POSTs; a request with neither header is either not from a browser — in which case it
 * has no ambient cookie to abuse — or is old enough not to matter.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CsrfOptions {
  /** Origins allowed to make state-changing requests, e.g. https://tandem.example. */
  readonly allowedOrigins: readonly string[];
}

export function registerCsrfGuard(app: FastifyInstance, options: CsrfOptions): void {
  const allowed = new Set(options.allowedOrigins);

  app.addHook('onRequest', (request, reply, done) => {
    if (SAFE_METHODS.has(request.method)) {
      done();
      return;
    }

    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!allowed.has(origin)) {
        void reply.code(403).send({ error: 'origin not allowed' });
        return;
      }
      done();
      return;
    }

    const referer = request.headers.referer;
    if (referer !== undefined) {
      try {
        if (!allowed.has(new URL(referer).origin)) {
          void reply.code(403).send({ error: 'origin not allowed' });
          return;
        }
      } catch {
        void reply.code(403).send({ error: 'origin not allowed' });
        return;
      }
    }

    done();
  });
}
