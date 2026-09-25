import { expect, test } from '@playwright/test';

import { editorText, freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * The happy path through the v2 stack: sign up, land on the dashboard, create
 * a workspace, add a file, edit it, reload, watch the tab pick the same file
 * up again with its text intact.
 *
 * This is the smallest scenario that touches every layer we care about — auth,
 * HTTP workspace CRUD, the WebSocket handshake, the file-tree CRDT, the per-file
 * SequenceDoc, IndexedDB persistence and the restore-before-connect flow from
 * Tur 5b. If it stays green, the machinery is not obviously broken.
 */

test.describe('workspace happy path', () => {
  test('sign up → new workspace → create + edit file → reload preserves text', async ({ page }) => {
    const who = freshUser('flow');
    await signUp(page, who);

    // Create a workspace and follow the client's own navigation to it.
    await page.getByTestId('new-workspace').click();
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}/);
    await expect(page.getByTestId('workspace-title')).toBeVisible();

    // Create the first file through the explorer's "+" affordance. The prompt
    // input has its own testid so we can type the path without racing with any
    // wrapping form.
    await page.getByTestId('explorer-new').click();
    await page.getByTestId('explorer-new-input').fill('/hello.ts');
    await page.getByTestId('explorer-new-input').press('Enter');

    // A tab appears for the new file and the editor mounts (`ws-editor`).
    await expect(page.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

    await typeIntoEditor(page, 'hello world');
    // The status bar shifts to Connected once the socket is synced (the CSS
    // class is `ws-status-synced` but the visible label is "Connected").
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);

    // Grab the URL before reload so we can assert we come back to the same
    // file, not just the same workspace.
    const url = page.url();
    await page.reload();
    await expect(page).toHaveURL(url);

    // After the reload the editor should mount again with the persisted text,
    // via IndexedDB restore before the socket handshake completes.
    await expect(page.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();
    // A small settle: the editor rebinds after `workspace.sync`, so allow the
    // first snapshot's ack to arrive before reading the content.
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);
    expect(await editorText(page)).toContain('hello world');
  });
});
