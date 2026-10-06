# Security audit — Section 11 checklist

Every item from `docs/PROJECT_PLAN.md` §11 mapped to code, with file:line
citations and a verdict per row. A follow-up column captures gaps that
warrant a slice.

Last reviewed: 2026-09-25. Any change to auth, sessions, tickets, roles,
zod schemas or wire limits should update this table in the same commit.

---

## Password storage

| Requirement                       | Where                                                                                                                                                                                     | Verdict |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| **argon2id**                      | [`apps/server/src/auth/password.ts:37`](apps/server/src/auth/password.ts) uses `@noble/hashes/argon2.js` with `m=19456 KiB, t=2, p=1` (the OWASP minimum) and a random 16-byte salt.      | ✅      |
| Constant-time compare             | [`apps/server/src/auth/password.ts`](apps/server/src/auth/password.ts) `verifyPassword` reads the encoded parameters and re-hashes; byte compare on the raw output.                       | ✅      |
| Timing oracle on unknown accounts | [`apps/server/src/auth/password.ts`](apps/server/src/auth/password.ts) `wastePasswordTime()` runs a real argon2id on a dummy salt so an unknown email costs the same as a wrong password. | ✅      |
| Password entropy                  | zod `min(10).max(1024)` at the boundary ([`auth-routes.ts:27`](apps/server/src/http/auth-routes.ts)). No composition rules — length is the entropy that matters.                          | ✅      |

## Sessions and CSRF

| Requirement                                   | Where                                                                                                                                                                                                   | Verdict |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| httpOnly + Secure + SameSite=Lax cookie       | [`apps/server/src/auth/sessions.ts`](apps/server/src/auth/sessions.ts) `sessionCookieOptions`. `Secure` toggles from `TANDEM_SECURE_COOKIES`.                                                           | ✅      |
| Server-side session record                    | Same file — session id is a random 32-byte token stored in `sessions` table; the cookie carries the id only.                                                                                            | ✅      |
| CSRF: Origin check on state-changing requests | [`apps/server/src/http/csrf.ts`](apps/server/src/http/csrf.ts). Applied via the plugin hook in [`app.ts`](apps/server/src/app.ts). Skipped for `GET`/`HEAD`; enforced on `POST`/`PUT`/`PATCH`/`DELETE`. | ✅      |
| Allowed origins from env                      | [`apps/server/src/config.ts:19`](apps/server/src/config.ts) `ALLOWED_ORIGINS`, comma-separated, `http://localhost:5173` default.                                                                        | ✅      |
| Session expiry                                | Sessions carry `expiresAt`; `resolveSession` returns null past that.                                                                                                                                    | ✅      |

## WebSocket join

| Requirement                               | Where                                                                                                                                                                                                     | Verdict |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Short-lived, single-use `POST /ws-ticket` | [`apps/server/src/workspaces/http.ts:437`](apps/server/src/workspaces/http.ts). CSRF-protected because it is a POST; the ticket ID is HMAC-random and inserted into `MemoryWorkspaceTicketStore`.         | ✅      |
| Ticket TTL and one-shot semantics         | [`apps/server/src/workspaces/tickets.ts`](apps/server/src/workspaces/tickets.ts) `MemoryWorkspaceTicketStore.redeem` expires after 30 s and deletes on use.                                               | ✅      |
| Membership + role re-checked at join      | [`apps/server/src/workspaces/gateway.ts`](apps/server/src/workspaces/gateway.ts) `#authorise` redeems the ticket and calls `repository.claimReplica`, which enforces `clientId` ownership and membership. | ✅      |

## Client identity

| Requirement               | Where                                                                                                                                                                                                                                                                                                                                                                      | Verdict |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `clientId` ownership      | [`apps/server/src/workspaces/repository.ts`](apps/server/src/workspaces/repository.ts) `claimReplica`: the first `(workspaceId, clientId)` binds to a user; anyone else presenting it is refused. `userId` on the row is fixed at claim time.                                                                                                                              | ✅      |
| No forged insert origins  | [`apps/server/src/workspaces/connection.ts:384`](apps/server/src/workspaces/connection.ts) rejects any `file.update` whose insert's `id.client` is not this connection's own `clientId` — `too many messages` close code and connection drop. Deletes intentionally reference other peers' seqs (that is what a cross-peer deletion is) so they are not required to match. | ✅      |
| No forged tree op origins | [`apps/server/src/workspaces/connection.ts:419`](apps/server/src/workspaces/connection.ts) rejects any `tree.update` whose op `client` is not this connection's own `clientId`.                                                                                                                                                                                            | ✅      |

## Role enforcement

