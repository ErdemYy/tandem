import { randomUUID } from 'node:crypto';

import { Doc, type FileTreeOp } from '@tandem/crdt';
import {
  CLOSE_CODES,
  ERROR_CODES,
  PROTOCOL_VERSION_V2,
  encodeClientMessageV2,
  parseServerMessageV2,
  type ClientMessageV2,
} from '@tandem/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestDb, type TestDb } from '../db/pg.testkit.js';
import { users } from '../db/schema.js';
import { WorkspaceConnection, type Socket, type WorkspaceAuthorisation } from './connection.js';
import { WorkspaceFileStore } from './file-store.js';
import { WorkspaceRepository } from './repository.js';
import { WorkspaceRoom } from './room.js';

/**
 * The v2 connection state machine.
 *
 * Focused on framing and dispatch: what a wire message causes on the room, what
 * comes back on the wire, and where the state machine refuses. The room is a
 * real one against Postgres because message ordering (ack → fanout) is what a
 * mock would silently agree with, and the parts of the flow worth testing are
 * exactly the ones a mock cannot exercise.
 */

let pg: TestDb;
let repo: WorkspaceRepository;
let store: WorkspaceFileStore;
let owner: string;

beforeAll(async () => {
  pg = await createTestDb('workspace-connection');
  repo = new WorkspaceRepository(pg.db);
  store = new WorkspaceFileStore(pg.db);
  const [created] = await pg.db
    .insert(users)
    .values({ email: 'owner@example.com', passwordHash: 'x', displayName: 'Owner' })
    .returning();
  if (created === undefined) throw new Error('could not create owner');
  owner = created.id;
}, 60_000);

afterAll(async () => {
  await pg.drop();
});

class FakeSocket implements Socket {
  readonly sent: string[] = [];
  closed: { code: number; reason: string } | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
  /** Parses each sent frame; unrecognised frames throw. */
  parsed(): ReturnType<typeof parseServerMessageV2>[] {
    return this.sent.map((s) => parseServerMessageV2(s));
  }
  messagesOfKind<K extends string>(kind: K): { t: K; [key: string]: unknown }[] {
    const results: { t: K; [key: string]: unknown }[] = [];
    for (const r of this.parsed()) {
      if (r.ok && r.value.t === kind) results.push(r.value as { t: K; [key: string]: unknown });
    }
    return results;
  }
}

function makeConnection(
  socket: Socket,
  room: WorkspaceRoom,
  overrides: Partial<{ authorise: (join: unknown) => Promise<WorkspaceAuthorisation | null> }> = {},
): WorkspaceConnection {
  return new WorkspaceConnection(socket, {
    authorise:
      overrides.authorise ??
      ((): Promise<WorkspaceAuthorisation | null> =>
        Promise.resolve({
          userId: owner,
          workspaceId: room.workspaceId,
          role: 'editor',
        })),
    openRoom: (): Promise<WorkspaceRoom> => Promise.resolve(room),
  });
}

async function newWorkspaceRoom(): Promise<WorkspaceRoom> {
  const created = await repo.create(owner, 'ws');
  return WorkspaceRoom.load(created.id, 'server:test', { repository: repo, store }, { flushMs: 5 });
}

async function seedFile(room: WorkspaceRoom, path = '/index.ts'): Promise<string> {
  const fid = randomUUID();
  const op: FileTreeOp = {
    t: 'file.create',
    id: fid,
    path,
    language: null,
    lamport: 1,
    client: 'seed',
  };
  await repo.applyTreeOps(room.workspaceId, 'seed', [op]);
  room.applyRemoteTreeOps([op], 1);
  return fid;
}

function join(clientId = 'alice', openFileIds: string[] = []): string {
  const message: ClientMessageV2 = {
    t: 'workspace.join',
    v: PROTOCOL_VERSION_V2,
    workspaceId: 'unused',
    clientId,
    sv: {},
    openFileIds,
    ticket: 'ticket-long-enough-to-pass',
  };
  return encodeClientMessageV2(message);
}

