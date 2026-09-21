import type { Update } from '@tandem/crdt';
import type { AwarenessState } from '@tandem/protocol';
import { Redis } from 'ioredis';

/**
 * The channel between server instances.
 *
 * Several instances can hold the same document at once — there is no sticky routing, so
 * two people editing together may well land on different servers. Each instance keeps
 * its own in-memory replica, and this is how an edit reaches the others.
 *
 * Redis pub/sub is at-most-once: a message published while a subscriber is reconnecting
 * is simply gone. That is why the bus is not the only path — `DocRoom.repair()` reads
 * the operation log directly, and the cursor it uses is correct because of ADR-0005.
 */

export interface OperationsBroadcast {
  readonly kind: 'ops';
  /** Who published it, so an instance can ignore the echo of its own message. */
  readonly instanceId: string;
  readonly update: Update;
  /**
   * The highest `global_seq` in this batch.
   *
   * The plan's section 8.2 does not carry this, which leaves every other instance
   * unable to advance its anti-entropy cursor: it would have received the operations
   * but still believe it was behind, and re-read them from Postgres on the next sweep.
   */
  readonly lastGlobalSeq: number;
}

/**
 * Somebody's cursor, on its way to the instances serving the other people in the room.
 *
 * Presence rides the same bus as operations but is never written anywhere: a cursor is
 * worthless a second after its owner disconnects. Losing one of these messages costs a
 * cursor that reappears on the next heartbeat, which is why there is no anti-entropy
 * for presence and does not need to be.
 */
export interface PresenceBroadcast {
  readonly kind: 'presence';
  readonly instanceId: string;
  readonly clientId: string;
  readonly state: AwarenessState | null;
}

export type DocumentBroadcast = OperationsBroadcast | PresenceBroadcast;

export type BroadcastHandler = (documentId: string, message: DocumentBroadcast) => void;

export interface ClusterBus {
  readonly publish: (documentId: string, message: DocumentBroadcast) => Promise<void>;
  readonly subscribe: (handler: BroadcastHandler) => Promise<void>;
  /** Called after the bus reconnects, so rooms can repair whatever they missed. */
  readonly onReconnect: (handler: () => void) => void;
  readonly connected: () => boolean;
  readonly close: () => Promise<void>;
}

const CHANNEL_PREFIX = 'tandem:doc:';

function channelFor(documentId: string): string {
  return `${CHANNEL_PREFIX}${documentId}`;
}

function documentIdFrom(channel: string): string | null {
  return channel.startsWith(CHANNEL_PREFIX) ? channel.slice(CHANNEL_PREFIX.length) : null;
}

/**
 * A bus that goes nowhere.
 *
 * Used when a single instance is running and in tests that are not about clustering.
 * Publishing is a no-op rather than an error: a single server is a legitimate
 * deployment, not a degraded one.
 */
export function nullBus(): ClusterBus {
  return {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve(),
    onReconnect: () => undefined,
    connected: () => true,
    close: () => Promise.resolve(),
  };
}

export interface RedisBusOptions {
  readonly url: string;
  /** Called when publishing or parsing fails. Failures are never thrown at callers. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Redis-backed pub/sub.
 *
 * Two connections, because a Redis client in subscriber mode cannot run other commands.
 *
 * Every document gets its own channel. A single channel with the document id inside the
 * payload would be simpler, but it would also deliver every document's traffic to every
 * instance, which is the opposite of what holding rooms in memory is for.
 */
export function redisBus(options: RedisBusOptions): ClusterBus {
  const report = options.onError ?? ((): void => undefined);
  // `lazyConnect` is off: the connection should be established, and failing loudly at
  // startup is better than discovering it on the first edit.
  const publisher = new Redis(options.url, { maxRetriesPerRequest: null });
  const subscriber = new Redis(options.url, { maxRetriesPerRequest: null });

  let handler: BroadcastHandler | null = null;
  const reconnectHandlers: (() => void)[] = [];
  let everConnected = false;

  publisher.on('error', report);
  subscriber.on('error', report);

  subscriber.on('ready', () => {
    if (everConnected) {
      // Anything published while we were away is gone — pub/sub does not replay. The
      // rooms repair themselves from Postgres instead.
      for (const onReconnect of reconnectHandlers) onReconnect();
    }
    everConnected = true;
  });

  subscriber.on('pmessage', (_pattern: string, channel: string, payload: string) => {
    const documentId = documentIdFrom(channel);
    if (documentId === null || handler === null) return;
    try {
      handler(documentId, JSON.parse(payload) as DocumentBroadcast);
    } catch (error) {
      // A malformed payload is somebody else's bug, not a reason to stop consuming.
      report(error);
    }
  });

  return {
    publish: async (documentId, message) => {
      try {
        await publisher.publish(channelFor(documentId), JSON.stringify(message));
      } catch (error) {
        // A failed publish is not a failed edit: the operation is already committed,
        // and the other instances will pick it up through anti-entropy.
        report(error);
      }
    },
    subscribe: async (next) => {
      handler = next;
      await subscriber.psubscribe(`${CHANNEL_PREFIX}*`);
    },
    onReconnect: (next) => reconnectHandlers.push(next),
    connected: () => subscriber.status === 'ready',
    close: async () => {
      handler = null;
      await Promise.allSettled([publisher.quit(), subscriber.quit()]);
    },
  };
}
