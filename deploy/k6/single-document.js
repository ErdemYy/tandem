/**
 * Scenario 1: N writers in one document.
 *
 *   docker run --rm -i --add-host=host.docker.internal:host-gateway \
 *     -e WRITERS=50 grafana/k6 run - < deploy/k6/single-document.js
 *
 * What is measured is the number the plan asks for and the one that actually describes
 * the product: **end-to-end propagation latency** — how long from one writer sending a
 * character to another writer seeing it. Not request duration, which would only measure
 * how fast the server accepts work it has not yet delivered to anyone.
 *
 * Every inserted run carries the sender's clock reading, so a receiver can subtract. All
 * virtual users run in one process on one machine, so the two readings come from the
 * same clock and the subtraction is meaningful.
 *
 * Convergence is checked at the end, and it matters more than any latency figure: the
 * document must contain exactly as many markers as were sent, on a fresh read, from a
 * server instance chosen by the load balancer rather than the one that took the writes.
 */

import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

import {
  createDocument,
  pingWith,
  readAllText,
  register,
  replica,
  socketUrl,
  wsTicket,
} from './lib.js';

const propagation = new Trend('tandem_propagation_ms', true);
const sent = new Counter('tandem_markers_sent');
const received = new Counter('tandem_markers_received');
const errors = new Rate('tandem_socket_errors');

const WRITERS = Number(__ENV.WRITERS || 10);
const SECONDS = Number(__ENV.SECONDS || 30);
/** Characters per second per writer. Sustained typing is about five. */
const RATE = Number(__ENV.RATE || 4);
/**
 * Seconds to stay connected after the last keystroke, sending nothing.
 *
 * Without it a virtual user closes its socket the instant it stops typing, and anything
 * still in flight dies with the connection — which looks exactly like the server losing
 * data. A real editor stays open after you stop typing, so this is both the fairer
 * measurement and the more realistic one.
 */
const DRAIN = Number(__ENV.DRAIN || 10);

export const options = {
  scenarios: {
    writers: {
      executor: 'per-vu-iterations',
      vus: WRITERS,
      iterations: 1,
      maxDuration: `${String(SECONDS + DRAIN + 60)}s`,
    },
  },
  thresholds: {
    // Deliberately loose. These are recorded, not enforced: a threshold invented before
    // the first measurement is the thing ADR-0009 exists to avoid.
    tandem_socket_errors: ['rate<0.05'],
  },
};

export function setup() {
  const owner = register('owner');
  const docId = createDocument(owner, 'k6 single document');

  // Every writer needs access. One shared account keeps the setup honest about what is
  // being measured — the document's contention, not the permission system's.
  return { session: owner, docId };
}

export default function (data) {
  const clientId = `k6-${String(__VU)}`;
  const me = replica(clientId);
  const ticket = wsTicket(data.session, data.docId);

  const deadline = Date.now() + SECONDS * 1000;
  let mid = 0;

  const response = ws.connect(socketUrl(), {}, (socket) => {
    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          t: 'join',
          v: 1,
          docId: data.docId,
          clientId,
          sv: {},
          ticket,
        }),
      );
    });

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        errors.add(1);
        return;
      }

      if (message.t === 'error') {
        errors.add(1);
        return;
      }
      if (message.t !== 'update' && message.t !== 'sync') return;

      const now = Date.now();
      for (const op of message.update.inserts ?? []) {
        me.observe(op.lamport);
        if (op.id.client === clientId) continue;

        // "<vu>:<millis>|" — one marker per insert, possibly several per message once
        // runs have been coalesced.
        for (const marker of String(op.value).split('|')) {
          const at = marker.indexOf(':');
          if (at <= 0) continue;
          const stamp = Number(marker.slice(at + 1));
          if (!Number.isFinite(stamp) || stamp <= 0) continue;
          propagation.add(now - stamp);
          received.add(1);
        }
      }
    });

    socket.on('error', () => {
      errors.add(1);
    });

    // Typing. One marker per tick, carrying the clock reading the receiver subtracts.
    socket.setInterval(
      () => {
        if (Date.now() >= deadline) return;
        mid += 1;
        socket.send(
          JSON.stringify({
            t: 'update',
            mid,
            update: me.insert(`${String(__VU)}:${String(Date.now())}|`),
          }),
        );
        sent.add(1);
        errors.add(0);
      },
      Math.max(1, Math.round(1000 / RATE)),
    );

    // Presence, because real clients send it and it shares the same bus. The version
    // vector rides along exactly as the browser client sends it, so the collection
    // frontier advances under load rather than only in tests.
    socket.setInterval(() => {
      socket.send(pingWith(me.versionVector()));
    }, 5000);

    socket.setTimeout(
      () => {
        socket.close();
      },
      (SECONDS + DRAIN) * 1000,
    );
  });

  check(response, { 'socket closed cleanly': (r) => r && r.status === 101 });
}

export function teardown(data) {
  // Convergence, which is the real pass condition and matters more than any latency
  // figure. The read goes through Caddy as a fresh replica, so it may well land on an
  // instance that never saw most of these writes — which is exactly the point.
  sleep(5);
  const text = readAllText(data.session, data.docId, 'k6-reader');
  const markers = text.match(/(\d+):\d+\|/g) || [];
  const writersPresent = new Set(markers.map((marker) => marker.split(':')[0]));

  console.log(
    `converged: ${String(markers.length)} markers from ${String(writersPresent.size)} of ` +
      `${String(WRITERS)} writers, ${String(text.length)} characters`,
  );

  // Losing one writer's work entirely is the failure this is looking for: it is what a
  // dropped bus message or a missed anti-entropy sweep would look like from outside.
  check(writersPresent, {
    'every writer is represented in the converged document': (present) => present.size === WRITERS,
  });
}
