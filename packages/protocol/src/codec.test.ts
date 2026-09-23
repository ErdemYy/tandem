import {
  Doc,
  type DeleteRange,
  type InsertOp,
  type Update,
  type VersionVector,
} from '@tandem/crdt';
import { describe, expect, it } from 'vitest';

import {
  encodeClientMessage,
  encodeClientMessageV2,
  encodeServerMessageV2,
  parseClientMessage,
  parseClientMessageV2,
  parseServerMessage,
  parseServerMessageV2,
} from './codec.js';
import { ERROR_CODES, LIMITS } from './limits.js';
import {
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_V2,
  type ClientMessage,
  type ClientMessageV2,
  type ClientUpdateMessage,
  type JoinMessage,
  type ServerMessageV2,
} from './messages.js';

const join: JoinMessage = {
  t: 'join',
  v: PROTOCOL_VERSION,
  docId: 'doc-1',
  clientId: 'alice',
  sv: {},
  ticket: 'a-ticket-long-enough-to-pass',
};

describe('protocol — round trip', () => {
  it('round-trips every client message shape', () => {
    const messages: ClientMessage[] = [
      join,
      { t: 'update', mid: 7, update: { inserts: [], deletes: [{ client: 'a', seq: 0, len: 2 }] } },
      {
        t: 'awareness',
        state: {
          user: { name: 'Alice', color: '#ff8800' },
          cursor: {
            anchor: { id: { client: 'a', seq: 3 }, assoc: -1 },
            head: { id: null, assoc: 1 },
          },
        },
      },
      { t: 'awareness', state: null },
      { t: 'ping' },
    ];

    for (const message of messages) {
      const parsed = parseClientMessage(encodeClientMessage(message));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(message);
    }
  });

  it('round-trips a real CRDT update without losing anything', () => {
    // The schemas are written by hand while the CRDT types are written separately.
    // This is what catches the two drifting apart.
    const doc = new Doc('alice');
    doc.insert(0, 'hello world');
    doc.delete(5, 6);
    const update = doc.updateSince({});

    const message: ClientUpdateMessage = { t: 'update', mid: 1, update };
    const parsed = parseClientMessage(encodeClientMessage(message));

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const replica = new Doc('bob');
    replica.applyUpdate(
      parsed.value.t === 'update' ? parsed.value.update : { inserts: [], deletes: [] },
    );
    expect(replica.toString()).toBe(doc.toString());
  });
});

