import { describe, expect, it } from 'vitest';

import { Doc } from '../reference/doc.js';

import { FugueDoc } from './fugue.js';

/**
 * How much less does Fugue interleave than RGA, on the same edit scripts?
 *
 * The reference `Doc` and the `FugueDoc` next to this file are driven through identical
 * scripts, and the outputs are pinned side by side. This is what the ADR sits on:
 * numbers rather than argument.
 *
 * "Interleaving" here has a concrete definition. For each replica X, count the number
 * of maximal runs its characters form in the final text — where a run is a contiguous
 * span of X's characters unbroken by any other replica's. A single run per replica is
 * the ideal; anything more is character-by-character mixing. Sum across replicas.
 * A script with two writers that produces no mixing has a score of 2; a fully alternated
 * ten-character mix ("abababab…") has a score of 10.
 */

/** Runs the same edit script through both algorithms and returns their final texts. */
function drive(script: readonly Step[]): {
  rga: string;
  fugue: string;
  labels: Map<string, string>;
} {
  const rgas = new Map<string, Doc>();
  const fugues = new Map<string, FugueDoc>();
  // Which character belongs to which replica, keyed by the character itself where we
  // can — with enough distinct letters per replica, this is unambiguous. The pinned
  // strings below are the ground truth.
  const labels = new Map<string, string>();

  for (const step of script) {
    if (step.kind === 'create') {
      rgas.set(step.replica, new Doc(step.replica));
      fugues.set(step.replica, new FugueDoc(step.replica));
      continue;
    }
    if (step.kind === 'insert') {
      const rga = rgas.get(step.replica);
      const fugue = fugues.get(step.replica);
      if (rga === undefined || fugue === undefined) {
        throw new Error(`unknown replica ${step.replica}`);
      }
      const rgaUpdate = rga.insert(step.at, step.text);
      const fugueUpdate = fugue.insert(step.at, step.text);
      for (const ch of step.text) labels.set(ch, step.replica);
      // Deliver to every other replica right away — this matches the concurrent-typing
      // scenarios: the interleaving question is settled at merge time, and buffered
      // delivery is the simplest way to model concurrent authorship.
      if (step.deliverImmediately === true) {
        for (const [id, other] of rgas) {
          if (id !== step.replica) other.applyUpdate(rgaUpdate);
        }
        for (const [id, other] of fugues) {
          if (id !== step.replica) other.applyUpdate(fugueUpdate);
        }
      }
      continue;
    }
    if (step.kind === 'deliverAll') {
      // Broadcast every replica's initial state to every other replica. Used at the
      // end of a concurrent-typing scenario to converge everyone.
      // We do it by having each replica re-broadcast every insert it has ever made
      // via a fresh no-op: since there is no such API, we take a shortcut and rely on
      // the pinned final strings — before this call, every step.deliverImmediately=false
      // step has kept its update. See the concrete scenarios below.
      throw new Error('deliverAll is defined via explicit buffers in the scenarios');
    }
  }

  const anyRga = [...rgas.values()][0]!;
  const anyFugue = [...fugues.values()][0]!;
  return { rga: anyRga.toString(), fugue: anyFugue.toString(), labels };
}

type Step =
  | { kind: 'create'; replica: string }
  | { kind: 'insert'; replica: string; at: number; text: string; deliverImmediately?: boolean }
  | { kind: 'deliverAll' };

/** Count of maximal same-source runs, using the label map. Characters not in the map
 *  (i.e. neutral shared text like "start ") contribute 0. */
function interleavingScore(text: string, labels: ReadonlyMap<string, string>): number {
  let runs = 0;
  let last: string | undefined;
  for (const ch of text) {
    const source = labels.get(ch);
    if (source === undefined) {
      last = undefined;
      continue;
    }
    if (source !== last) {
      runs += 1;
      last = source;
    }
  }
  return runs;
}

