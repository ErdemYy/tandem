import type { Update } from '@tandem/crdt';
import type { AwarenessStateV2, FileTreeOp } from '@tandem/protocol';
import { Redis } from 'ioredis';

import { redisPublishSeconds } from '../metrics/registry.js';

/**
 * Cluster bus for workspaces (ADR-0015, ADR-0017).
 *
 * Rescoped copy of `cluster/bus.ts`: same argument, same at-most-once trade-off, but
 * one channel per **workspace** rather than per document. A workspace carries three
 * kinds of broadcasts — content ops for one file, tree ops, and presence — bundled
 * onto the same channel so a subscriber only has to open one for the whole
 * workspace. The `kind` discriminator dispatches inside `WorkspaceRoom`.
 *
 * As with the docs bus, `redisWorkspaceBus` is the wire and `nullWorkspaceBus` is
 * the single-instance no-op — publishing goes nowhere, subscribing sees nothing. A
 * server running by itself is a legitimate deployment, not a degraded one.
 */

/** Content ops for one file. Fans out to peers who have that file open. */
export interface WorkspaceFileOpsBroadcast {
  readonly kind: 'file.ops';
  readonly instanceId: string;
  readonly fileId: string;
  readonly update: Update;
  /** Highest `op_counter` this batch reached, so peers' cursors can advance. */
  readonly lastOpCounter: number;
}

/**
 * Tree ops. Fan out to every member of the workspace — the tree is shared state,
 * so a rename that arrives on instance A must reach the explorer of somebody on
 * instance B. `lastTreeCounter` gives peers the same cursor-advance safety as the
 * per-file broadcast.
 */
export interface WorkspaceTreeOpsBroadcast {
  readonly kind: 'tree.ops';
  readonly instanceId: string;
  readonly ops: readonly FileTreeOp[];
  readonly lastTreeCounter: number;
}

/**
 * A cursor moving, or leaving. `null` state means "I have no cursor anymore", which
 * is not the same as disconnecting — that is `awareness.gone`, ridden on the same
 * bus so a peer disappearing on instance A also vanishes from the room on B.
 */
export interface WorkspacePresenceBroadcast {
  readonly kind: 'presence';
  readonly instanceId: string;
  readonly clientId: string;
  readonly state: AwarenessStateV2 | null;
}

export type WorkspaceBroadcast =
  WorkspaceFileOpsBroadcast | WorkspaceTreeOpsBroadcast | WorkspacePresenceBroadcast;

export type WorkspaceBroadcastHandler = (workspaceId: string, message: WorkspaceBroadcast) => void;

export interface WorkspaceBus {
  readonly publish: (workspaceId: string, message: WorkspaceBroadcast) => Promise<void>;
  readonly subscribe: (handler: WorkspaceBroadcastHandler) => Promise<void>;
  /** Called after the bus reconnects, so rooms can repair whatever they missed. */
  readonly onReconnect: (handler: () => void) => void;
  readonly connected: () => boolean;
  readonly close: () => Promise<void>;
}

const CHANNEL_PREFIX = 'tandem:ws:';

function channelFor(workspaceId: string): string {
  return `${CHANNEL_PREFIX}${workspaceId}`;
}

function workspaceIdFrom(channel: string): string | null {
  return channel.startsWith(CHANNEL_PREFIX) ? channel.slice(CHANNEL_PREFIX.length) : null;
}

/** A bus that goes nowhere. Same rationale as `nullBus` in `cluster/bus.ts`. */
export function nullWorkspaceBus(): WorkspaceBus {
  return {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve(),
    onReconnect: () => undefined,
    connected: () => true,
    close: () => Promise.resolve(),
  };
}

export interface RedisWorkspaceBusOptions {
  readonly url: string;
  readonly onError?: (error: unknown) => void;
}

/**
 * Redis-backed pub/sub for workspaces.
 *
 * Two connections because a subscriber-mode Redis client cannot run other commands.
 * The channel carries the workspace id in the key rather than in the payload so a
 * subscriber only receives traffic for workspaces it is holding — the alternative
 * (a single fan-out channel) would turn every instance into a subscriber of every
 * workspace, which is the opposite of what holding rooms in memory is for.
 */
export function redisWorkspaceBus(options: RedisWorkspaceBusOptions): WorkspaceBus {
  const report = options.onError ?? ((): void => undefined);
  const publisher = new Redis(options.url, { maxRetriesPerRequest: null });
  const subscriber = new Redis(options.url, { maxRetriesPerRequest: null });

  let handler: WorkspaceBroadcastHandler | null = null;
  const reconnectHandlers: (() => void)[] = [];
  let everConnected = false;

  publisher.on('error', report);
  subscriber.on('error', report);

  subscriber.on('ready', () => {
    if (everConnected) {
      for (const onReconnect of reconnectHandlers) onReconnect();
    }
    everConnected = true;
  });

  subscriber.on('pmessage', (_pattern: string, channel: string, payload: string) => {
    const workspaceId = workspaceIdFrom(channel);
    if (workspaceId === null || handler === null) return;
    try {
      handler(workspaceId, JSON.parse(payload) as WorkspaceBroadcast);
    } catch (error) {
      report(error);
    }
  });

  return {
    publish: async (workspaceId, message) => {
      const stop = redisPublishSeconds.startTimer();
      try {
        await publisher.publish(channelFor(workspaceId), JSON.stringify(message));
      } catch (error) {
        report(error);
      } finally {
        stop();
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
