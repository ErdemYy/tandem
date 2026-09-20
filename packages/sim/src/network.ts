import { Doc, type Update } from '@tandem/crdt';

import { createRng, type Rng } from './rng.js';

/**
 * A deterministic network simulator for the CRDT.
 *
 * Property tests cover what a replica does with an operation; this covers what the
 * network does to it on the way. Messages are delayed by varying amounts (so they
 * arrive out of order), dropped, duplicated, and replicas drop offline and come back.
 *
 * Everything is driven from a single seed. That is the whole point: when a run fails,
 * the seed alone reproduces it exactly, and the seed goes into `regressions/` as a
 * permanent test.
 *
 * Recovery is modelled the way the real system does it (PROJECT_PLAN.md section 7): a
 * replica that reconnects does not replay a log, it exchanges version vectors and asks
 * for what it is missing. There is no separate "offline mode" here either.
 */

export interface ScenarioOptions {
  readonly replicas?: number;
  /** Simulation steps. Each step is one round of edits and one round of deliveries. */
  readonly ticks?: number;
  /** Probability that a message in flight is lost outright. */
  readonly lossRate?: number;
  /** Probability that a message is delivered twice. */
  readonly duplicateRate?: number;
  /** Upper bound on delivery delay, in ticks. Anything above 1 reorders messages. */
  readonly maxDelay?: number;
  /** Probability that an online replica makes an edit on a given tick. */
  readonly editRate?: number;
  /** Probability that an online replica drops offline on a given tick. */
  readonly disconnectRate?: number;
  /** Probability that an offline replica comes back on a given tick. */
  readonly reconnectRate?: number;
}

export interface ScenarioStats {
  readonly edits: number;
  readonly sent: number;
  readonly delivered: number;
  readonly dropped: number;
  readonly duplicated: number;
  readonly disconnects: number;
  readonly reconnects: number;
  /** Rounds of version-vector exchange the final settle phase needed. */
  readonly settleRounds: number;
}

export interface ScenarioResult {
  readonly seed: number;
  readonly converged: boolean;
  readonly texts: readonly string[];
  readonly pending: readonly number[];
  readonly stats: ScenarioStats;
}

interface InFlight {
  readonly to: number;
  readonly update: Update;
  readonly deliverAt: number;
}

const DEFAULTS = {
  replicas: 5,
  ticks: 120,
  lossRate: 0.2,
  duplicateRate: 0.1,
  maxDelay: 4,
  editRate: 0.6,
  disconnectRate: 0.03,
  reconnectRate: 0.25,
} as const;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz \n';

/** One random local edit, biased towards inserting so documents actually grow. */
function randomEdit(doc: Doc, rng: Rng): Update {
  if (doc.length > 0 && rng.chance(0.3)) {
    const at = rng.int(doc.length);
    return doc.delete(at, 1 + rng.int(Math.min(4, doc.length - at)));
  }
  const length = 1 + rng.int(4);
  let text = '';
  for (let i = 0; i < length; i += 1) text += rng.pick([...ALPHABET]);
  return doc.insert(rng.int(doc.length + 1), text);
}

/**
 * Runs one scenario end to end and reports whether every replica converged.
 *
 * The run has two phases. First the chaotic one, where messages are lost and replicas
 * come and go. Then a settle phase with everyone online and the network reliable,
 * because convergence is an *eventual* guarantee — asserting it mid-partition would be
 * asserting something the algorithm never promised.
 */