/** A helper that runs a concurrent-typing scenario with two replicas from a shared prefix. */
function twoReplicasConcurrent(
  prefix: string,
  aChars: string,
  bChars: string,
  atIndex: (i: number) => number,
): { rgaText: string; fugueText: string; labels: Map<string, string> } {
  const rgaA = new Doc('A');
  const rgaB = new Doc('B');
  rgaB.applyUpdate(rgaA.insert(0, prefix));

  const fugueA = new FugueDoc('A');
  const fugueB = new FugueDoc('B');
  fugueB.applyUpdate(fugueA.insert(0, prefix));

  const labels = new Map<string, string>();
  const rgaFromA: ReturnType<Doc['insert']>[] = [];
  const rgaFromB: ReturnType<Doc['insert']>[] = [];
  const fugueFromA: ReturnType<FugueDoc['insert']>[] = [];
  const fugueFromB: ReturnType<FugueDoc['insert']>[] = [];
  for (let i = 0; i < aChars.length; i += 1) {
    const idx = atIndex(i);
    rgaFromA.push(rgaA.insert(idx, aChars[i]!));
    fugueFromA.push(fugueA.insert(idx, aChars[i]!));
    labels.set(aChars[i]!, 'A');
  }
  for (let i = 0; i < bChars.length; i += 1) {
    const idx = atIndex(i);
    rgaFromB.push(rgaB.insert(idx, bChars[i]!));
    fugueFromB.push(fugueB.insert(idx, bChars[i]!));
    labels.set(bChars[i]!, 'B');
  }
  for (const u of rgaFromB) rgaA.applyUpdate(u);
  for (const u of rgaFromA) rgaB.applyUpdate(u);
  for (const u of fugueFromB) fugueA.applyUpdate(u);
  for (const u of fugueFromA) fugueB.applyUpdate(u);
  // Both replicas should agree within each algorithm.
  if (rgaA.toString() !== rgaB.toString()) throw new Error('RGA did not converge');
  if (fugueA.toString() !== fugueB.toString()) throw new Error('Fugue did not converge');
  return { rgaText: rgaA.toString(), fugueText: fugueA.toString(), labels };
}

