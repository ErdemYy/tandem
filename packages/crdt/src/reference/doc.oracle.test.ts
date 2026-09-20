import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  applyCommand,
  applyCommandToString,
  applyPatches,
  editCommands,
  fuzzRuns,
  textWithAstralChars,
} from './doc.testkit.js';
import { Doc } from './doc.js';

/**
 * With a single writer there is nothing clever for a CRDT to do: it must behave exactly
 * like a plain string. That makes `String.prototype.slice` a perfect oracle, and any
 * disagreement is unambiguously a bug in the CRDT rather than a question of taste.
 */
describe('Doc — single-writer oracle', () => {
  it('matches a plain string for any sequence of edits', () => {
    fc.assert(
      fc.property(editCommands(60), (commands) => {
        const doc = new Doc('A');
        let oracle = '';

        for (const command of commands) {
          applyCommand(doc, command);
          oracle = applyCommandToString(oracle, command);
          expect(doc.toString()).toBe(oracle);
          expect(doc.length).toBe(oracle.length);
        }
      }),
      { numRuns: fuzzRuns(1000) },
    );
  });

  it('matches a plain string when the text contains emoji and accents', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constant('insert' as const),
            at: fc.nat({ max: 1000 }),
            text: textWithAstralChars,
          }),
          { maxLength: 25 },
        ),
        (commands) => {
          const doc = new Doc('A');
          let oracle = '';
          for (const command of commands) {
            applyCommand(doc, command);
            oracle = applyCommandToString(oracle, command);
          }
          expect(doc.toString()).toBe(oracle);
        },
      ),
      { numRuns: fuzzRuns(500) },
    );
  });
});

/**
 * Patches are what the editor actually applies. If `applyUpdate` returns a patch list
 * that does not reproduce the document's new text when replayed against its old text,
 * the editor and the CRDT drift apart and the screen stops matching the model.
 */
describe('Doc — patches reproduce the text', () => {
  it('replaying the returned patches turns the old text into the new text', () => {
    fc.assert(
      fc.property(editCommands(40), editCommands(40), (aCommands, bCommands) => {
        const a = new Doc('A');
        const b = new Doc('B');
        const updates = [];

        for (const command of aCommands) updates.push(applyCommand(a, command));
        for (const command of bCommands) updates.push(applyCommand(b, command));

        // b hears everything a did, one update at a time, checking after each one.
        for (const update of updates) {
          const before = b.toString();
          const patches = b.applyUpdate(update);
          expect(applyPatches(before, patches)).toBe(b.toString());
        }
      }),
      { numRuns: fuzzRuns(1000) },
    );
  });
});
