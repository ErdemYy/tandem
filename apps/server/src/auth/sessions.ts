import { randomBytes } from 'node:crypto';

import { and, eq, gt, lt } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { sessions, users, type User } from '../db/schema.js';

/**
 * Server-side sessions, carried in an httpOnly cookie.
 *
 * The cookie holds nothing but a random id. Everything that matters lives in the
 * database, which is what makes revocation possible — a stolen cookie can be cancelled,
 * and "log out everywhere" is one delete. A self-contained token cannot offer either
 * without a revocation list, at which point it is a session with extra steps.
 */

export const SESSION_COOKIE = 'tandem_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 256 bits. This id is the credential; it must not be guessable. */
const SESSION_ID_BYTES = 32;

export interface SessionCookieOptions {
  readonly secure: boolean;
}

export function sessionCookieOptions(options: SessionCookieOptions): {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  path: string;
  maxAge: number;
} {
  return {
    // Not readable from JavaScript, so an XSS bug cannot simply take the session.
    httpOnly: true,
    // Lax, not Strict: the share link in an email has to work when followed, and Lax
    // still withholds the cookie from cross-site POSTs, which is where CSRF lives.
    sameSite: 'lax',
    secure: options.secure,
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  };
}

export async function createSession(db: Database, userId: string): Promise<string> {
  const id = randomBytes(SESSION_ID_BYTES).toString('base64url');
  await db.insert(sessions).values({
    id,
    userId,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  });
  return id;
}

/** Resolves a session id to its user, or null if it is unknown or expired. */
export async function resolveSession(db: Database, id: string): Promise<User | null> {
  const rows = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, new Date())))
    .limit(1);

  return rows[0]?.user ?? null;
}

export async function destroySession(db: Database, id: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, id));
}

/** Drops expired rows. Called on a timer; expiry is already enforced on every read. */
export async function pruneExpiredSessions(db: Database): Promise<number> {
  const removed = await db.delete(sessions).where(lt(sessions.expiresAt, new Date())).returning({
    id: sessions.id,
  });
  return removed.length;
}
