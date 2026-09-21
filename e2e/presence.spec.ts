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
 * Presence, version history and undo.
 *
 * The caret test is the one that matters: it is the difference between anchoring a
 * cursor to a character and sending an index. An index-based implementation passes
 * every other test in this file.
 */

test('a collaborator cursor appears, labelled with their name', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'one two three');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('one two three');

  await guest.page.locator('.cm-content').click();
  await guest.page.keyboard.press('Home');
  for (let i = 0; i < 4; i += 1) await guest.page.keyboard.press('ArrowRight');

  await expect(owner.page.locator('.peer-caret')).toHaveCount(1, { timeout: 15_000 });
  await expect(owner.page.locator('.peer-label')).toHaveText('guest');
  await expect(owner.page.getByTestId('peers')).toHaveText('1 other');

  await ownerContext.close();
  await guestContext.close();
});

test('a remote edit above the caret does not move it', async ({ browser }) => {
  // What anchoring buys. With index-based cursors the caret would slide every time
  // somebody typed above it, and the next keystroke would land in the wrong place.
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'end of line');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('end of line');

  await guest.page.locator('.cm-content').click();
  await guest.page.keyboard.press('End');

  await owner.page.locator('.cm-content').click();
  await owner.page.keyboard.press('Home');
  await owner.page.keyboard.type('PREFIX ', { delay: 10 });
  await expect.poll(async () => editorText(guest.page)).toBe('PREFIX end of line');

  // The guest types without touching the caret. If it had been dragged along by the
  // remote insert, this character lands somewhere other than the end.
  await guest.page.keyboard.type('!', { delay: 10 });
  await expect.poll(async () => editorText(guest.page)).toBe('PREFIX end of line!');
  await expect.poll(async () => editorText(owner.page)).toBe('PREFIX end of line!');

  await ownerContext.close();
  await guestContext.close();
});

test('a cursor disappears when its owner leaves', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'text');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await guest.page.locator('.cm-content').click();

  await expect(owner.page.locator('.peer-caret')).toHaveCount(1, { timeout: 15_000 });
  await guestContext.close();
  await expect(owner.page.locator('.peer-caret')).toHaveCount(0, { timeout: 15_000 });

  await ownerContext.close();
});

test('restoring a version converges for everyone', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'the original.');
  await expect(owner.page.getByTestId('pending')).toHaveText('Saved');

  await owner.page.getByTestId('open-history').click();
  await owner.page.getByTestId('version-label').fill('before changes');
  await owner.page.getByTestId('save-version').click();
  await expect(owner.page.getByTestId('versions')).toContainText('before changes');
  await owner.page.getByTestId('close-versions').click();

  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);

  await owner.page.locator('.cm-content').click();
  await owner.page.keyboard.press('End');
  await owner.page.keyboard.type(' and later work.', { delay: 10 });
  await expect.poll(async () => editorText(guest.page)).toBe('the original. and later work.');

  // Restoring is an ordinary edit, so it propagates like one.
  await owner.page.getByTestId('open-history').click();
  await owner.page.getByRole('button', { name: 'Preview' }).first().click();
  await expect(owner.page.getByTestId('version-preview')).toHaveText('the original.');
  await owner.page.getByTestId('restore-version').click();

  await expect.poll(async () => editorText(owner.page)).toBe('the original.');
  await expect.poll(async () => editorText(guest.page)).toBe('the original.');

  await ownerContext.close();
  await guestContext.close();
});

test('undo removes your own edit, not a collaborator one', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'owner');
  const guest = await signUp(guestContext, 'guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'base ');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('base ');

  await owner.page.locator('.cm-content').click();
  await owner.page.keyboard.press('End');
  await owner.page.keyboard.type('OWNER', { delay: 10 });
  await expect.poll(async () => editorText(guest.page)).toBe('base OWNER');

  await guest.page.locator('.cm-content').click();
  await guest.page.keyboard.press('End');
  await guest.page.keyboard.type('GUEST', { delay: 10 });
  await expect.poll(async () => editorText(owner.page)).toBe('base OWNERGUEST');

  // The owner undoes. Only their own text goes; the collaborator's stays.
  await owner.page.locator('.cm-content').click();
  await owner.page.keyboard.press('Control+z');

  await expect.poll(async () => editorText(owner.page)).toBe('base GUEST');
  await expect.poll(async () => editorText(guest.page)).toBe('base GUEST');

  await ownerContext.close();
  await guestContext.close();
});
