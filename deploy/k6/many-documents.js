/**
 * Scenario 2: many documents, two writers in each.
 *
 *   docker run --rm -i --add-host=host.docker.internal:host-gateway \
 *     -v "$PWD/deploy/k6:/scripts" -e DOCUMENTS=500 grafana/k6 run /scripts/many-documents.js
 *
 * This is the opposite pressure to `single-document.js`. There, one document is
 * contended and the cost is in the CRDT. Here almost nothing is contended and the cost
 * is in holding a great many rooms in memory across three instances that do not share
 * any — which is the part of the Phase 5 design that scales worst, because each instance
 * keeps its own replica of every document it serves.
 *
 * A document is served by whichever instance a client's socket landed on, and the two
 * writers in a pair usually land on different ones. So this also measures the cluster
 * bus under fan-out rather than under contention.
 */

import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

import { createDocument, readAllText, register, replica, socketUrl, wsTicket } from './lib.js';

const propagation = new Trend('tandem_propagation_ms', true);
const sent = new Counter('tandem_markers_sent');
const received = new Counter('tandem_markers_received');
const errors = new Rate('tandem_socket_errors');
const roomsConverged = new Rate('tandem_rooms_converged');

const DOCUMENTS = Number(__ENV.DOCUMENTS || 100);
const SECONDS = Number(__ENV.SECONDS || 30);
const RATE = Number(__ENV.RATE || 2);
/** Seconds to stay connected after the last keystroke; see single-document.js. */
const DRAIN = Number(__ENV.DRAIN || 10);
/** Two writers per document, as the plan specifies. */
const VUS = DOCUMENTS * 2;

export const options = {
  scenarios: {
    pairs: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: `${String(SECONDS + DRAIN + 120)}s`,
    },
  },
  thresholds: {
    tandem_socket_errors: ['rate<0.05'],
    tandem_rooms_converged: ['rate>0.99'],
  },
  // Creating hundreds of documents over HTTP is not instant, and the default would call
  // it a failure rather than a setup.
  setupTimeout: '300s',
  teardownTimeout: '300s',
};

export function setup() {
  const session = register('many-docs');
  const documents = [];
  for (let i = 0; i < DOCUMENTS; i += 1) {
    documents.push(createDocument(session, `k6 document ${String(i)}`));
  }
  return { session, documents };
}

export default function (data) {
  // Virtual users are numbered from one, and consecutive pairs share a document.
  const docId = data.documents[Math.floor((__VU - 1) / 2) % data.documents.length];
  const clientId = `k6-${String(__VU)}`;
  const me = replica(clientId);
  const ticket = wsTicket(data.session, docId);

  const deadline = Date.now() + SECONDS * 1000;
  let mid = 0;

  const response = ws.connect(socketUrl(), {}, (socket) => {
    socket.on('open', () => {
      socket.send(JSON.stringify({ t: 'join', v: 1, docId, clientId, sv: {}, ticket }));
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
  sleep(5);

  // Sampled rather than exhaustive: reading every one of five hundred documents back
  // would take longer than the run itself, and a sample large enough to catch a
  // systematic failure is what is actually wanted. A single document that lost a
  // writer's work is what this is looking for.
  const sampleSize = Math.min(25, data.documents.length);
  const step = Math.max(1, Math.floor(data.documents.length / sampleSize));

  let checked = 0;
  let complete = 0;
  for (let i = 0; i < data.documents.length; i += step) {
    const text = readAllText(data.session, data.documents[i], `k6-reader-${String(i)}`);
    const writers = new Set((text.match(/(\d+):\d+\|/g) || []).map((m) => m.split(':')[0]));
    const converged = writers.size === 2;
    roomsConverged.add(converged);
    checked += 1;
    if (converged) complete += 1;
  }

  console.log(
    `sampled ${String(checked)} of ${String(data.documents.length)} documents; ` +
      `${String(complete)} held both writers' work`,
  );
  check(null, { 'every sampled document holds both writers': () => complete === checked });
}