describe('WorkspaceConnection — handshake', () => {
  it('sends workspace.sync after a valid join and mirrors the room state', async () => {
    const room = await newWorkspaceRoom();
    const fid = await seedFile(room, '/x.ts');
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice', []));

    const syncs = socket.messagesOfKind('workspace.sync');
    expect(syncs).toHaveLength(1);
    expect(syncs[0]!.workspaceId).toBe(room.workspaceId);
    expect(syncs[0]!.role).toBe('editor');
    expect((syncs[0]!.files as { id: string }[]).map((f) => f.id)).toEqual([fid]);
  });

  it('sends a snapshot for every file listed in openFileIds', async () => {
    const room = await newWorkspaceRoom();
    const a = await seedFile(room, '/a.ts');
    const b = await seedFile(room, '/b.ts');
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice', [a, b]));

    const snaps = socket.messagesOfKind('file.snapshot');
    expect(snaps.map((s) => s.fileId).sort()).toEqual([a, b].sort());
    // Each snapshot is a non-empty base64 string.
    for (const snap of snaps) expect(String(snap.snapshot).length).toBeGreaterThan(0);
  });

  it('closes with forbidden when authorise returns null', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room, { authorise: () => Promise.resolve(null) });
    await conn.handleMessage(join());
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
    expect(socket.messagesOfKind('error')[0]?.code).toBe(ERROR_CODES.forbidden);
  });

  it('refuses a second join on the same connection', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join());
    await conn.handleMessage(join());
    // The second join produces an error frame and closes the socket.
    expect(socket.closed?.code).toBe(CLOSE_CODES.badMessage);
  });
});

describe('WorkspaceConnection — file lifecycle', () => {
  it('opens a file on file.open and sends a snapshot', async () => {
    const room = await newWorkspaceRoom();
    const fid = await seedFile(room);
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join());
    socket.sent.length = 0;
    await conn.handleMessage(encodeClientMessageV2({ t: 'file.open', fileId: fid }));

    const snap = socket.messagesOfKind('file.snapshot');
    expect(snap).toHaveLength(1);
    expect(snap[0]!.fileId).toBe(fid);
  });

  it('reports an error for opening an unknown file, without closing', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join());
    socket.sent.length = 0;
    await conn.handleMessage(encodeClientMessageV2({ t: 'file.open', fileId: randomUUID() }));
    expect(socket.messagesOfKind('error')[0]?.code).toBe(ERROR_CODES.fileNotFound);
    // Not fatal: the socket is still open.
    expect(socket.closed).toBeNull();
  });
});

describe('WorkspaceConnection — content ops', () => {
  it('acks a valid file.update', async () => {
    const room = await newWorkspaceRoom();
    const fid = await seedFile(room);
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice', [fid]));
    socket.sent.length = 0;

    const doc = new Doc('alice');
    const update = doc.insert(0, 'hi');
    await conn.handleMessage(
      encodeClientMessageV2({ t: 'file.update', fileId: fid, mid: 7, update }),
    );
    await room.flushAll();

    const acks = socket.messagesOfKind('file.ack');
    expect(acks).toHaveLength(1);
    expect(acks[0]!.mid).toBe(7);
  });

  it('rejects an update that carries another client’s id', async () => {
    // The socket must not become a way to forge ops under a different replica.
    const room = await newWorkspaceRoom();
    const fid = await seedFile(room);
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice', [fid]));
    socket.sent.length = 0;

    const forgery = new Doc('mallory');
    const update = forgery.insert(0, 'evil');
    await conn.handleMessage(
      encodeClientMessageV2({ t: 'file.update', fileId: fid, mid: 1, update }),
    );
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
  });

  it('rejects a viewer trying to write', async () => {
    const room = await newWorkspaceRoom();
    const fid = await seedFile(room);
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room, {
      authorise: (): Promise<WorkspaceAuthorisation | null> =>
        Promise.resolve({
          userId: owner,
          workspaceId: room.workspaceId,
          role: 'viewer',
        }),
    });
    await conn.handleMessage(join('viewer-alice', [fid]));
    socket.sent.length = 0;
    const doc = new Doc('viewer-alice');
    await conn.handleMessage(
      encodeClientMessageV2({
        t: 'file.update',
        fileId: fid,
        mid: 1,
        update: doc.insert(0, 'nope'),
      }),
    );
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
  });
});