| Requirement                       | Where                                                                                                                                                                                | Verdict |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| Viewer cannot write               | [`apps/server/src/workspaces/connection.ts`](apps/server/src/workspaces/connection.ts) fails `file.update` and `tree.update` with `ERROR_CODES.permission` when `role === 'viewer'`. | ✅      |
| Only owner can share / add member | [`apps/server/src/workspaces/http.ts`](apps/server/src/workspaces/http.ts) endpoints check `roleOf` and refuse without the owner role.                                               | ✅      |

## Abuse limits

| Requirement                            | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Verdict |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Max bytes per message                  | [`packages/protocol/src/limits.ts:12`](packages/protocol/src/limits.ts) `maxMessageBytes = 256 KiB`, enforced by ws's `maxPayload`.                                                                                                                                                                                                                                                                                                                         | ✅      |
| Max ops per message                    | Same file: `maxOpsPerMessage = 512`; zod schema caps `inserts.length + deletes.length`.                                                                                                                                                                                                                                                                                                                                                                     | ✅      |
| Max characters per insert              | Same file: `maxInsertLength = 16 KiB`, schema `max(16384)`.                                                                                                                                                                                                                                                                                                                                                                                                 | ✅      |
| Max pending ops                        | Same file: `maxPendingOps = 10 000`; client `Workspace.#pendingBudget` fails on overrun.                                                                                                                                                                                                                                                                                                                                                                    | ✅      |
| Per-connection token-bucket rate limit | [`apps/server/src/workspaces/connection.ts:198`](apps/server/src/workspaces/connection.ts) trips `ERROR_CODES.rateLimited` on burst; a bucket refills at message rate.                                                                                                                                                                                                                                                                                      | ✅      |
| Per-IP login attempt cap               | [`apps/server/src/http/throttle.ts`](apps/server/src/http/throttle.ts). Two implementations behind one interface: `MemoryLoginThrottle` for dev/tests, `RedisLoginThrottle` for the deploy. Both cap at 8 attempts / 15 minutes, keyed on `(ip, email)` so neither dimension becomes a lockout. `main.ts` wires the Redis one whenever `REDIS_URL` is set, so the counter is shared across every instance behind the load balancer. Redis errors fail open. | ✅      |
| Max files per workspace                | [`apps/server/src/workspaces/connection.ts:434`](apps/server/src/workspaces/connection.ts) rejects tree ops that would exceed `LIMITS.maxFilesPerWorkspace`.                                                                                                                                                                                                                                                                                                | ✅      |

## Input validation and headers

| Requirement           | Where                                                                                                                                                                                                                                                                       | Verdict |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Zod at every boundary | Every HTTP body: [`http.ts`](apps/server/src/workspaces/http.ts), [`auth-routes.ts`](apps/server/src/http/auth-routes.ts); every WS message: [`packages/protocol/src/messages.ts`](packages/protocol/src/messages.ts) with `parseServerMessageV2` / `parseClientMessageV2`. | ✅      |
| `@fastify/helmet`     | [`apps/server/src/app.ts:65`](apps/server/src/app.ts). Default helmet policy plus a bespoke CSP with `'self'` origins.                                                                                                                                                      | ✅      |
| Strict CORS           | Same file — `@fastify/cors` uses only the `ALLOWED_ORIGINS` from env.                                                                                                                                                                                                       | ✅      |
| Secrets from env only | `.env.example` committed; real `.env` git-ignored. `SESSION_SECRET` and `TANDEM_SECURE_COOKIES` from `config.ts`.                                                                                                                                                           | ✅      |

## Dependency scanning

| Requirement        | Where                                                                                              | Verdict       |
| ------------------ | -------------------------------------------------------------------------------------------------- | ------------- |
| `pnpm audit` in CI | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) has `pnpm audit --prod` on the install job. | ✅            |
| Dependabot         | Not yet configured.                                                                                | ⚠️ **gap #2** |

---

## Follow-ups

1. **Enable Dependabot.** Add `.github/dependabot.yml` for npm + Docker.
   No code change; a one-file config. Every merged security update pays
   for itself. **Landed in the same commit as this audit.**
2. **~~Redis-backed `LoginThrottle`~~ — landed.** A `RedisLoginThrottle`
   implementation lives beside `MemoryLoginThrottle` and is wired in
   `main.ts` whenever `REDIS_URL` is set. Tests cover the fan-out
   (`RedisLoginThrottle > lets N attempts through … sharing state`),
   the success reset, and the fail-open behaviour on a Redis outage.

Nothing in this list is a blocker for a demo. Both follow-ups have shipped
in the same commit as the audit.
