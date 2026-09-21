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
 * Accounts, documents and roles, through the browser.
 *
 * The server-side rules are already covered by integration tests. What these add is
 * that the interface actually reaches them: a permission enforced by an endpoint
 * nobody calls protects nothing.
 */

test('a new account starts with an empty document list', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'empty');
  await expect(page.getByTestId('empty')).toBeVisible();
  await context.close();
});

test('the session survives a reload', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'session');
  await page.reload();
  await expect(page.getByTestId('new-document')).toBeVisible();
  await context.close();
});

test('signing out returns to the login form', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'signout');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByTestId('submit')).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('submit')).toBeVisible();
  await context.close();
});

test('a renamed document keeps its title in the list', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'rename');
  await createDocument(page);

  await page.getByTestId('title').fill('Meeting notes');
  await page.getByTestId('title').blur();
  await page.getByRole('button', { name: '← Documents' }).click();

  await expect(page.getByText('Meeting notes')).toBeVisible();
  await context.close();
});

test('a stranger cannot open a document that was not shared with them', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const strangerContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const stranger = await signUp(strangerContext, 'stranger');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'private');

  await stranger.page.goto(`/d/${docId}`);
  // No ticket means no socket. The editor never reaches "Connected", and the document's
  // text never arrives.
  await expect(stranger.page.getByTestId('status')).not.toHaveText('Connected');
  expect(await editorText(stranger.page)).not.toContain('private');

  await ownerContext.close();
  await strangerContext.close();
});

test('a viewer sees the document but cannot type into it', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const readerContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const reader = await signUp(readerContext, 'reader');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'Read only, please.');
  await shareWith(owner.page, reader.email, 'viewer');

  await openDocument(reader.page, docId);
  await expect(reader.page.getByTestId('role')).toHaveText('viewer');
  await expect.poll(async () => editorText(reader.page)).toBe('Read only, please.');

  await reader.page.locator('.cm-content').click();
  await reader.page.keyboard.type('vandalism', { delay: 5 });

  // The editor is read-only, so nothing is typed — and the connection stays up, which
  // is the point of the client-side guard. The server would reject the edit anyway.
  await reader.page.waitForTimeout(400);
  expect(await editorText(reader.page)).toBe('Read only, please.');
  await expect(reader.page.getByTestId('status')).toHaveText('Connected');
  await expect.poll(async () => editorText(owner.page)).toBe('Read only, please.');

  await ownerContext.close();
  await readerContext.close();
});

test('a share link grants access to whoever follows it', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  await createDocument(owner.page);
  await typeInto(owner.page, 'Shared by link.');

  await owner.page.getByTestId('open-share').click();
  await owner.page.getByTestId('share-role').selectOption('editor');
  await owner.page.getByTestId('create-link').click();
  const link = await owner.page.getByTestId('share-link').inputValue();
  await owner.page.getByTestId('close-share').click();

  await guest.page.goto(new URL(link).pathname);
  await expect(guest.page.getByTestId('status')).toHaveText('Connected');
  await expect.poll(async () => editorText(guest.page)).toBe('Shared by link.');
  await expect(guest.page.getByTestId('role')).toHaveText('editor');

  await ownerContext.close();
  await guestContext.close();
});
