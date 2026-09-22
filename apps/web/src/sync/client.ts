import type { SequenceDoc, Patch, Update } from '@tandem/crdt';
import {
  ERROR_CODES,
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type AwarenessState,
  type ClientMessage,
  type Role,
} from '@tandem/protocol';

/**
 * The client half of the sync protocol.
 *
 * Deliberately free of React and of CodeMirror: it takes a `SequenceDoc`, a socket factory and
 * two callbacks. That makes it testable on its own, and it keeps the interesting logic —
 * the handshake — out of a component's lifecycle.
 *
 * Phase 2 scope: connect, handshake, send, receive, reconnect. The outbox that survives
 * a page reload, and resending unacknowledged messages, are Phase 4.
 */

export type ConnectionStatus = 'connecting' | 'synced' | 'offline';

/** The subset of `WebSocket` this client uses, so a test can substitute a fake. */
export interface SocketLike {
  readonly send: (data: string) => void;
  readonly close: () => void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** Whatever the host platform's timer function hands back. */
export type TimerHandle = unknown;

export interface SyncClientOptions {
  readonly url: string;
  readonly docId: string;
  readonly doc: SequenceDoc;
  /**
   * Fetches a WebSocket ticket.
   *
   * Called on every connection attempt rather than once: a ticket is single-use and
   * expires in thirty seconds, so a cached one would fail exactly when it is needed —
   * on a reconnection after a long outage.
   */
  readonly getTicket: () => Promise<string>;
  /** Remote changes, ready for the editor. */
  readonly onPatches: (patches: Patch[]) => void;
  readonly onStatus: (status: ConnectionStatus) => void;
  /**
   * How many messages are sent but not yet acknowledged.
   *
   * Reported as an event rather than read on demand: an ack arrives without anything
   * else happening, so a caller that only sampled the count after its own actions
   * would show a "saving…" indicator that never clears.
   */
  readonly onPending?: (count: number) => void;
  readonly onRole?: (role: Role) => void;
  /** Where everyone else's cursors are. */
  readonly onPeers?: (peers: Record<string, AwarenessState>) => void;
  readonly onError?: (code: string, message: string) => void;
  /**
   * Called when the server refuses this replica as too far behind.
   *
   * Carries the text as this replica has it, which is everything needed to put the work
   * back: a fresh replica syncs, and the difference between the two is applied as an
   * ordinary edit. See ADR-0011.
   */
  readonly onStale?: (localText: string) => void;
  /** Injected in tests. Defaults to a real WebSocket. */
  readonly openSocket?: (url: string) => SocketLike;
  /** Injected in tests, so backoff does not mean waiting for it. */
  readonly setTimer?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly setInterval?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearInterval?: (handle: TimerHandle) => void;
  /** How often to ping. Lowered in tests so liveness is not a ten-second wait. */
  readonly pingIntervalMs?: number;
  /** How long silence may last before the socket is treated as dead. */
  readonly deadAfterMs?: number;
}

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 15_000;
/**
 * Presence is rate limited to roughly ten messages a second.
 *
 * A cursor moves on every keystroke and every arrow key. Sending each one would spend
 * the connection's whole message budget on something nobody can perceive at that rate.
 */
const AWARENESS_INTERVAL_MS = 100;
/**
 * How often to ping, and how long silence may last before the socket counts as dead.
 *
 * A browser is not told when a connection stops working: losing Wi-Fi, a laptop
 * suspending, a proxy timing out — in all of them the socket stays `OPEN` and the page
 * happily reports "Connected" while nothing at all is getting through. The only way to
 * find out is to ask and see whether an answer comes back, which is what `ping` and
 * `pong` are in the protocol for.
 */
const PING_INTERVAL_MS = 5_000;
const DEAD_AFTER_MS = 12_000;

export class SyncClient {
  readonly #options: SyncClientOptions;
  #socket: SocketLike | null = null;
  #status: ConnectionStatus = 'offline';
  #nextMid = 0;
  #unacknowledged = 0;
  #attempt = 0;
  #retryHandle: TimerHandle = null;
  #stopped = false;
  /** True between asking for a ticket and opening the socket. */
  #connecting = false;
  #awareness: AwarenessState | null = null;
  #awarenessSentAt = 0;
  #awarenessTimer: TimerHandle = null;
  #lastMessageAt = 0;
  #pingTimer: TimerHandle = null;

  constructor(options: SyncClientOptions) {
    this.#options = options;
  }

  get status(): ConnectionStatus {
    return this.#status;
  }

  /** Messages sent but not yet acknowledged. Drives the "saving…" indicator. */
  get unacknowledged(): number {
    return this.#unacknowledged;
  }

