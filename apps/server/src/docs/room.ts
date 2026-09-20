import { Doc, type Update, type VersionVector } from '@tandem/crdt';

/**
 * One document held in memory, plus the connections currently editing it.
 *
 * The server keeps its own replica of every open document rather than relaying opaque
 * bytes. That is what lets it answer a reconnecting client's version vector with
 * exactly what that client is missing, and it is only affordable because the CRDT is
 * the same code on both sides (ADR-0001).
 *
 * Phase 2 keeps rooms purely in memory: a restart loses everything. Persistence is
 * Phase 3, and the room's interface is shaped so that adding it does not change callers.
 */

/** A connection's view from the room's side. Kept minimal so tests can stand one up. */
export interface RoomMember {
  readonly clientId: string;
  readonly send: (update: Update) => void;
}

export class DocRoom {
  readonly docId: string;

  /** The server's own replica. It has a client id because it is a replica like any other. */
  readonly doc: Doc;

  #members = new Set<RoomMember>();
  #lastActivity: number;

  constructor(docId: string, serverId: string, now: () => number = Date.now) {
    this.docId = docId;
    this.doc = new Doc(`server:${serverId}:${docId}`);
    this.#lastActivity = now();
  }

  get memberCount(): number {
    return this.#members.size;
  }

  get lastActivity(): number {
    return this.#lastActivity;
  }

  join(member: RoomMember): void {
    this.#members.add(member);
    this.#lastActivity = Date.now();
  }

  leave(member: RoomMember): void {
    this.#members.delete(member);
    this.#lastActivity = Date.now();
  }

  /** Everything the holder of `since` has not seen, plus the full delete set. */
  catchUp(since: VersionVector): { update: Update; sv: VersionVector } {
    return { update: this.doc.updateSince(since), sv: this.doc.versionVector() };
  }

  /**
   * Integrates a client's update and fans out whatever actually landed.
   *
   * Two details that matter:
   *
   * The broadcast carries the *re-serialised* effect (`updateSince` against the version
   * vector taken before integrating), not the bytes the client sent. A client can send
   * an operation the server already has, or one that is causally blocked and therefore
   * did not take effect yet; forwarding the raw message would spread work that changes
   * nothing, and in the blocked case would spread an operation the other peers cannot
   * apply either.
   *
   * The sender is excluded. It already has these operations — it produced them — and
   * echoing them back is how an editor ends up applying its own keystrokes twice.
   */
  applyFromMember(member: RoomMember, update: Update): { effective: Update; broadcast: boolean } {
    const before = this.doc.versionVector();
    const deletedBefore = this.doc.deletedCount;

    this.doc.applyUpdate(update);
    this.#lastActivity = Date.now();

    // Inserts come from the document rather than from the message, so an operation that
    // is causally blocked — and therefore has not taken effect here — is not passed on
    // to peers who could not apply it either.
    //
    // Deletes are forwarded as the client sent them. `updateSince` would report the
    // document's *entire* delete set, which grows without bound; the incoming ranges are
    // bounded by the message size and are idempotent, so re-sending a known one is free.
    const inserts = this.doc.updateSince(before).inserts;
    const deletesLanded = this.doc.deletedCount > deletedBefore;
    const effective: Update = { inserts, deletes: deletesLanded ? update.deletes : [] };

    if (inserts.length === 0 && !deletesLanded) return { effective, broadcast: false };

    for (const other of this.#members) {
      if (other !== member) other.send(effective);
    }
    return { effective, broadcast: true };
  }

  /** Operations still waiting for a dependency. Should return to zero; a metric in Phase 5. */
  get pendingCount(): number {
    return this.doc.pendingCount;
  }
}
