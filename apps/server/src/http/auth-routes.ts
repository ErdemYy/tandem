import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { hashPassword, verifyPassword, wastePasswordTime } from '../auth/password.js';
import {
  SESSION_COOKIE,
  createSession,
  destroySession,
  sessionCookieOptions,
} from '../auth/sessions.js';
import type { Database } from '../db/client.js';
import { users, type User } from '../db/schema.js';
import { MemoryLoginThrottle, type LoginThrottle } from './throttle.js';

/**
 * Registration, login, logout and "who am I".
 *
 * Every body is validated with zod at the boundary, and every failure that could reveal
 * whether an account exists is answered identically.
 */

const credentials = z.object({
  email: z.email().max(254),
  // Length, not composition. Composition rules push people towards "Password1!" and
  // the entropy that matters comes from length.
  password: z.string().min(10).max(1024),
});

const registration = credentials.extend({
  displayName: z.string().min(1).max(64),
});

export interface AuthRoutesOptions {
  readonly db: Database;
  readonly secureCookies: boolean;
  /**
   * The throttle to use. Defaults to a fresh in-memory instance — that is
   * fine for tests and single-instance dev. Production wires a
   * `RedisLoginThrottle` from `main.ts`.
   */
  readonly throttle?: LoginThrottle;
}

/** The authenticated user, once `requireUser` has run. */
declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
  }
}

export function requireUser(request: FastifyRequest, reply: FastifyReply): User | null {
  if (request.user === undefined) {
    void reply.code(401).send({ error: 'authentication required' });
    return null;
  }
  return request.user;
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions): void {
  const { db } = options;
  const cookieOptions = sessionCookieOptions({ secure: options.secureCookies });
  const throttle: LoginThrottle = options.throttle ?? new MemoryLoginThrottle();

  app.post('/auth/register', async (request, reply) => {
    const parsed = registration.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid registration details' });
    }
    const { email, password, displayName } = parsed.data;

    const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (existing.length > 0) {
      // Deliberately the same answer as a successful registration would give for a new
      // address is *not* possible here — the client must know the address is taken. The
      // trade is accepted: registration is an enumeration surface in every design that
      // tells the user why it failed, and lying would make the form unusable.
      return reply.code(409).send({ error: 'that email address is already registered' });
    }

    const [created] = await db
      .insert(users)
      .values({ email, passwordHash: hashPassword(password), displayName })
      .returning();
    if (created === undefined) return reply.code(500).send({ error: 'could not create account' });

    const session = await createSession(db, created.id);
    return reply
      .setCookie(SESSION_COOKIE, session, cookieOptions)
      .code(201)
      .send({ id: created.id, email: created.email, displayName: created.displayName });
  });

  app.post('/auth/login', async (request, reply) => {
    const parsed = credentials.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid credentials' });
    }
    const { email, password } = parsed.data;

    const key = `${request.ip}|${email}`;
    if (!(await throttle.allow(key))) {
      return reply.code(429).send({ error: 'too many attempts, try again shortly' });
    }

    const [found] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (found === undefined) {
      // Hash anyway. Otherwise "no such user" returns in a millisecond and "wrong
      // password" in a hundred, which is a free account-enumeration oracle.
      wastePasswordTime();
      return reply.code(401).send({ error: 'invalid email or password' });
    }

    if (!verifyPassword(password, found.passwordHash)) {
      return reply.code(401).send({ error: 'invalid email or password' });
    }

    await throttle.succeeded(key);
    const session = await createSession(db, found.id);
    return reply
      .setCookie(SESSION_COOKIE, session, cookieOptions)
      .send({ id: found.id, email: found.email, displayName: found.displayName });
  });

  app.post('/auth/logout', async (request, reply) => {
    const session = request.cookies[SESSION_COOKIE];
    if (session !== undefined) await destroySession(db, session);
    return reply.clearCookie(SESSION_COOKIE, { path: '/' }).send({ ok: true });
  });

  app.get('/me', (request, reply) => {
    const user = requireUser(request, reply);
    if (user === null) return reply;
    return reply.send({ id: user.id, email: user.email, displayName: user.displayName });
  });
}
