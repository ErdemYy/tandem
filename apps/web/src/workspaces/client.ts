import type { FileTreeOp, Update, VersionVector } from '@tandem/crdt';
import {
  ERROR_CODES,
  PROTOCOL_VERSION_V2,
  encodeClientMessageV2,
  parseServerMessageV2,
  type AwarenessStateV2,
  type ClientMessageV2,
  type Role,
  type WorkspaceSyncMessage,
} from '@tandem/protocol';

/**
 * The client half of the v2 sync protocol (ADR-0017).
 *
 * Same shape as `sync/client.ts` (SyncClient) but scoped to a workspace and its
 * many files. Deliberately free of React, CodeMirror, and any specific state
 * store: it takes a socket factory and a set of callbacks, so the surface can
 * be tested in isolation and the caller decides how to hold documents.
 *
 * The client owns the connection (join, ping, reconnect) and the per-message
 * accounting (`mid` allocation, ack counters). Application state — the tree
 * `FileTreeReference`, the per-file `SequenceDoc`s — lives one layer up in the
 * `Workspace` state model landing in Tur 4-2.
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

export type TimerHandle = unknown;

export interface WorkspaceClientOptions {
  readonly url: string;
  readonly workspaceId: string;
  readonly clientId: string;
  /**
   * Fetches a WebSocket ticket. Called on every connection attempt rather than
   * once: a ticket is single-use and expires in thirty seconds, so a cached one
   * would fail exactly when it is needed — on a reconnection after a long outage.
   */
  readonly getTicket: () => Promise<string>;
  /**
   * Files to catch up on straight away on each connection.
   *
   * Read at handshake time, not once at construction, so a tab that has opened
   * a different file since the last connection asks the server for the right
   * snapshots on the next join.
   */
  readonly openFileIds: () => readonly string[];
  /**
   * The union of what this replica holds across every file it knows about.
   *
   * Read at handshake time and on every ping so the server can advance its
   * stability frontier (ADR-0011) with a truthful lower bound.
   */
  readonly getVersionVector: () => VersionVector;

  /** The `workspace.sync` frame — carries role, file list, tree state, peers. */
  readonly onSync: (message: WorkspaceSyncMessage) => void;
  /** A base64 `file.snapshot`. Bytes are decoded here; the caller applies them. */
  readonly onFileSnapshot: (fileId: string, snapshot: Uint8Array) => void;
  /** Remote content ops for one file. */
  readonly onFileUpdate: (fileId: string, from: string, update: Update) => void;
  /** Remote tree ops. */
  readonly onTreeUpdate: (from: string, ops: readonly FileTreeOp[]) => void;
  /** Someone else's cursor. */
  readonly onPeerAwareness: (from: string, state: AwarenessStateV2) => void;
  /** A peer's presence expired or the peer left. */
  readonly onPeerGone: (from: string) => void;

  readonly onStatus: (status: ConnectionStatus) => void;
  /**
   * How many messages are sent but not yet acknowledged (content + tree
   * combined). Reported as an event so the UI can drive a "saving…" indicator
   * that clears the moment an ack arrives.
   */
  readonly onPending?: (count: number) => void;
  readonly onRole?: (role: Role) => void;
  readonly onError?: (code: string, message: string) => void;
  /**
   * Called when the server refuses this replica as too far behind. Carries no
   * text — the caller decides how to recover per file. Same principle as v1
   * (ADR-0011): a fresh replica syncs and the difference is applied as an
   * ordinary edit.
   */
  readonly onStale?: () => void;

  readonly openSocket?: (url: string) => SocketLike;
  readonly setTimer?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly setInterval?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearInterval?: (handle: TimerHandle) => void;
  readonly pingIntervalMs?: number;
  readonly deadAfterMs?: number;
}

const BASE_RETRY_MS = 500;
const MAX_RETRY_MS = 15_000;
const AWARENESS_INTERVAL_MS = 100;
const PING_INTERVAL_MS = 5_000;
const DEAD_AFTER_MS = 12_000;

/**
 * Decodes a base64 file snapshot.
 *
 * Web-safe: browsers give us `atob` and lack `Buffer`, so we go through a
 * binary string and copy into `Uint8Array`. Small enough that streaming is
 * unnecessary — snapshots are already compressed on the wire.
 */