describe('WorkspaceConnection — tree ops', () => {
  it('acks a valid tree.update and integrates it', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice'));
    socket.sent.length = 0;
    const fid = randomUUID();
    await conn.handleMessage(
      encodeClientMessageV2({
        t: 'tree.update',
        mid: 3,
        ops: [
          {
            t: 'file.create',
            id: fid,
            path: '/new.ts',
            language: null,
            lamport: 1,
            client: 'alice',
          },
        ],
      }),
    );
    expect(socket.messagesOfKind('tree.ack')[0]?.mid).toBe(3);
    expect(room.syncSnapshot().files.map((f) => f.id)).toEqual([fid]);
  });

  it('serialises tree.update before a following file.open on the same connection', async () => {
    // The gateway fires handleMessage without awaiting; a client that creates
    // a file and then immediately opens it (which is exactly what the IDE shell
    // does) would otherwise race — file.open could reach the room while
    // tree.update was still integrating. The queue in WorkspaceConnection
    // orders them.
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice'));
    socket.sent.length = 0;
    const fid = randomUUID();

    // Fire both without awaiting between them, the way the gateway does.
    const p1 = conn.handleMessage(
      encodeClientMessageV2({
        t: 'tree.update',
        mid: 7,
        ops: [
          {
            t: 'file.create',
            id: fid,
            path: '/two.ts',
            language: null,
            lamport: 1,
            client: 'alice',
          },
        ],
      }),
    );
    const p2 = conn.handleMessage(encodeClientMessageV2({ t: 'file.open', fileId: fid }));

    await p1;
    await p2;

    // The tree ack lands first (create integrated), then the file snapshot,
    // never an error message in between.
    expect(socket.messagesOfKind('tree.ack')[0]?.mid).toBe(7);
    expect(socket.messagesOfKind('file.snapshot')[0]?.fileId).toBe(fid);
    expect(socket.messagesOfKind('error')).toHaveLength(0);
  });

  it('rejects a tree op with somebody else’s client id', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    const conn = makeConnection(socket, room);
    await conn.handleMessage(join('alice'));
    socket.sent.length = 0;
    await conn.handleMessage(
      encodeClientMessageV2({
        t: 'tree.update',
        mid: 1,
        ops: [
          {
            t: 'file.create',
            id: randomUUID(),
            path: '/f.ts',
            language: null,
            lamport: 1,
            client: 'mallory',
          },
        ],
      }),
    );
    expect(socket.closed?.code).toBe(CLOSE_CODES.forbidden);
  });
});

describe('WorkspaceConnection — ping', () => {
  it('pongs and forwards the version vector to onProgress', async () => {
    const room = await newWorkspaceRoom();
    const socket = new FakeSocket();
    let heard: Record<string, number> | null = null;
    const conn = new WorkspaceConnection(socket, {
      authorise: (): Promise<WorkspaceAuthorisation | null> =>
        Promise.resolve({ userId: owner, workspaceId: room.workspaceId, role: 'editor' }),
      openRoom: (): Promise<WorkspaceRoom> => Promise.resolve(room),
      onProgress: (_c, sv) => {
        heard = sv;
      },
    });
    await conn.handleMessage(join());
    socket.sent.length = 0;
    await conn.handleMessage(encodeClientMessageV2({ t: 'ping', sv: { alice: 3 } }));
    expect(socket.messagesOfKind('pong')).toHaveLength(1);
    expect(heard).toEqual({ alice: 3 });
  });
});