describe('protocol — rejection', () => {
  it('rejects input that is not JSON', () => {
    const parsed = parseClientMessage('{not json');
    expect(parsed).toMatchObject({ ok: false, code: ERROR_CODES.badMessage });
  });

  it('rejects an unknown message type', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'nonsense' })).ok).toBe(false);
  });

  it('rejects a message missing a required field', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'join', v: 1, docId: 'd' })).ok).toBe(false);
  });

  it('rejects a negative or fractional seq', () => {
    const bad = (seq: number): boolean =>
      parseClientMessage(
        JSON.stringify({
          t: 'update',
          mid: 0,
          update: { inserts: [], deletes: [{ client: 'a', seq, len: 1 }] },
        }),
      ).ok;
    expect(bad(-1)).toBe(false);
    expect(bad(1.5)).toBe(false);
    expect(bad(0)).toBe(true);
  });

  it('rejects a zero-length delete range', () => {
    expect(
      parseClientMessage(
        JSON.stringify({
          t: 'update',
          mid: 0,
          update: { inserts: [], deletes: [{ client: 'a', seq: 0, len: 0 }] },
        }),
      ).ok,
    ).toBe(false);
  });

  it('rejects an insert longer than the limit', () => {
    const insert: InsertOp = {
      id: { client: 'a', seq: 0 },
      lamport: 1,
      origin: null,
      value: 'x'.repeat(LIMITS.maxInsertLength + 1),
    };
    const parsed = parseClientMessage(
      JSON.stringify({ t: 'update', mid: 0, update: { inserts: [insert], deletes: [] } }),
    );
    expect(parsed.ok).toBe(false);
  });

  it('counts inserts and deletes together against the per-message operation limit', () => {
    // Splitting the payload across both arrays must not buy twice the allowance.
    const half = Math.ceil(LIMITS.maxOpsPerMessage / 2) + 1;
    const inserts: InsertOp[] = Array.from({ length: half }, (_, i) => ({
      id: { client: 'a', seq: i },
      lamport: i + 1,
      origin: null,
      value: 'x',
    }));
    const deletes: DeleteRange[] = Array.from({ length: half }, (_, i) => ({
      client: 'b',
      seq: i,
      len: 1,
    }));
    const update: Update = { inserts, deletes };

    expect(parseClientMessage(JSON.stringify({ t: 'update', mid: 0, update })).ok).toBe(false);
  });

  it('rejects an awareness colour that is not a hex colour', () => {
    // This string is rendered into the page; "any string" would be a styling injection.
    const withColor = (color: string): boolean =>
      parseClientMessage(
        JSON.stringify({ t: 'awareness', state: { user: { name: 'a', color }, cursor: null } }),
      ).ok;
    expect(withColor('#00ff00')).toBe(true);
    expect(withColor('red')).toBe(false);
    expect(withColor('#00ff00; background: url(x)')).toBe(false);
  });

  it('rejects an oversized version vector', () => {
    const sv: VersionVector = {};
    for (let i = 0; i <= LIMITS.maxVersionVectorSize; i += 1) sv[`client-${String(i)}`] = 1;
    expect(parseClientMessage(JSON.stringify({ ...join, sv })).ok).toBe(false);
  });

  it('does not accept a server message where a client message belongs', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'ack', mid: 1 })).ok).toBe(false);
    expect(parseServerMessage(JSON.stringify({ t: 'ack', mid: 1 })).ok).toBe(true);
  });

  it('reports where the problem was, without echoing the payload back', () => {
    const parsed = parseClientMessage(JSON.stringify({ ...join, clientId: '' }));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.message).toContain('clientId');
    expect(parsed.message.length).toBeLessThan(200);
  });
});