function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export class WorkspaceClient {
  readonly #options: WorkspaceClientOptions;
  #socket: SocketLike | null = null;
  #status: ConnectionStatus = 'offline';
  #nextMid = 0;
  #unacknowledged = 0;
  #attempt = 0;
  #retryHandle: TimerHandle = null;
  #stopped = false;
  /** True between asking for a ticket and opening the socket. */
  #connecting = false;
  #awareness: AwarenessStateV2 | null = null;
  #awarenessSentAt = 0;
  #awarenessTimer: TimerHandle = null;
  #lastMessageAt = 0;
  #pingTimer: TimerHandle = null;
  /** File ids the user has opened since the socket last handshook. */
  readonly #pendingOpens = new Set<string>();

  constructor(options: WorkspaceClientOptions) {
    this.#options = options;
  }

  get status(): ConnectionStatus {
    return this.#status;
  }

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
        // No ticket means no access — the session may have expired, or the
        // workspace may have been unshared. Retrying with backoff is right
        // either way: the page cannot tell the difference from here.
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
        t: 'workspace.join',
        v: PROTOCOL_VERSION_V2,
        workspaceId: this.#options.workspaceId,
        clientId: this.#options.clientId,
        sv: this.#options.getVersionVector(),
        openFileIds: [...this.#options.openFileIds()],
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
      // A failed connection fires error then close; the close handler does the work.
      socket.close();
    };
  }

  /** Opens a file. Sends `file.open` if synced, otherwise buffers until sync. */
  openFile(fileId: string): void {
    if (this.#status !== 'synced' || this.#socket === null) {
      this.#pendingOpens.add(fileId);
      return;
    }
    this.#send({ t: 'file.open', fileId });
  }

  closeFile(fileId: string): void {
    // Drop it from the pending set too, in case it was queued for the next
    // handshake — closing a tab before the socket comes back should not
    // resubscribe us on reconnection.
    this.#pendingOpens.delete(fileId);
    if (this.#status !== 'synced' || this.#socket === null) return;
    this.#send({ t: 'file.close', fileId });
  }

  /**
   * Sends a local file update. Assigns a `mid` and increments the pending
   * counter; the counter decrements on `file.ack`. Dropped while offline —
   * the update lives in the caller's `SequenceDoc` and the next handshake's
   * `sv` will tell the server exactly what to catch us up on.
   */
  sendFileUpdate(fileId: string, update: Update): void {
    if (update.inserts.length === 0 && update.deletes.length === 0) return;
    if (this.#socket === null || this.#status !== 'synced') return;

    this.#setUnacknowledged(this.#unacknowledged + 1);
    this.#send({ t: 'file.update', fileId, mid: this.#nextMid, update });
    this.#nextMid += 1;
  }

  /**
   * Sends a batch of tree ops. Same accounting as file updates: `mid` in and
   * `tree.ack` decrements. Batch may not be empty; server rejects that.
   */
  sendTreeUpdate(ops: readonly FileTreeOp[]): void {
    if (ops.length === 0) return;
    if (this.#socket === null || this.#status !== 'synced') return;
    this.#setUnacknowledged(this.#unacknowledged + 1);
    this.#send({ t: 'tree.update', mid: this.#nextMid, ops: [...ops] });
    this.#nextMid += 1;
  }

  /** Broadcasts this client's cursor, at most ten times a second. Same rule as v1. */
  sendAwareness(state: AwarenessStateV2 | null): void {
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
   * Resends the current cursor. Server presence expires after thirty seconds
   * so an idle client periodically re-announces or its cursor disappears.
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

  #startLiveness(): void {
    this.#stopLiveness();
    this.#pingTimer = this.#setInterval(() => {
      const socket = this.#socket;
      if (socket === null) return;
      if (Date.now() - this.#lastMessageAt > this.#deadAfterMs) {
        // Nothing has come back, so this connection is finished whatever the
        // socket claims. Same reasoning as v1 — see `sync/client.ts` for the
        // rationale about `close()` needing the network it has just lost.
        this.#disconnected(socket);
        socket.close();
        return;
      }
      this.#send({ t: 'ping', sv: this.#options.getVersionVector() });
    }, this.#pingIntervalMs);
  }

  #disconnected(socket: SocketLike): void {
    if (this.#socket !== socket) return;
    this.#stopLiveness();
    this.#socket = null;
    // Nothing in flight on a dead socket. The edits themselves are not lost —
    // they are in the caller's docs, and the handshake ships them again.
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
    const parsed = parseServerMessageV2(raw);
    if (!parsed.ok) {
      this.#options.onError?.(parsed.code, parsed.message);
      return;
    }

    const message = parsed.value;
    switch (message.t) {
      case 'workspace.sync': {
        this.#options.onRole?.(message.role);
        this.#options.onSync(message);
        this.#setStatus('synced');
        // A reconnection starts with no presence on the server, so the cursor
        // has to be announced again rather than waiting for the next move.
        if (this.#awareness !== null) this.#flushAwareness(Date.now());
        // Anything the user opened while offline gets its `file.open` now.
        // We keep the buffer so a fresh handshake replays these in order.
        for (const fileId of this.#pendingOpens) {
          this.#send({ t: 'file.open', fileId });
        }
        this.#pendingOpens.clear();
        return;
      }

      case 'file.snapshot': {
        this.#options.onFileSnapshot(message.fileId, decodeBase64(message.snapshot));
        return;
      }

      case 'file.update':
        this.#options.onFileUpdate(message.fileId, message.from, message.update);
        return;

      case 'tree.update':
        this.#options.onTreeUpdate(message.from, message.ops);
        return;

      case 'file.ack':
      case 'tree.ack':
        this.#setUnacknowledged(Math.max(0, this.#unacknowledged - 1));
        return;

      case 'awareness':
        this.#options.onPeerAwareness(message.from, message.state);
        return;

      case 'awareness.gone':
        this.#options.onPeerGone(message.from);
        return;

      case 'error':
        if (message.code === ERROR_CODES.staleReplica) {
          this.#options.onStale?.();
          return;
        }
        this.#options.onError?.(message.code, message.message);
        return;

      case 'pong':
        return;
    }
  }

  #send(message: ClientMessageV2): void {
    this.#socket?.send(encodeClientMessageV2(message));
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
