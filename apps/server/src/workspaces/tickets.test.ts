import { describe, expect, it } from 'vitest';

import { MemoryWorkspaceTicketStore, type WorkspaceTicket } from './tickets.js';

/**
 * The v2 ticket store is small and self-contained; a single suite covers all
 * the invariants. The Redis variant is exercised end-to-end by the cluster
 * integration test — the memory store is the reference the two must agree on.
 */

const sample: WorkspaceTicket = {
  userId: 'u',
  workspaceId: 'w',
  role: 'editor',
};

describe('MemoryWorkspaceTicketStore', () => {
  it('issues a ticket that can be redeemed once', async () => {
    const store = new MemoryWorkspaceTicketStore();
    const token = await store.issue(sample);
    const first = await store.redeem(token);
    expect(first).toEqual(sample);
    // Single-use: the second call must not succeed even without expiry.
    const second = await store.redeem(token);
    expect(second).toBeNull();
  });

  it('refuses an expired ticket', async () => {
    const store = new MemoryWorkspaceTicketStore(10);
    const token = await store.issue(sample, 0);
    // The redemption clock is ahead of the ticket's expiry.
    const redeemed = await store.redeem(token, 1000);
    expect(redeemed).toBeNull();
  });

  it('refuses an unknown token', async () => {
    const store = new MemoryWorkspaceTicketStore();
    expect(await store.redeem('nope')).toBeNull();
  });

  it('spends an expired ticket on redemption so a retry gets nothing', async () => {
    // A caller that hits redeem-then-check-expiry could otherwise retry the same
    // token in the hope of racing the clock. The store closes that window by
    // deleting the row before the expiry test.
    const store = new MemoryWorkspaceTicketStore(10);
    const token = await store.issue(sample, 0);
    expect(await store.redeem(token, 1000)).toBeNull();
    expect(await store.redeem(token, 0)).toBeNull();
  });

  it('prune drops expired rows', async () => {
    const store = new MemoryWorkspaceTicketStore(10);
    await store.issue(sample, 0);
    await store.issue(sample, 0);
    await store.issue(sample, 10_000);
    const removed = store.prune(1_000);
    expect(removed).toBe(2);
    expect(store.size).toBe(1);
  });
});
