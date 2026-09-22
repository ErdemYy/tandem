/**
 * Shared setup for the load scenarios.
 *
 * These run against the compose stack, not a dev server: the point is to put load
 * through Caddy onto three instances that do not share memory, which is the part of the
 * design that can go wrong.
 *
 * Every virtual user is its own replica with its own client id, and each one types a
 * run: the first insert has no origin, and every later one originates at that user's
 * previous character. That is exactly what a person typing produces, and it means a
 * virtual user never has to implement the CRDT — it only has to chain its own ids.
 */

import http from 'k6/http';
import ws from 'k6/ws';
import { fail } from 'k6';

export const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal';

/**
 * The origin the server is configured to accept, which is not the address k6 dials.
 *
 * From inside a container the stack is reached at `host.docker.internal`, but the server
 * only accepts requests claiming the origin it was deployed under. Sending the dialled
 * address as the origin gets an honest 403 from the CSRF check — the check is right, and
 * the load generator is the thing that has to say who it is pretending to be.
 */
const ORIGIN = __ENV.ORIGIN || 'http://localhost';
const SESSION_COOKIE = 'tandem_session';

function wsUrl(path) {
  return `${BASE_URL.replace(/^http/, 'ws')}${path}`;
}

/** Registers an account and returns the session cookie value. */
export function register(label) {
  const email = `k6-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const response = http.post(
    `${BASE_URL}/auth/register`,
    JSON.stringify({ email, password: 'a-load-test-password', displayName: label }),
    { headers: { 'Content-Type': 'application/json', Origin: ORIGIN } },
  );

  if (response.status !== 200 && response.status !== 201) {
    fail(`register failed: ${response.status} ${response.body}`);
  }

  const cookie = response.cookies[SESSION_COOKIE];
  if (!cookie || cookie.length === 0) fail('register returned no session cookie');
  return cookie[0].value;
}

export function authHeaders(session) {
  return {
    'Content-Type': 'application/json',
    Origin: ORIGIN,
    Cookie: `${SESSION_COOKIE}=${session}`,
  };
}

export function createDocument(session, title) {
  const response = http.post(`${BASE_URL}/docs`, JSON.stringify({ title }), {
    headers: authHeaders(session),
  });
  if (response.status !== 200 && response.status !== 201) {
    fail(`create document failed: ${response.status} ${response.body}`);
  }
  return JSON.parse(response.body).id;
}

/** A short-lived, single-use ticket. A socket cannot carry the cookie itself. */
export function wsTicket(session, docId) {
  const response = http.post(`${BASE_URL}/ws-ticket`, JSON.stringify({ docId }), {
    headers: authHeaders(session),
  });
  if (response.status !== 200) fail(`ws-ticket failed: ${response.status} ${response.body}`);
  return JSON.parse(response.body).ticket;
}

/**
 * A ping, carrying what this replica holds.
 *
 * The real client sends the vector on every ping so the server can work out what every
 * replica has and free the tombstones nobody needs. A load generator that sent a bare
 * ping would quietly exercise a different code path from the product.
 */
export function pingWith(versionVector) {
  return JSON.stringify({ t: 'ping', sv: versionVector });
}

export function socketUrl() {
  return wsUrl('/ws');
}

/**
 * The document's whole text, read by joining as a fresh replica.
 *
 * There is no HTTP endpoint that returns the text — `GET /docs/:id` answers with the
 * caller's role and nothing else — because the document only exists as a CRDT. Joining
 * with an empty version vector asks for everything, which is also exactly what a new
 * browser tab does, so the check exercises the same path a user would.
 *
 * Tombstoned characters are included: what is being checked is that every operation
 * arrived, not what is currently visible.
 */
export function readAllText(session, docId, clientId) {
  const ticket = wsTicket(session, docId);
  let text = '';
  let settled = false;

  ws.connect(socketUrl(), {}, (socket) => {
    socket.on('open', () => {
      socket.send(JSON.stringify({ t: 'join', v: 1, docId, clientId, sv: {}, ticket }));
    });

    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.t !== 'sync') return;
      for (const op of message.update.inserts ?? []) text += String(op.value);
      settled = true;
      socket.close();
    });

    socket.setTimeout(() => {
      socket.close();
    }, 30000);
  });

  if (!settled) fail('never received a sync message when reading the document back');
  return text;
}

/**
 * One replica's outgoing operations.
 *
 * Keeps the two counters a replica needs and nothing else: `seq` numbers its own
 * characters, and `lamport` has to exceed the origin's, which for a self-chained run
 * means simply counting up.
 */
export function replica(clientId) {
  let seq = 0;
  let lamport = 0;
  let previous = null;

  return {
    clientId,
    /** An update inserting `text` after this replica's last character. */
    insert(text) {
      const id = { client: clientId, seq };
      lamport += 1;
      const op = { id, lamport, origin: previous, value: text };
      seq += text.length;
      lamport += text.length - 1;
      previous = { client: clientId, seq: seq - 1 };
      return { inserts: [op], deletes: [] };
    },
    /** Raises the clock to stay above what has been seen from others. */
    observe(seenLamport) {
      if (seenLamport > lamport) lamport = seenLamport;
    },
    /** What this replica has produced, which is all it can truthfully claim. */
    versionVector() {
      return seq === 0 ? {} : { [clientId]: seq };
    },
  };
}
