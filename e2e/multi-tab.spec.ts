import { test, expect, type BrowserContext, type Page } from '@playwright/test';

import { editorText, freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * Two tabs of the same user in the same workspace.
 *
 * The Web Locks-based `replica-lease` in the client gives the second tab a
 * distinct clientId, so both count as full CRDT replicas: what one tab
 * types has to reach the other over the wire. This exercises the pieces
 * `workspace-flow.spec.ts` cannot on its own — `tree.update` broadcast to
 * peers, `file.update` broadcast, and the room's join/openFile bookkeeping
 * for a second member.
 */

test.describe('multi-tab collab', () => {
  test('tab A creates + edits a file; tab B sees the tree op and the text', async ({ browser }) => {
    // Two pages in the same browser context share cookies, so both are the
    // same signed-in user — no invite dance needed for the two-replica case.
    const context: BrowserContext = await browser.newContext();
    const a: Page = await context.newPage();
    const b: Page = await context.newPage();

    try {
      const who = freshUser('mt');
      await signUp(a, who);

      await a.getByTestId('new-workspace').click();
      await expect(a.getByTestId('workspace-title')).toBeVisible();
      const workspaceUrl = a.url();

      // A creates the file first — sending B in before creation risks racing
      // the tree.update broadcast against B's own workspace.sync.
      await a.getByTestId('explorer-new').click();
      await a.getByTestId('explorer-new-input').fill('/shared.txt');
      await a.getByTestId('explorer-new-input').press('Enter');
      await expect(a.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

      await typeIntoEditor(a, 'hello');
      await expect(a.getByTestId('statusbar-status')).toHaveText(/connected/i);

      // B opens the same workspace. On sync it should already see the file in
      // its Explorer; from that point tree ops arrive as broadcasts.
      await b.goto(workspaceUrl);
      await expect(b.getByTestId('workspace-title')).toBeVisible();
      // The Explorer row is keyed by fileId, which B doesn't know — key by
      // visible base name instead. The refreshed explorer shows just the file
      // name at each tree level (leading slash lives on the welcome view's
      // recent-files entries, not on the explorer row).
      const bFileButton = b.locator('.ws-explorer-row button', { hasText: 'shared.txt' });
      await expect(bFileButton).toBeVisible();

      await bFileButton.click();
      await expect(b.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();
      // B was not connected when A typed "hello", but the room replays the
      // per-file snapshot on B's `file.open`, so the text shows up.
      await expect(b.getByTestId('statusbar-status')).toHaveText(/connected/i);
      await expect.poll(async () => await editorText(b), { timeout: 5000 }).toContain('hello');

      // Now the real-time hop: A types more, B sees it without doing anything.
      await typeIntoEditor(a, ' world');
      await expect
        .poll(async () => await editorText(a), { timeout: 5000 })
        .toContain('hello world');

      await expect
        .poll(async () => await editorText(b), { timeout: 5000 })
        .toContain('hello world');
    } finally {
      await context.close();
    }
  });
});