describe('protocol v2 — round trip and rejection', () => {
  const workspaceJoin: ClientMessageV2 = {
    t: 'workspace.join',
    v: PROTOCOL_VERSION_V2,
    workspaceId: 'ws-1',
    clientId: 'alice',
    sv: {},
    openFileIds: ['file-a'],
    ticket: 'a-ticket-long-enough-to-pass',
  };

  it('round-trips every v2 client message shape', () => {
    const messages: ClientMessageV2[] = [
      workspaceJoin,
      { t: 'file.open', fileId: 'file-a' },
      { t: 'file.close', fileId: 'file-a' },
      { t: 'file.update', fileId: 'file-a', mid: 3, update: { inserts: [], deletes: [] } },
      {
        t: 'tree.update',
        mid: 4,
        ops: [
          {
            t: 'file.create',
            id: 'file-a',
            path: '/x.ts',
            language: 'typescript',
            lamport: 1,
            client: 'alice',
          },
        ],
      },
      {
        t: 'awareness',
        state: {
          user: { name: 'Alice', color: '#ff8800' },
          fileId: 'file-a',
          cursor: null,
        },
      },
      { t: 'awareness', state: null },
      { t: 'ping' },
    ];
    for (const message of messages) {
      const parsed = parseClientMessageV2(encodeClientMessageV2(message));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(message);
    }
  });

  it('round-trips every v2 server message shape', () => {
    const messages: ServerMessageV2[] = [
      {
        t: 'workspace.sync',
        v: PROTOCOL_VERSION_V2,
        workspaceId: 'ws-1',
        role: 'editor',
        files: [{ id: 'file-a', path: '/x.ts', language: null, lastSeq: 3 }],
        tree: [
          {
            id: 'file-a',
            path: '/x.ts',
            language: null,
            pathLamport: 1,
            pathClient: 'alice',
            languageLamport: 1,
            languageClient: 'alice',
            deleted: false,
          },
        ],
        peers: {},
      },
      { t: 'file.snapshot', fileId: 'file-a', snapshot: 'AAAA' },
      { t: 'file.update', fileId: 'file-a', from: 'alice', update: { inserts: [], deletes: [] } },
      {
        t: 'tree.update',
        from: 'alice',
        ops: [{ t: 'file.delete', id: 'file-a', lamport: 2, client: 'alice' }],
      },
      { t: 'file.ack', fileId: 'file-a', mid: 3 },
      { t: 'tree.ack', mid: 4 },
      {
        t: 'awareness',
        from: 'alice',
        state: { user: { name: 'A', color: '#ff0000' }, fileId: null, cursor: null },
      },
      { t: 'awareness.gone', from: 'alice' },
      { t: 'error', code: ERROR_CODES.workspaceNotFound, message: 'missing' },
      { t: 'pong' },
    ];
    for (const message of messages) {
      const parsed = parseServerMessageV2(encodeServerMessageV2(message));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(message);
    }
  });

  it('refuses a workspace.join with the wrong protocol version', () => {
    expect(parseClientMessageV2(encodeClientMessageV2({ ...workspaceJoin, v: 1 as 2 })).ok).toBe(
      false,
    );
  });

  it('refuses a tree.update with more than the per-message limit', () => {
    const ops = Array.from({ length: LIMITS.maxTreeOpsPerMessage + 1 }, (_, i) => ({
      t: 'file.create' as const,
      id: `f-${String(i)}`,
      path: `/f-${String(i)}.ts`,
      language: null,
      lamport: i + 1,
      client: 'alice',
    }));
    const bad = parseClientMessageV2(JSON.stringify({ t: 'tree.update', mid: 1, ops }));
    expect(bad.ok).toBe(false);
  });

  it('refuses too many openFileIds on a workspace.join', () => {
    const openFileIds = Array.from(
      { length: LIMITS.maxOpenFilesPerJoin + 1 },
      (_, i) => `f-${String(i)}`,
    );
    const bad = parseClientMessageV2(encodeClientMessageV2({ ...workspaceJoin, openFileIds }));
    expect(bad.ok).toBe(false);
  });

  it('does not accept a v1 join as a v2 message', () => {
    const v1: JoinMessage = {
      t: 'join',
      v: PROTOCOL_VERSION,
      docId: 'doc-1',
      clientId: 'alice',
      sv: {},
      ticket: 'a-ticket-long-enough-to-pass',
    };
    expect(parseClientMessageV2(JSON.stringify(v1)).ok).toBe(false);
  });
});

describe('protocol — schemas match the CRDT types', () => {
  it('parses into values the CRDT accepts, and accepts values the CRDT produces', () => {
    // These assignments are the real assertion: `pnpm typecheck` covers test files, so
    // a schema that drifts away from the CRDT's types fails to compile rather than
    // failing mysteriously at runtime on somebody's document.
    const doc = new Doc('alice');
    doc.insert(0, 'abc');
    doc.delete(1, 1);

    const fromCrdt: Update = doc.updateSince({});
    const asMessage: ClientUpdateMessage = { t: 'update', mid: 0, update: fromCrdt };
    const parsed = parseClientMessage(encodeClientMessage(asMessage));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.value.t !== 'update') return;

    const backToCrdt: Update = parsed.value.update;
    const vector: VersionVector = doc.versionVector();
    const firstInsert: InsertOp | undefined = backToCrdt.inserts[0];
    const firstDelete: DeleteRange | undefined = backToCrdt.deletes[0];

    expect(firstInsert?.id.client).toBe('alice');
    expect(firstDelete?.client).toBe('alice');
    expect(vector).toEqual({ alice: 3 });
  });
});
