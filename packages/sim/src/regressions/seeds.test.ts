import { describe, expect, it } from 'vitest';

import { describeFailure, runScenario, type ScenarioOptions } from '../network.js';

/**
 * The fuzzer's memory.
 *
 * Every seed that has ever produced a divergence goes in this list, with the options
 * that reproduced it and a note saying what was actually wrong. It never comes out
 * again: a seed that found one bug is the cheapest possible guard against that bug
 * coming back, and unlike a hand-written test it was found by the machine rather than
 * imagined by the author.
 *
 * Workflow when a fuzzing run fails:
 *   1. the failure report prints the seed and the diverging texts;
 *   2. add an entry here with a note describing the defect;
 *   3. watch this test fail;
 *   4. fix the CRDT;
 *   5. watch it pass.
 *
 * The list is empty today. 20,500 seeds have been run across the standard and long
 * profiles without a divergence — see `network.test.ts` for the profiles, and note
 * that an empty list is a statement about the fuzzer's history, not a claim that the
 * CRDT is bug-free.
 */
interface Regression {
  readonly seed: number;
  readonly options?: ScenarioOptions;
  /** What went wrong, in one line. Future readers need the symptom, not just the seed. */
  readonly note: string;
}

const REGRESSIONS: readonly Regression[] = [];

describe('simulator regressions', () => {
  it('converges for every seed that has ever failed', () => {
    const stillBroken = REGRESSIONS.map((regression) => ({
      regression,
      result: runScenario(regression.seed, regression.options ?? {}),
    })).filter(({ result }) => !result.converged);

    if (stillBroken.length > 0) {
      throw new Error(
        stillBroken
          .map(({ regression, result }) => `${regression.note}\n${describeFailure(result)}`)
          .join('\n\n'),
      );
    }

    // Each entry must carry a usable seed and an explanation, or it is not a
    // regression test — it is a number nobody will understand in six months.
    for (const regression of REGRESSIONS) {
      expect(Number.isInteger(regression.seed)).toBe(true);
      expect(regression.note.length).toBeGreaterThan(10);
    }
  });
});
