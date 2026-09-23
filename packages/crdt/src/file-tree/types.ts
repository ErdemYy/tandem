/**
 * The file tree as a CRDT — the vocabulary.
 *
 * See docs/adr/0016-file-tree-as-a-crdt.md for why it exists in this shape. The short
 * version: each file has a stable identity (an opaque `FileId`), and its mutable
 * fields (`path`, `language`, `deleted`) travel as LWW-registers keyed by Lamport
 * time. Delete is a monotonic tombstone.
 *
 * The types here are what both the client and the server import; the wire schemas in
 * `packages/protocol/src/messages.ts` mirror them, and any drift between the two is
 * caught at build time.
 */

import type { ClientId } from '../types.js';

/**
 * Opaque file identity. Assigned at create time and never reused; a rename does not
 * create a new file, and anything that points at a file (comments, presence, tabs,
 * the `file_ops` table) holds the id, never the path.
 *
 * Must be world-unique for the lifetime of the workspace. In practice the caller
 * generates it with 128 bits of entropy — `crypto.randomUUID()` in the browser, a
 * database `uuid_generate_v4()` on the server, whatever is at hand — and hands it
 * to `createFile`. The CRDT itself never generates ids, so it never has to depend
 * on `crypto`, which keeps `packages/crdt` dependency-free.
 */
export type FileId = string;

/**
 * An LWW-register: a value plus the `(lamport, client)` pair that last wrote it.
 *
 * Compared strictly by `(lamport, client)` — equal pairs are considered the same
 * write (redelivery), not a new one, so applying the same op twice is a no-op and
 * two clients that write the same value at the same logical time do not race with
 * each other on a value they agree on.
 */
export interface LWWRegister<T> {
  readonly value: T;
  readonly lamport: number;
  readonly client: ClientId;
}

/**
 * A file record: the CRDT's view of one file at one moment.
 *
 * `path` and `language` are LWW-registers; `deleted` is monotonic. `createdBy` is a
 * plain field: only the very first `file.create` sets it, and subsequent creates
 * for the same id are dropped as duplicates, so nothing can change it later.
 */
export interface FileRecord {
  readonly id: FileId;
  readonly createdBy: ClientId;
  readonly path: LWWRegister<string>;
  readonly language: LWWRegister<string | null>;
  readonly deleted: boolean;
  readonly deletedAt: { lamport: number; client: ClientId } | null;
}

/**
 * A file-tree operation. The four kinds mirror the wire schema in
 * `packages/protocol` — the CRDT integrates whatever `t` field the JSON carried.
 */
export type FileTreeOp =
  | {
      readonly t: 'file.create';
      readonly id: FileId;
      readonly path: string;
      readonly language: string | null;
      readonly lamport: number;
      readonly client: ClientId;
    }
  | {
      readonly t: 'file.rename';
      readonly id: FileId;
      readonly path: string;
      readonly lamport: number;
      readonly client: ClientId;
    }
  | {
      readonly t: 'file.setLanguage';
      readonly id: FileId;
      readonly language: string | null;
      readonly lamport: number;
      readonly client: ClientId;
    }
  | {
      readonly t: 'file.delete';
      readonly id: FileId;
      readonly lamport: number;
      readonly client: ClientId;
    };

/**
 * A summary of a visible file, suitable for rendering an explorer entry. Tombstones
 * are omitted; ordering by `path` is a caller's convention, not a CRDT one.
 */
export interface FileSummary {
  readonly id: FileId;
  readonly path: string;
  readonly language: string | null;
}