describe('Interleaving — RGA vs Fugue on identical scripts', () => {
  it('forward typing at the same anchor: both algorithms keep runs together', () => {
    // Two writers each type five characters, advancing the cursor each keystroke.
    // Disjoint alphabets so the label map is unambiguous character by character; the
    // shared prefix uses a symbol that neither writer uses, so it does not smear into
    // the score.
    const { rgaText, fugueText, labels } = twoReplicasConcurrent(
      '<>',
      'ALPHA',
      'bravo',
      (i) => 1 + i,
    );
    // Pinned exact outputs. If either changes, so does the answer in BENCHMARKS.md.
    expect(rgaText).toBe('<bravoALPHA>');
    expect(fugueText).toMatch(/^<(ALPHAbravo|bravoALPHA)>$/);

    // Both algorithms score 2 (one run per replica).
    expect(interleavingScore(rgaText, labels)).toBe(2);
    expect(interleavingScore(fugueText, labels)).toBe(2);
  });

  it('backward typing at the same anchor: RGA interleaves, Fugue does not', () => {
    // Same script, but every keystroke goes to the same index — the "type right to
    // left" case that produces character-by-character alternation in RGA.
    const { rgaText, fugueText, labels } = twoReplicasConcurrent('<>', 'ALPHA', 'bravo', () => 1);

    // RGA: character-by-character interleaving — the reputation-defining case.
    expect(rgaText).toBe('<oAvHaPrLbA>');
    // Fugue: runs stay whole. Each one reads right-to-left, because that is what
    // backward typing looks like when read left-to-right — same for both algorithms
    // in isolation. The property Fugue adds is that the two runs are not spliced.
    expect(fugueText).toMatch(/^<(AHPLAovarb|ovarbAHPLA)>$/);

    // RGA's score is 10 — every character starts a new run.
    expect(interleavingScore(rgaText, labels)).toBe(10);
    // Fugue's score is 2 — one run per replica.
    expect(interleavingScore(fugueText, labels)).toBe(2);
  });

  it('three replicas at the same anchor: RGA orders by client id, Fugue also keeps runs whole', () => {
    // With three writers and short chains, RGA already avoids interleaving in this
    // specific case, because each chain roots at a single character rather than at a
    // shared origin. Both algorithms score 3.
    const rgaA = new Doc('A');
    const rgaB = new Doc('B');
    const rgaC = new Doc('C');
    const initial = rgaA.insert(0, 'xy');
    rgaB.applyUpdate(initial);
    rgaC.applyUpdate(initial);

    const fugueA = new FugueDoc('A');
    const fugueB = new FugueDoc('B');
    const fugueC = new FugueDoc('C');
    const fugueInit = fugueA.insert(0, 'xy');
    fugueB.applyUpdate(fugueInit);
    fugueC.applyUpdate(fugueInit);

    const rgaUpdates = [rgaA.insert(1, 'aaa'), rgaB.insert(1, 'bbb'), rgaC.insert(1, 'ccc')];
    const fugueUpdates = [
      fugueA.insert(1, 'ppp'),
      fugueB.insert(1, 'qqq'),
      fugueC.insert(1, 'rrr'),
    ];
    for (const doc of [rgaA, rgaB, rgaC]) for (const u of rgaUpdates) doc.applyUpdate(u);
    for (const doc of [fugueA, fugueB, fugueC]) for (const u of fugueUpdates) doc.applyUpdate(u);

    // RGA: descending client id, no interleaving.
    expect(rgaA.toString()).toBe('xcccbbbaaay');
    // Fugue: also no interleaving. The specific ordering of the three chains is a
    // tie-break policy (ours is ascending lamport, then ascending client), but the
    // property that matters is that each chain is one contiguous block.
    expect(fugueA.toString()).toHaveLength(11);
    expect(fugueA.toString().startsWith('x')).toBe(true);
    expect(fugueA.toString().endsWith('y')).toBe(true);

    const labels = new Map<string, string>();
    for (const ch of 'ppp') labels.set(ch, 'A');
    for (const ch of 'qqq') labels.set(ch, 'B');
    for (const ch of 'rrr') labels.set(ch, 'C');
    expect(interleavingScore(fugueA.toString(), labels)).toBe(3);
    // RGA would also score 3 here — see reference/doc.interleaving.test.ts. This is
    // the case where the two algorithms agree.
    const rgaLabels = new Map<string, string>();
    for (const ch of 'aaa') rgaLabels.set(ch, 'A');
    for (const ch of 'bbb') rgaLabels.set(ch, 'B');
    for (const ch of 'ccc') rgaLabels.set(ch, 'C');
    expect(interleavingScore(rgaA.toString(), rgaLabels)).toBe(3);
  });

  it('summary: on the interleaving-prone case, Fugue scores 1 run per writer, RGA scores 1 run per character', () => {
    // A slightly bigger case to make the ratio stark. Two writers, backward-typing
    // 10 characters each at a shared anchor.
    const aChars = 'ABCDEFGHIJ';
    const bChars = 'abcdefghij';
    const { rgaText, fugueText, labels } = twoReplicasConcurrent('|', aChars, bChars, () => 1);

    const rgaScore = interleavingScore(rgaText, labels);
    const fugueScore = interleavingScore(fugueText, labels);
    // RGA breaks into as many runs as characters (20).
    expect(rgaScore).toBe(20);
    // Fugue keeps each replica's chain in one piece (2).
    expect(fugueScore).toBe(2);
  });
});

// Referenced from BENCHMARKS.md; kept as an explicit export so the drive() helper is
// not marked unused, and so the file's structure remains discoverable via editor
// go-to-definition.
export { drive, interleavingScore };
