import type { Doc, Patch, Update } from '@tandem/crdt';
import {
  PROTOCOL_VERSION,
  encodeClientMessage,
  parseServerMessage,
  type ClientMessage,
  type Role,
} from '@tandem/protocol';

/**
 * The client half of the sync protocol.
 *
 * Deliberately free of React and of CodeMirror: it takes a `Doc`, a socket factory and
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
  readonly doc: Doc;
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
  readonly onError?: (code: string, message: string) => void;
  /** Injected in tests. Defaults to a real WebSocket. */
  readonly openSocket?: (url: string) => SocketLike;
  /** Injected in tests, so backoff does not mean waiting for it. */
  readonly setTimer?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
}

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 15_000;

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
      this.#receive(String(event.data));
    };

    socket.onclose = () => {
      this.#socket = null;
      // Nothing is in flight on a closed socket. The edits themselves are not lost —
      // they are in the document, and the handshake sends them again on reconnection.
      this.#setUnacknowledged(0);
      this.#setStatus('offline');
      this.#scheduleRetry();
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

  close(): void {
    this.#stopped = true;
    if (this.#retryHandle !== null) {
      this.#clearTimer(this.#retryHandle);
      this.#retryHandle = null;
    }
    this.#socket?.close();
    this.#socket = null;
    this.#setStatus('offline');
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
        this.#options.onError?.(message.code, message.message);
        return;

      case 'awareness':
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