  connect(): void {
    if (this.#stopped || this.#socket !== null || this.#connecting) return;
    this.#connecting = true;
    this.#setStatus('connecting');

    void this.#options
      .getTicket()
      .then((ticket) => {
        this.#connecting = false;
        if (this.#stopped || this.#socket !== null) return;
        this.#openWith(ticket);
      })
      .catch((error: unknown) => {
        this.#connecting = false;
        // No ticket means no access — the session may have expired, or the document may
        // have been unshared. Retrying with backoff is right either way: the page cannot
        // tell the difference, and the next attempt will say so.
        this.#options.onError?.('no_ticket', error instanceof Error ? error.message : 'no ticket');
        this.#setStatus('offline');
        this.#scheduleRetry();
      });
  }

  #openWith(ticket: string): void {
    const socket = this.#openSocket(this.#options.url);
    this.#socket = socket;

    socket.onopen = () => {
      this.#attempt = 0;
      this.#lastMessageAt = Date.now();
      this.#startLiveness();
      this.#send({
        t: 'join',
        v: PROTOCOL_VERSION,
        docId: this.#options.docId,
        clientId: this.#options.doc.clientId,
        // The server answers with exactly what this replica is missing. After a
        // reconnection that is a much smaller message than the whole document.
        sv: this.#options.doc.versionVector(),
        ticket,
      });
    };

    socket.onmessage = (event) => {
      this.#lastMessageAt = Date.now();
      this.#receive(String(event.data));
    };

    socket.onclose = () => {
      this.#disconnected(socket);
    };

    socket.onerror = () => {
      // A failed connection fires error and then close; the close handler does the work.
      socket.close();
    };
  }

  /** Queues a local update for the server. Dropped while offline — Phase 4 keeps it. */
  send(update: Update): void {
    if (update.inserts.length === 0 && update.deletes.length === 0) return;
    if (this.#socket === null || this.#status !== 'synced') return;

    this.#setUnacknowledged(this.#unacknowledged + 1);
    this.#send({ t: 'update', mid: this.#nextMid, update });
    this.#nextMid += 1;
  }

  /**
   * Broadcasts this client's cursor, at most ten times a second.
   *
   * The latest state is kept and sent when the window reopens, so the final position of
   * a fast-moving caret is never the one that gets dropped.
   */
  sendAwareness(state: AwarenessState | null): void {
    this.#awareness = state;
    if (this.#status !== 'synced') return;

    const now = Date.now();
    const elapsed = now - this.#awarenessSentAt;
    if (elapsed >= AWARENESS_INTERVAL_MS) {
      this.#flushAwareness(now);
      return;
    }
    if (this.#awarenessTimer !== null) return;
    this.#awarenessTimer = this.#setTimer(() => {
      this.#awarenessTimer = null;
      this.#flushAwareness(Date.now());
    }, AWARENESS_INTERVAL_MS - elapsed);
  }

  /**
   * Resends the current cursor.
   *
   * Presence expires on the server after thirty seconds, so a client that is present
   * but idle has to say so periodically or its cursor disappears from everyone else's
   * screen. That expiry is what stops a closed laptop leaving a ghost behind.
   */
  heartbeat(): void {
    if (this.#status !== 'synced' || this.#awareness === null) return;
    this.#flushAwareness(Date.now());
  }

  #flushAwareness(now: number): void {
    if (this.#status !== 'synced') return;
    this.#awarenessSentAt = now;
    this.#send({ t: 'awareness', state: this.#awareness });
  }

  close(): void {
    this.#stopped = true;
    this.#stopLiveness();
    if (this.#awarenessTimer !== null) {
      this.#clearTimer(this.#awarenessTimer);
      this.#awarenessTimer = null;
    }
    if (this.#retryHandle !== null) {
      this.#clearTimer(this.#retryHandle);
      this.#retryHandle = null;
    }
    this.#socket?.close();
    this.#socket = null;
    this.#setStatus('offline');
  }

  /**
   * Pings periodically and gives up on a socket that has gone quiet.
   *
   * The server answers every ping with a pong, so any silence longer than the timeout
   * means the connection is gone whatever the socket's state claims. Closing it puts
   * the client on the normal reconnection path.
   */
  #startLiveness(): void {
    this.#stopLiveness();
    this.#pingTimer = this.#setInterval(() => {
      const socket = this.#socket;
      if (socket === null) return;
      if (Date.now() - this.#lastMessageAt > this.#deadAfterMs) {
        // Nothing has come back, so this connection is finished whatever the socket
        // thinks. `close()` starts a closing handshake that needs the network it has
        // just lost, and `onclose` can be minutes away — so the decision is made here
        // rather than waiting for the browser to agree.
        this.#disconnected(socket);
        socket.close();
        return;
      }
      // The vector rides along so the server can work out what every replica holds and
      // free the tombstones nobody needs any more. A connection that stayed open for a
      // week would otherwise have reported its progress exactly once, at `join`.
      this.#send({ t: 'ping', sv: this.#options.doc.versionVector() });
    }, this.#pingIntervalMs);
  }

