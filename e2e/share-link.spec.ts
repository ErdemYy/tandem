import { expect, test } from '@playwright/test';

import { editorText, freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * Share-link redemption end-to-end.
 *
 * The workspace owner creates a share link with editor role, copies the URL,
 * then a second user in a fresh browser context signs up and visits the link.
 * The second user should land on the same workspace, see the file the owner
 * created, and be allowed to type into it.
 *
 * This test exists because the flow crosses every seam the app has:
 *   - HTTP: /workspaces/:id/share-links, /share/:token/accept
 *   - Client routing: `/join/:token` on the client vs `/share/:token/accept`
 *     on the server (the two names are kept distinct so the client route is
 *     never swallowed by the reverse proxy)
 *   - Auth redirect: hitting /join/:token while signed out has to survive the
 *     detour through the login form and re-run the redemption after sign-in
 *   - The WebSocket handshake through the second user's ticket
 *
 * A silent regression here — say, a routing entry accidentally removed from
 * the reverse proxy — would break sharing without breaking anything else,
 * which is exactly the failure mode this test is here to catch.
 */

test.describe('share link', () => {
  test('owner creates a link → guest joins → guest can edit the same file', async ({
    browser,
  }) => {
    // ─── User A: owner ─────────────────────────────────────────────
    const ownerCtx = await browser.newContext();
    const ownerPage = await ownerCtx.newPage();
    const owner = freshUser('share-owner');
    await signUp(ownerPage, owner);

    await ownerPage.getByTestId('new-workspace').click();
    await expect(ownerPage).toHaveURL(/\/w\/[0-9a-f-]{36}/);
    const workspaceUrl = ownerPage.url();

    await ownerPage.getByTestId('explorer-new').click();
    await ownerPage.getByTestId('explorer-new-input').fill('/shared.ts');
    await ownerPage.getByTestId('explorer-new-input').press('Enter');
    await expect(ownerPage.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();
    await typeIntoEditor(ownerPage, 'owner wrote this');
    await expect(ownerPage.getByTestId('statusbar-status')).toHaveText(/connected/i);

    // Open the share dialog and mint an editor link.
    await ownerPage.getByTestId('open-share').click();
    await expect(ownerPage.getByTestId('share-dialog')).toBeVisible();
    // The dialog defaults to editor role, but set it explicitly so a UI change
    // to the default does not silently downgrade the test.
    await ownerPage.getByTestId('share-link-role').selectOption('editor');
    await ownerPage.getByTestId('share-link-create').click();
    // Read the URL straight off the input: clipboard access needs a permission
    // grant we do not want to depend on, and the input is the source of truth.
    const shareLink = await ownerPage.getByTestId('share-link-url').inputValue();
    expect(shareLink).toMatch(/\/join\/[A-Za-z0-9_-]+$/);

    // ─── User B: guest, isolated cookie jar ────────────────────────
    const guestCtx = await browser.newContext();
    const guestPage = await guestCtx.newPage();

    // Visit the share link BEFORE signing in — the redirect back after login
    // is the interesting bit. We land on /login (signed-out fallback) and the
    // client keeps the intended route around; signing up should redeem the
    // link and drop us on the workspace.
    await guestPage.goto(shareLink);

    const guest = freshUser('share-guest');
    // We are on the login form because the guest has no session yet.
    await guestPage.getByTestId('switch-mode').click();
    await guestPage.getByTestId('name').fill(guest.displayName);
    await guestPage.getByTestId('email').fill(guest.email);
    await guestPage.getByTestId('password').fill(guest.password);
    await guestPage.getByTestId('submit').click();

    // After sign-up, the client sees the pending join route, calls
    // /share/:token/accept, and navigates to /w/:workspaceId. Compare the
    // path (not the full URL) so a trailing file-id segment does not fail
    // the assertion — the guest may land straight on the file.
    await expect(guestPage).toHaveURL(new RegExp(workspaceUrl.replace(/^https?:\/\/[^/]+/, '')));
    await expect(guestPage.getByTestId('workspace-title')).toBeVisible();

    // The file the owner created should be visible in the tree; opening it
    // should show the owner's text. Use the welcome view's recent-files entry
    // rather than the explorer's, so the click target is unambiguous — the
    // same file name appears in both surfaces.
    await guestPage.getByRole('button', { name: '/shared.ts' }).click();
    await expect(guestPage.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();
    await expect(guestPage.getByTestId('statusbar-status')).toHaveText(/connected/i);
    expect(await editorText(guestPage)).toContain('owner wrote this');

    // The guest has editor role, so typing should work and the text should
    // survive a reload — proving the write went through the server.
    await typeIntoEditor(guestPage, ' — and guest added this');
    // Wait for the change to be acked, otherwise a reload can race the flush.
    await expect
      .poll(() => editorText(guestPage), { timeout: 5000 })
      .toContain('and guest added this');
    await guestPage.reload();
    await expect(guestPage.getByTestId('statusbar-status')).toHaveText(/connected/i);
    expect(await editorText(guestPage)).toContain('and guest added this');

    // And the owner sees it too, without a reload — cluster fan-out working.
    await expect
      .poll(() => editorText(ownerPage), { timeout: 5000 })
      .toContain('and guest added this');

    await ownerCtx.close();
    await guestCtx.close();
  });
});
