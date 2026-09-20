import { describe, expect, it } from 'vitest';

import { describeFailure, fuzz, runScenario } from './network.js';

/**
 * The Phase 1 Definition of Done: five replicas, 20% message loss, reordering and
 * random disconnections — 1,000 seeds must all converge.
 *
 * Set SIM_SEEDS to run more:  SIM_SEEDS=100000 pnpm test
 */
function seedCount(fallback: number): number {
  const raw = process.env.SIM_SEEDS;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

describe('network simulator', () => {
  it('is deterministic: the same seed replays exactly', () => {
    const first = runScenario(12345);
    const second = runScenario(12345);
    expect(second.texts).toEqual(first.texts);
    expect(second.stats).toEqual(first.stats);
  });

  it('different seeds explore different histories', () => {
    expect(runScenario(1).texts[0]).not.toBe(runScenario(2).texts[0]);
  });

  it('actually loses messages and drops replicas, or the run proves nothing', () => {
    // A convergence test over a perfect network is a test of nothing. This guards
    // against a future change quietly turning the chaos off.
    const result = runScenario(2026);
    expect(result.stats.dropped).toBeGreaterThan(0);
    expect(result.stats.duplicated).toBeGreaterThan(0);
    expect(result.stats.disconnects).toBeGreaterThan(0);
    expect(result.stats.edits).toBeGreaterThan(100);
    expect(result.texts[0]?.length).toBeGreaterThan(50);
  });

  it('converges across 1000 seeds with 20% loss, reordering and disconnections', () => {
    const seeds = seedCount(1000);
    const report = fuzz(seeds);
    if (report.failures.length > 0) {
      throw new Error(
        `${String(report.failures.length)} of ${String(seeds)} seeds diverged:\n` +
          report.failures.slice(0, 3).map(describeFailure).join('\n\n'),
      );
    }
    expect(report.failures).toEqual([]);
  });

  it('converges under a total network outage followed by reconnection', () => {
    // Every message is lost; the only thing that can repair the replicas is the
    // version-vector exchange in the settle phase.
    const report = fuzz(100, { lossRate: 1, ticks: 60 });
    expect(report.failures).toEqual([]);
  });

  it('converges with heavy reordering and long delays', () => {
    const report = fuzz(200, { maxDelay: 25, lossRate: 0.05, duplicateRate: 0.4 });
    expect(report.failures).toEqual([]);
  });

  it('converges with two replicas that are offline most of the time', () => {
    const report = fuzz(200, { replicas: 2, disconnectRate: 0.4, reconnectRate: 0.1 });
    expect(report.failures).toEqual([]);
  });
});
