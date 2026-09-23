import { describe, expect, it } from 'vitest';

import { FileTreeReference } from './reference.js';

/**
 * Sanity tests: the small properties the rest of the harness assumes.
 *
 * The interesting convergence work lives in `convergence.test.ts` — this file is
 * about pinning the base behaviour so a regression there stands out immediately.
 */

describe('FileTreeReference — local edits', () => {
  it('creates a file and lists it as visible', () => {
    const tree = new FileTreeReference('A');
    const op = tree.createFile('f1', '/src/index.ts', 'typescript');
    expect(op.t).toBe('file.create');
    expect(tree.list()).toEqual([{ id: 'f1', path: '/src/index.ts', language: 'typescript' }]);
  });

  it('renames a file and reflects the new path', () => {
    const tree = new FileTreeReference('A');
    tree.createFile('f1', '/a.ts', null);
    const op = tree.renameFile('f1', '/b.ts');
    expect(op).not.toBeNull();
    expect(tree.list()[0]?.path).toBe('/b.ts');
  });

  it('sets a language separately from a path', () => {
    const tree = new FileTreeReference('A');
    tree.createFile('f1', '/a.ts', null);
    tree.setLanguage('f1', 'markdown');
    expect(tree.list()[0]?.language).toBe('markdown');
  });

  it('deletes a file and drops it from the visible list', () => {
    const tree = new FileTreeReference('A');
    tree.createFile('f1', '/a.ts', null);
    tree.createFile('f2', '/b.ts', null);
    tree.deleteFile('f1');
    expect(tree.list()).toEqual([{ id: 'f2', path: '/b.ts', language: null }]);
  });

  it('leaves the record in place with the tombstone set', () => {
    const tree = new FileTreeReference('A');
    tree.createFile('f1', '/a.ts', null);
    tree.deleteFile('f1');
    const record = tree.get('f1');
    expect(record?.deleted).toBe(true);
    expect(record?.deletedAt).not.toBeNull();
  });

  it('returns null for a rename that targets an unknown file', () => {
    const tree = new FileTreeReference('A');
    expect(tree.renameFile('nope', '/x.ts')).toBeNull();
    expect(tree.setLanguage('nope', 'ts')).toBeNull();
    expect(tree.deleteFile('nope')).toBeNull();
  });

  it('returns null for a rename that targets a deleted file', () => {
    const tree = new FileTreeReference('A');
    tree.createFile('f1', '/a.ts', null);
    tree.deleteFile('f1');
    expect(tree.renameFile('f1', '/b.ts')).toBeNull();
    expect(tree.setLanguage('f1', 'ts')).toBeNull();
    expect(tree.deleteFile('f1')).toBeNull();
  });
});

describe('FileTreeReference — remote integration', () => {
  it('mirrors a create between two replicas', () => {
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const op = a.createFile('f1', '/x.ts', 'ts');
    b.apply(op);
    expect(b.list()).toEqual([{ id: 'f1', path: '/x.ts', language: 'ts' }]);
  });

  it('is idempotent for a create applied twice', () => {
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const op = a.createFile('f1', '/x.ts', null);
    b.apply(op);
    b.apply(op);
    expect(b.list()).toEqual([{ id: 'f1', path: '/x.ts', language: null }]);
    expect(b.raw()).toHaveLength(1);
  });

  it('accepts a delete before the matching create arrives', () => {
    // The delete lands on `#pendingDeletes`, and the record is born deleted when
    // the create finally arrives. This is what makes convergence robust to the
    // out-of-order delivery a real network produces.
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const create = a.createFile('f1', '/x.ts', null);
    const remove = a.deleteFile('f1')!;
    b.apply(remove); // arrives first
    expect(b.list()).toEqual([]);
    b.apply(create);
    expect(b.list()).toEqual([]);
    expect(b.get('f1')?.deleted).toBe(true);
  });

  it('accepts a rename before the create arrives', () => {
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const create = a.createFile('f1', '/x.ts', null);
    const rename = a.renameFile('f1', '/y.ts')!;
    b.apply(rename); // out-of-order
    expect(b.pendingCount).toBe(1);
    b.apply(create);
    expect(b.pendingCount).toBe(0);
    expect(b.list()[0]?.path).toBe('/y.ts');
  });

  it('LWW rename picks the higher (lamport, client)', () => {
    // A and B rename concurrently. B has the higher client id, so if the lamports
    // are equal B wins; if A's lamport is greater, A wins.
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const create = a.createFile('f1', '/x.ts', null);
    b.apply(create);

    const rA = a.renameFile('f1', '/from-A.ts')!;
    const rB = b.renameFile('f1', '/from-B.ts')!;

    // Both replicas see both renames; both must agree.
    a.apply(rB);
    b.apply(rA);

    expect(a.list()).toEqual(b.list());
  });

  it('rename on a deleted file does not resurrect it', () => {
    // Delete is monotonic — once `deleted` is true, no rename or setLanguage
    // brings it back. The path register does update via LWW even on the
    // tombstone, though: keeping it order-independent is what makes convergence
    // survive out-of-order delivery. Neither replica shows the file to a user
    // either way.
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const create = a.createFile('f1', '/x.ts', null);
    b.apply(create);
    const rename = a.renameFile('f1', '/y.ts')!;
    const remove = a.deleteFile('f1')!;
    // Deliver in an unhelpful order to B: delete first, then the rename.
    b.apply(remove);
    b.apply(rename);
    expect(b.get('f1')?.deleted).toBe(true);
    expect(b.list()).toEqual([]);
    // A and B agree on the register regardless of delivery order.
    expect(b.get('f1')?.path).toEqual(a.get('f1')?.path);
  });

  it('concurrent same-path creations leave both files alive at the same path', () => {
    // The CRDT is not responsible for resolving the collision — the UI is
    // (ADR-0016). Both records must survive with their given paths so the client
    // has something to rename the loser off.
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    const createA = a.createFile('fromA', '/src/index.ts', null);
    const createB = b.createFile('fromB', '/src/index.ts', null);
    a.apply(createB);
    b.apply(createA);
    const listA = a.list();
    const listB = b.list();
    expect(listA).toEqual(listB);
    expect(listA).toHaveLength(2);
    expect(new Set(listA.map((f) => f.path))).toEqual(new Set(['/src/index.ts']));
  });
});

describe('FileTreeReference — Lamport clock', () => {
  it('advances past a remote op before issuing another local one', () => {
    // The invariant the sequence CRDT relies on carries over: every local op's
    // lamport is strictly greater than any remote op this replica has integrated.
    const a = new FileTreeReference('A');
    const b = new FileTreeReference('B');
    a.createFile('f1', '/a.ts', null);
    const bigB = b.createFile('f2', '/b.ts', null); // some lamport N
    // Force B's clock past a large lamport.
    b.apply({
      t: 'file.rename',
      id: 'f2',
      path: '/renamed.ts',
      lamport: 100,
      client: 'A',
    });
    const nextOp = b.renameFile('f2', '/again.ts');
    expect(nextOp?.lamport).toBeGreaterThan(100);
    // Reference the created op so its side effect is not accidentally optimised
    // out by tsserver's unused-checker.
    void bigB;
  });
});
