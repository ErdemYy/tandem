import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * The metrics from PROJECT_PLAN.md section 12.1.
 *
 * Every one of them answers a question that came up while building the thing it
 * measures, rather than being a number that happened to be easy to collect:
 *
 *   pending operations   — the causal buffer must return to zero. A number that does
 *                          not is an operation stuck behind a dependency that never
 *                          arrived, and it is invisible in every other signal.
 *   anti-entropy repairs — how often Redis lost a message. Non-zero is expected;
 *                          climbing means the bus is unhealthy.
 *   tombstone ratio      — the cost of never collecting tombstones (ADR-0002), which
 *                          the MVP accepts without knowing the size of.
 *   ack latency          — what a user actually waits for before their edit is safe.
 */

export const registry = new Registry();
registry.setDefaultLabels({ service: 'tandem' });
collectDefaultMetrics({ register: registry });

export const wsConnections = new Gauge({
  name: 'tandem_ws_connections',
  help: 'Open WebSocket connections',
  registers: [registry],
});

export const docsInMemory = new Gauge({
  name: 'tandem_docs_in_memory',
  help: 'Documents currently held in memory by this instance',
  registers: [registry],
});

export const opsReceived = new Counter({
  name: 'tandem_ops_received_total',
  help: 'Operations received from clients',
  labelNames: ['kind'] as const,
  registers: [registry],
});

export const opsPersisted = new Counter({
  name: 'tandem_ops_persisted_total',
  help: 'Operations written to the database',
  registers: [registry],
});

export const applyUpdateSeconds = new Histogram({
  name: 'tandem_apply_update_seconds',
  help: 'Time spent integrating an update into the in-memory replica',
  // Integration should be sub-millisecond on the reference implementation for ordinary
  // documents; the long tail is what Phase 6 exists to fix.
  buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
  registers: [registry],
});

export const pgWriteSeconds = new Histogram({
  name: 'tandem_pg_write_seconds',
  help: 'Time spent writing a batch of operations to Postgres',
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

export const ackLatencySeconds = new Histogram({
  name: 'tandem_ack_latency_seconds',
  help: 'From receiving a client update to acknowledging it as durable',
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
  registers: [registry],
});

export const redisPublishSeconds = new Histogram({
  name: 'tandem_redis_publish_seconds',
  help: 'Time spent publishing a batch to the cluster bus',
  buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
  registers: [registry],
});

export const pendingOps = new Gauge({
  name: 'tandem_pending_ops',
  help: 'Operations waiting for a causal dependency across all rooms in memory',
  registers: [registry],
});

export const tombstoneRatio = new Gauge({
  name: 'tandem_tombstone_ratio',
  help: 'Deleted characters as a share of all characters ever inserted',
  registers: [registry],
});

export const antiEntropyRepairs = new Counter({
  name: 'tandem_antientropy_repairs_total',
  help: 'Operations recovered from the log because the bus did not deliver them',
  registers: [registry],
});

let busState: (() => boolean) | null = null;

export const tombstonesCollected = new Counter({
  name: 'tandem_tombstones_collected_total',
  help: 'Deleted characters freed once every replica was known to have them',
  registers: [registry],
});

export const busConnected = new Gauge({
  name: 'tandem_bus_connected',
  help: 'Whether the cluster bus is connected (1) or not (0)',
  registers: [registry],
  // Read at scrape time rather than on a timer. Set from the sweep instead, this gauge
  // lagged reality by up to the sweep interval — thirty seconds, against a five second
  // repair cycle. It went on reporting a healthy bus for half a minute after Redis had
  // gone away, which is the one moment it is supposed to be believed.
  collect() {
    if (busState !== null) this.set(busState() ? 1 : 0);
  },
});

/** Points the gauge at a live bus. */
export function trackBusConnection(isConnected: () => boolean): void {
  busState = isConnected;
}

export async function metricsText(): Promise<string> {
  return registry.metrics();
}
