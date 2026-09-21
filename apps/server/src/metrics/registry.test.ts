import { describe, expect, it } from 'vitest';

import { busConnected, metricsText, trackBusConnection } from './registry.js';

/**
 * The bus gauge is the one metric an alert would be built on, so what matters is that it
 * is read when it is asked for rather than whenever a timer last ran.
 */

function valueOf(text: string, name: string): number | null {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(name));
  if (line === undefined) return null;
  return Number(line.slice(line.lastIndexOf(' ') + 1));
}

describe('bus connection gauge', () => {
  it('reports the bus state at scrape time, not at set time', async () => {
    // It used to be set from a thirty second sweep, so it went on reporting a healthy
    // bus long after Redis had gone — precisely when it needed to be believed.
    let connected = true;
    trackBusConnection(() => connected);

    expect(valueOf(await metricsText(), 'tandem_bus_connected')).toBe(1);

    connected = false;
    expect(valueOf(await metricsText(), 'tandem_bus_connected')).toBe(0);

    connected = true;
    expect(valueOf(await metricsText(), 'tandem_bus_connected')).toBe(1);
  });

  it('keeps whatever was last set when no bus is being tracked', async () => {
    trackBusConnection(() => false);
    await metricsText();
    busConnected.set(1);

    // A collect callback that ignored its source would overwrite this; one that has no
    // source must leave it alone.
    expect(valueOf(await metricsText(), 'tandem_bus_connected')).toBe(0);
  });
});

describe('the exposition', () => {
  it('carries every metric the plan asks for', async () => {
    // Section 12.1 of the plan lists these by name. A dashboard panel that silently
    // charts nothing is worse than no panel, so the list is asserted rather than
    // trusted — renaming one here has to be a deliberate act.
    const expected = [
      'tandem_ws_connections',
      'tandem_docs_in_memory',
      'tandem_ops_received_total',
      'tandem_ops_persisted_total',
      'tandem_apply_update_seconds',
      'tandem_pg_write_seconds',
      'tandem_ack_latency_seconds',
      'tandem_redis_publish_seconds',
      'tandem_pending_ops',
      'tandem_tombstone_ratio',
      'tandem_antientropy_repairs_total',
      'tandem_bus_connected',
    ];
    const text = await metricsText();
    const names = new Set([...text.matchAll(/^# HELP (\S+)/gm)].map((match) => match[1] ?? ''));

    expect(expected.filter((name) => !names.has(name))).toEqual([]);
  });

  it('labels everything with the service, so instances can be told apart', async () => {
    expect(await metricsText()).toContain('service="tandem"');
  });
});
