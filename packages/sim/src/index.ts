/**
 * @tandem/sim — a deterministic network simulator and fuzz harness for the CRDT.
 *
 * Everything is driven from a single seed, so a failing run is reproducible on any
 * machine at any time. Seeds that have ever failed live in `src/regressions/` and run
 * on every commit.
 */

export { createRng, type Rng } from './rng.js';
export {
  describeFailure,
  fuzz,
  runScenario,
  type FuzzReport,
  type ScenarioOptions,
  type ScenarioResult,
  type ScenarioStats,
} from './network.js';
