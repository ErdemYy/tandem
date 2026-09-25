import { expect, test } from '@playwright/test';

import { freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * Comments UI (Tur 8a): select text in the editor, open the Comment panel,
 * save a note, resolve it, delete it.
 *
 * Anchor correctness itself is covered by unit tests in
 * `comments/anchors.test.ts`; this suite drives the surface end-to-end so
 * the wiring between selection → pending draft → server round-trip →
 * placement stays honest.
 */

test.describe('comments panel', () => {
  test('select → comment → resolve → delete', async ({ page }) => {
    const who = freshUser('cmt');
    await signUp(page, who);
    await page.getByTestId('new-workspace').click();
    await expect(page.getByTestId('workspace-title')).toBeVisible();

    await page.getByTestId('explorer-new').click();
    await page.getByTestId('explorer-new-input').fill('/notes.md');
    await page.getByTestId('explorer-new-input').press('Enter');
    await expect(page.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

    await typeIntoEditor(page, 'hello world');
    await expect(page.getByTestId('statusbar-status')).toHaveText(/connected/i);

    // Select everything, then open the Comment panel. The button only offers
    // to start a draft when the current selection has non-zero length.
    await page.locator('[data-testid="ws-editor"] .cm-content').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.getByTestId('open-comments').click();
    await expect(page.getByTestId('comment-panel')).toBeVisible();
    await expect(page.getByTestId('comment-draft')).toBeVisible();

    // The panel quotes the selected text so the reader confirms what they're
    // commenting on before they save.
    await expect(page.getByTestId('comment-draft')).toContainText('hello world');

    await page.getByTestId('comment-body').fill('great line');
    await page.getByTestId('comment-save').click();

    // The saved comment shows up as a card. Its testid carries the id we
    // don't know, so key by the css class + the body text we just typed.
    const comment = page.locator('.ws-comment', { hasText: 'great line' });
    await expect(comment).toBeVisible();
    await expect(comment).toContainText('hello world');

    // Resolve toggles the badge and moves the card out of the default view.
    await comment.getByRole('button', { name: /resolve/i }).click();
    await expect(page.locator('[data-testid="toggle-resolved"]')).toBeVisible();
    // Hidden until the reader clicks "Show 1 resolved".
    await expect(comment).toHaveCount(0);

    await page.getByTestId('toggle-resolved').click();
    await expect(comment).toBeVisible();
    await expect(comment.locator('.ws-comment-badge', { hasText: /resolved/i })).toBeVisible();

    // Delete leaves the panel empty.
    await comment.getByRole('button', { name: /delete/i }).click();
    await expect(comment).toHaveCount(0);
  });
});