export function runScenario(seed: number, options: ScenarioOptions = {}): ScenarioResult {
  const config = { ...DEFAULTS, ...options };
  const rng = createRng(seed);

  const docs = Array.from(
    { length: config.replicas },
    (_, i) => new Doc(`R${String(i).padStart(2, '0')}`),
  );
  const online = docs.map(() => true);
  let inFlight: InFlight[] = [];

  let edits = 0;
  let sent = 0;
  let delivered = 0;
  let dropped = 0;
  let duplicated = 0;
  let disconnects = 0;
  let reconnects = 0;

  const broadcast = (from: number, update: Update, tick: number): void => {
    for (let to = 0; to < docs.length; to += 1) {
      if (to === from) continue;
      sent += 1;
      if (rng.chance(config.lossRate)) {
        dropped += 1;
        continue;
      }
      inFlight.push({ to, update, deliverAt: tick + 1 + rng.int(config.maxDelay) });
      if (rng.chance(config.duplicateRate)) {
        duplicated += 1;
        inFlight.push({ to, update, deliverAt: tick + 1 + rng.int(config.maxDelay) });
      }
    }
  };

  for (let tick = 0; tick < config.ticks; tick += 1) {
    // Edits from whoever is online. An offline replica keeps editing locally — that is
    // the point of offline support — but nothing it produces reaches the network.
    for (let i = 0; i < docs.length; i += 1) {
      if (!rng.chance(config.editRate)) continue;
      const update = randomEdit(docs[i]!, rng);
      edits += 1;
      if (online[i] === true) broadcast(i, update, tick);
    }

    // Deliveries. A message aimed at an offline replica is lost; the version-vector
    // exchange on reconnect is what repairs that, not a retry queue.
    const remaining: InFlight[] = [];
    for (const message of inFlight) {
      if (message.deliverAt > tick) {
        remaining.push(message);
      } else if (online[message.to] === true) {
        docs[message.to]!.applyUpdate(message.update);
        delivered += 1;
      } else {
        dropped += 1;
      }
    }
    inFlight = remaining;

    // Replicas coming and going.
    for (let i = 0; i < docs.length; i += 1) {
      if (online[i] === true) {
        if (rng.chance(config.disconnectRate)) {
          online[i] = false;
          disconnects += 1;
        }
      } else if (rng.chance(config.reconnectRate)) {
        online[i] = true;
        reconnects += 1;
        // The handshake: the returning replica asks every peer for what it missed, and
        // hands back everything it did while it was away.
        for (let peer = 0; peer < docs.length; peer += 1) {
          if (peer === i || online[peer] !== true) continue;
          docs[i]!.applyUpdate(docs[peer]!.updateSince(docs[i]!.versionVector()));
          docs[peer]!.applyUpdate(docs[i]!.updateSince(docs[peer]!.versionVector()));
        }
      }
    }
  }

  const settleRounds = settle(docs);

  const texts = docs.map((doc) => doc.toString());
  const pending = docs.map((doc) => doc.pendingCount);

  return {
    seed,
    converged: new Set(texts).size === 1 && pending.every((count) => count === 0),
    texts,
    pending,
    stats: { edits, sent, delivered, dropped, duplicated, disconnects, reconnects, settleRounds },
  };
}

/**
 * Everyone online, network reliable: exchange version vectors until nothing changes.
 *
 * Returns the number of rounds it took. More than a couple means operations are moving
 * between replicas in long chains, which is worth noticing.
 */
function settle(docs: readonly Doc[], maxRounds = 10): number {
  for (let round = 1; round <= maxRounds; round += 1) {
    for (let to = 0; to < docs.length; to += 1) {
      for (let from = 0; from < docs.length; from += 1) {
        if (from === to) continue;
        docs[to]!.applyUpdate(docs[from]!.updateSince(docs[to]!.versionVector()));
      }
    }
    const texts = new Set(docs.map((doc) => doc.toString()));
    if (texts.size === 1 && docs.every((doc) => doc.pendingCount === 0)) return round;
  }
  return maxRounds;
}

export interface FuzzReport {
  readonly seedsRun: number;
  readonly failures: ScenarioResult[];
}

/**
 * Runs a range of seeds and collects the ones that fail.
 *
 * Failures are returned rather than thrown so a fuzzing run reports everything it found
 * instead of stopping at the first problem — the second failure is often the one that
 * explains the first.
 */
export function fuzz(seeds: number, options: ScenarioOptions = {}, firstSeed = 1): FuzzReport {
  const failures: ScenarioResult[] = [];
  for (let seed = firstSeed; seed < firstSeed + seeds; seed += 1) {
    const result = runScenario(seed, options);
    if (!result.converged) failures.push(result);
  }
  return { seedsRun: seeds, failures };
}

/** A one-line summary of a failure, ready to paste into a regression test. */
export function describeFailure(result: ScenarioResult): string {
  const distinct = [...new Set(result.texts)];
  return [
    `seed ${String(result.seed)} did not converge`,
    `  distinct texts: ${String(distinct.length)}`,
    `  pending per replica: ${result.pending.join(', ')}`,
    ...distinct.map((text, i) => `  [${String(i)}] ${JSON.stringify(text.slice(0, 120))}`),
  ].join('\n');
}
