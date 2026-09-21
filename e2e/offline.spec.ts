import { expect, test, type Page } from '@playwright/test';

import {
  createDocument,
  editorText,
  openDocument,
  shareWith,
  signUp,
  typeInto,
} from './helpers.js';

/**
 * Offline editing and reconnection — the Phase 4 Definition of Done.
 *
 * Two ways of being offline are used here, deliberately.
 *
 * `context.setOffline(true)` is the real thing: the whole network goes away, including
 * the already-open WebSocket. Note that it does *not* close that socket — the browser
 * leaves it OPEN — so the client only notices because it pings and gets no answer back.
 *
 * Blocking `/ws-ticket` cuts the connection while leaving the page itself loadable,
 * which is the only way to reload and still be disconnected. That matters: a reload
 * that can reach the server proves nothing about local persistence, because the text
 * could have come from either place.
 */

/** Cuts the client off from the server without taking the page down with it. */
async function blockConnection(page: Page): Promise<void> {
  await page.route('**/ws-ticket', (route) => route.abort());
}

async function restoreConnection(page: Page): Promise<void> {
  await page.unroute('**/ws-ticket');
}

test('work done offline survives and merges on reconnection', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'shared start.');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('shared start.');

  // The owner drops off the network and keeps typing. Detection takes as long as the
  // liveness timeout, because nothing about an unplugged network is announced.
  await ownerContext.setOffline(true);
  await expect(owner.page.getByTestId('status')).toHaveText('Offline', { timeout: 30_000 });

  await owner.page.locator('.cm-content').click();
  await owner.page.keyboard.press('End');
  await owner.page.keyboard.type(' written offline.', { delay: 10 });

  // Meanwhile the guest edits the same document.
  await guest.page.locator('.cm-content').click();
  await guest.page.keyboard.press('Home');
  await guest.page.keyboard.type('GUEST: ', { delay: 10 });
  await expect.poll(async () => editorText(guest.page)).toContain('GUEST: ');

  // The owner comes back. Nothing is lost on either side.
  await ownerContext.setOffline(false);
  await expect(owner.page.getByTestId('status')).toHaveText('Connected', { timeout: 30_000 });

  await expect
    .poll(
      async () => {
        const [a, b] = await Promise.all([editorText(owner.page), editorText(guest.page)]);
        return a === b ? a : null;
      },
      { timeout: 30_000 },
    )
    .not.toBeNull();

  const merged = await editorText(owner.page);
  expect(merged).toContain('GUEST: ');
  expect(merged).toContain('written offline.');
  expect(merged).toContain('shared start.');

  await ownerContext.close();
  await guestContext.close();
});

test('edits made offline survive a reload', async ({ browser }) => {
  // The stored replica is the only thing that can carry them across: the server has
  // never heard of these edits.
  const context = await browser.newContext();
  const { page } = await signUp(context, 'offline-reload');
  const docId = await createDocument(page);

  await typeInto(page, 'online. ');
  await expect(page.getByTestId('pending')).toHaveText('Saved');

  await blockConnection(page);
  await page.reload();
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect(page.getByTestId('status')).not.toHaveText('Connected');

  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type('offline.', { delay: 10 });
  // Let the debounced write to IndexedDB land before reloading again.
  await page.waitForTimeout(500);

  await page.reload();
  // Still cut off: whatever is on screen came from local storage, not from the server.
  await expect(page.locator('.cm-content')).toBeVisible();
  await expect.poll(async () => editorText(page)).toBe('online. offline.');
  await expect(page.getByTestId('status')).not.toHaveText('Connected');

  // Reconnecting hands the offline work to the server, and a fresh load agrees.
  await restoreConnection(page);
  await openDocument(page, docId);
  await expect.poll(async () => editorText(page)).toBe('online. offline.');
  await expect(page.getByTestId('pending')).toHaveText('Saved');

  await context.close();
});

test('an unacknowledged edit reaches the server after a reload', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'unacked');
  const docId = await createDocument(page);
  await typeInto(page, 'first. ');
  await expect(page.getByTestId('pending')).toHaveText('Saved');

  // Type with no connection, so nothing can be acknowledged, then reload.
  await blockConnection(page);
  await page.reload();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type('never acknowledged.', { delay: 10 });
  await page.waitForTimeout(500);
  await page.reload();

  await restoreConnection(page);
  await openDocument(page, docId);
  await expect.poll(async () => editorText(page)).toBe('first. never acknowledged.');
  await expect(page.getByTestId('pending')).toHaveText('Saved');

  await context.close();
});
