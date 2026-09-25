import { expect, test } from '@playwright/test';

import { editorText, freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * Save a labelled version, edit further, restore the file, watch the text
 * come back.
 *
 * `overwriteOpenFile` runs as an ordinary delete-and-insert so the visible
 * editor should reflect the restored content immediately — no reload needed.
 * The restore-single-file scope means the file has to be the currently active
 * tab, which is exactly what a single-file test sets up.
 */

test.describe('versions panel', () => {
  test('save + restore round-trips the file content into the active editor', async ({ page }) => {
    // The one confirm() the panel raises is the restore prompt. Accepting it
    // once per test is enough — no other dialogs are expected in this flow.
    page.on('dialog', (dialog) => {
      void dialog.accept();
    });

    const who = freshUser('vers');
    await signUp(page, who);
    await page.getByTestId('new-workspace').click();
    await expect(page.getByTestId('workspace-title')).toBeVisible();

    await page.getByTestId('explorer-new').click();
    await page.getByTestId('explorer-new-input').fill('/notes.md');
    await page.getByTestId('explorer-new-input').press('Enter');
    await expect(page.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

    // v1: the original text.
    await typeIntoEditor(page, 'original text');
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);

    // Save version.
    await page.getByTestId('open-versions').click();
    await expect(page.getByTestId('version-panel')).toBeVisible();
    await page.getByTestId('version-label').fill('v1');
    await page.getByTestId('version-save').click();

    // The new version row lands in the list. Its label becomes the testid text.
    await expect(page.locator('[data-testid^="version-label-"]', { hasText: 'v1' })).toBeVisible();

    // Close the panel and append more text so the file diverges from v1.
    await page.getByTestId('close-versions').click();
    await typeIntoEditor(page, ' — and then some more');
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);
    expect(await editorText(page)).toContain('and then some more');

    // Reopen the panel, select v1, select its file, restore.
    await page.getByTestId('open-versions').click();
    // Only one version was saved in this run; picking the first `.ws-version`
    // list item is stable and doesn't need us to know its uuid.
    await page.locator('.ws-version').first().click();
    // The version detail lists files by fileId (unknown here) — pick the first
    // (there is only one) via the shared class.
    await expect(page.getByTestId('version-detail')).toBeVisible();
    await page.locator('[data-testid^="version-file-"]').first().click();
    await expect(page.getByTestId('version-preview')).toBeVisible();
    await page.getByTestId('version-restore').click();

    // The editor should now show the v1 text without the append.
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);
    const restored = await editorText(page);
    expect(restored).toContain('original text');
    expect(restored).not.toContain('and then some more');
  });
});
