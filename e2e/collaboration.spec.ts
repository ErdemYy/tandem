import { expect, test } from '@playwright/test';

import {
  createDocument,
  editorText,
  openDocument,
  shareWith,
  signUp,
  typeInto,
} from './helpers.js';

/**
 * The test the whole project exists to pass: two people, two browsers, one document.
 *
 * Retries are off locally. A collaborative editor that only converges on the second
 * attempt has a bug, and a retry would hide it.
 */

test('two accounts editing a shared document converge', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();

  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);

  await typeInto(owner.page, 'Hello from the owner.');
  await expect.poll(async () => editorText(guest.page)).toContain('Hello from the owner.');

  await guest.page.locator('.cm-content').click();
  await guest.page.keyboard.press('End');
  await guest.page.keyboard.type(' And from the guest.', { delay: 12 });

  const expected = 'Hello from the owner. And from the guest.';
  await expect.poll(async () => editorText(owner.page)).toBe(expected);
  await expect.poll(async () => editorText(guest.page)).toBe(expected);

  await ownerContext.close();
  await guestContext.close();
});

test('concurrent typing at the same position converges', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);

  await typeInto(owner.page, 'start end');
  await expect.poll(async () => editorText(guest.page)).toBe('start end');

  const caretAfterStart = async (page: (typeof owner)['page']): Promise<void> => {
    await page.locator('.cm-content').click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowRight');
  };

  await Promise.all([
    (async () => {
      await caretAfterStart(owner.page);
      await owner.page.keyboard.type('alpha', { delay: 5 });
    })(),
    (async () => {
      await caretAfterStart(guest.page);
      await guest.page.keyboard.type('bravo', { delay: 5 });
    })(),
  ]);

  // The text is whatever RGA decides; what matters is that both sides decide the same,
  // and that no character is lost.
  await expect
    .poll(async () => {
      const [a, b] = await Promise.all([editorText(owner.page), editorText(guest.page)]);
      return a === b && a.length === 'start end'.length + 10 ? a : null;
    })
    .not.toBeNull();

  await ownerContext.close();
  await guestContext.close();
});

test('a typed edit is not applied twice to its own editor', async ({ browser }) => {
  // The echo loop: if the server's broadcast came back to the sender, or if a remote
  // transaction were fed back through the update listener, characters would double.
  const context = await browser.newContext();
  const { page } = await signUp(context, 'echo');
  await createDocument(page);

  await typeInto(page, 'abcdef');
  await expect.poll(async () => editorText(page)).toBe('abcdef');

  await page.waitForTimeout(500);
  expect(await editorText(page)).toBe('abcdef');

  await context.close();
});

test('a late joiner receives the document as it already is', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'Written before the guest arrived.');
  await expect.poll(async () => editorText(owner.page)).toBe('Written before the guest arrived.');

  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);

  await expect.poll(async () => editorText(guest.page)).toBe('Written before the guest arrived.');

  await ownerContext.close();
  await guestContext.close();
});

test('edits survive a reload', async ({ browser }) => {
  // Phase 2 lost everything on a refresh. This is the visible half of Phase 3.
  const context = await browser.newContext();
  const { page } = await signUp(context, 'reload');
  const docId = await createDocument(page);

  await typeInto(page, 'Saved to Postgres.');
  await expect.poll(async () => editorText(page)).toBe('Saved to Postgres.');
  await expect(page.getByTestId('pending')).toHaveText('Saved');

  await page.reload();
  await openDocument(page, docId);
  await expect.poll(async () => editorText(page)).toBe('Saved to Postgres.');

  await context.close();
});