  /**
   * Handles the connection ending, from whichever side noticed first.
   *
   * Idempotent, and ignores a socket that has already been replaced: a late `onclose`
   * from a socket we gave up on must not tear down its successor.
   */
  #disconnected(socket: SocketLike): void {
    if (this.#socket !== socket) return;
    this.#stopLiveness();
    this.#socket = null;
    // Nothing is in flight on a dead socket. The edits themselves are not lost — they
    // are in the document, and the handshake sends them again on reconnection.
    this.#setUnacknowledged(0);
    this.#setStatus('offline');
    this.#scheduleRetry();
  }

  #stopLiveness(): void {
    if (this.#pingTimer === null) return;
    this.#clearInterval(this.#pingTimer);
    this.#pingTimer = null;
  }

  get #pingIntervalMs(): number {
    return this.#options.pingIntervalMs ?? PING_INTERVAL_MS;
  }

  get #deadAfterMs(): number {
    return this.#options.deadAfterMs ?? DEAD_AFTER_MS;
  }

  #setInterval(fn: () => void, ms: number): TimerHandle {
    if (this.#options.setInterval !== undefined) return this.#options.setInterval(fn, ms);
    return setInterval(fn, ms);
  }

  #clearInterval(handle: TimerHandle): void {
    if (this.#options.clearInterval !== undefined) {
      this.#options.clearInterval(handle);
      return;
    }
    clearInterval(handle as ReturnType<typeof setInterval>);
  }

  #openSocket(url: string): SocketLike {
    if (this.#options.openSocket !== undefined) return this.#options.openSocket(url);
    return new WebSocket(url) as unknown as SocketLike;
  }

  #receive(raw: string): void {
    const parsed = parseServerMessage(raw);
    if (!parsed.ok) {
      this.#options.onError?.(parsed.code, parsed.message);
      return;
    }

    const message = parsed.value;
    switch (message.t) {
      case 'sync': {
        this.#options.onRole?.(message.role);
        this.#options.onPatches(this.#options.doc.applyUpdate(message.update));
        this.#setStatus('synced');
        // A reconnection starts with no presence on the server, so the cursor has to be
        // announced again rather than waiting for the next time it moves.
        if (this.#awareness !== null) this.#flushAwareness(Date.now());
        // The other half of the handshake: hand the server whatever *it* is missing.
        // Anything edited while offline goes back up here, through the same code path
        // as a first connection — there is no separate "offline mode" to get wrong.
        this.send(this.#options.doc.updateSince(message.sv));
        return;
      }

      case 'update':
        this.#options.onPatches(this.#options.doc.applyUpdate(message.update));
        return;

      case 'ack':
        this.#setUnacknowledged(Math.max(0, this.#unacknowledged - 1));
        return;

      case 'error':
        if (message.code === ERROR_CODES.staleReplica) {
          // This replica has been away long enough that the characters its edits are
          // anchored to are gone. Its work is not: the page reloads as a new replica and
          // re-applies the difference between its text and the server's as a fresh edit.
          this.#options.onStale?.(this.#options.doc.toString());
          return;
        }
        this.#options.onError?.(message.code, message.message);
        return;

      case 'awareness':
        this.#options.onPeers?.(message.peers);
        return;

      case 'pong':
        return;
    }
  }

  #send(message: ClientMessage): void {
    this.#socket?.send(encodeClientMessage(message));
  }

  #setUnacknowledged(count: number): void {
    if (this.#unacknowledged === count) return;
    this.#unacknowledged = count;
    this.#options.onPending?.(count);
  }

  #setStatus(status: ConnectionStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#options.onStatus(status);
  }

  /**
   * Exponential backoff with jitter.
   *
   * The jitter is not decoration. When a server restarts, every client it was holding
   * reconnects at once; without a random spread they arrive in a synchronised wave and
   * knock it over again.
   */
  #scheduleRetry(): void {
    if (this.#stopped || this.#retryHandle !== null) return;

    const base = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** this.#attempt);
    const delay = base / 2 + Math.random() * (base / 2);
    this.#attempt += 1;

    this.#retryHandle = this.#setTimer(() => {
      this.#retryHandle = null;
      this.connect();
    }, delay);
  }

  #setTimer(fn: () => void, ms: number): TimerHandle {
    if (this.#options.setTimer !== undefined) return this.#options.setTimer(fn, ms);
    return setTimeout(fn, ms);
  }

  #clearTimer(handle: TimerHandle): void {
    if (this.#options.clearTimer !== undefined) {
      this.#options.clearTimer(handle);
      return;
    }
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}
