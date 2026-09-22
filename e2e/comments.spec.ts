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
 * Comments on a range of text.
 *
 * The property worth testing in a browser is the one unit tests cannot reach: a comment
 * stays on its words while somebody else edits the document, and says so honestly when
 * those words are gone. Everything else here — roles, validation — is covered against
 * the database in `server.integration.test.ts`.
 */

/**
 * Selects `word` with the keyboard.
 *
 * Double-clicking looked simpler and selected the wrong word: the whole document is one
 * `.cm-line`, so a text locator matches the line and the click lands in the middle of it.
 * Driving the caret is slower and says exactly what it selects.
 */
async function selectWord(page: Page, word: string): Promise<void> {
  const text = await editorText(page);
  const at = text.indexOf(word);
  expect(at, `"${word}" is not in the document`).toBeGreaterThanOrEqual(0);

  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < at; i += 1) await page.keyboard.press('ArrowRight');
  for (let i = 0; i < word.length; i += 1) await page.keyboard.press('Shift+ArrowRight');
}

async function addComment(page: Page, body: string): Promise<void> {
  await page.getByTestId('open-comments').click();
  await page.getByTestId('comment-body').fill(body);
  await page.getByTestId('comment-save').click();
  await expect(page.getByTestId('comment-draft')).toBeHidden();
}

test('a comment stays on its words while the document is edited around them', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'commenter');
  await createDocument(page);
  await typeInto(page, 'the quick brown fox jumps');

  await selectWord(page, 'brown');
  await addComment(page, 'is the colour important?');

  await expect(page.getByTestId('comment')).toHaveCount(1);
  await expect(page.getByTestId('comment')).toContainText('is the colour important?');

  // The highlight is drawn over the commented characters, not over an offset.
  await expect(page.locator('.comment-range')).toHaveText('brown');

  // Now type a paragraph above it. An offset-based anchor would drift; this one must not.
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('a new opening sentence. ', { delay: 5 });

  await expect(page.locator('.comment-range')).toHaveText('brown');
  await expect(page.getByTestId('comment-outdated')).toHaveCount(0);

  await context.close();
});

test('a comment goes outdated when its words are deleted, and keeps the quote', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'outdated');
  await createDocument(page);
  await typeInto(page, 'keep this REMOVE-ME and this');

  await selectWord(page, 'REMOVE-ME');
  await addComment(page, 'why is this here?');
  await expect(page.locator('.comment-range')).toHaveText('REMOVE-ME');

  // Delete exactly the commented words.
  await selectWord(page, 'REMOVE-ME');
  await page.keyboard.press('Backspace');
  await expect.poll(async () => editorText(page)).not.toContain('REMOVE-ME');

  // The comment survives, marked outdated, still showing what it was about.
  await expect(page.getByTestId('comment-outdated')).toHaveCount(1);
  await expect(page.getByTestId('comment')).toContainText('why is this here?');
  await expect(page.getByTestId('comment')).toContainText('REMOVE-ME');
  await expect(page.locator('.comment-range')).toHaveCount(0);

  await context.close();
});

test('a collaborator sees the comment, and a viewer can add one', async ({ browser }) => {
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'c-owner');
  const guest = await signUp(guestContext, 'c-guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'a sentence worth discussing');
  // A viewer, deliberately: commenting is not editing, and read access to a draft is
  // usually given so the reader can say something about it.
  await shareWith(owner.page, guest.email, 'viewer');

  await selectWord(owner.page, 'discussing');
  await addComment(owner.page, 'from the owner');

  await openDocument(guest.page, docId);
  await guest.page.getByTestId('open-comments').click();
  await expect(guest.page.getByTestId('comment')).toContainText('from the owner');

  await selectWord(guest.page, 'sentence');
  await addComment(guest.page, 'a reader has thoughts');

  // And the owner sees it without reloading, because the panel refreshes while open.
  await expect(owner.page.getByTestId('comment')).toHaveCount(2, { timeout: 15_000 });
  await expect(owner.page.getByTestId('comment-panel')).toContainText('a reader has thoughts');

  await ownerContext.close();
  await guestContext.close();
});

test('resolving hides a comment without deleting it', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'resolver');
  await createDocument(page);
  await typeInto(page, 'something to settle');

  await selectWord(page, 'settle');
  await addComment(page, 'can we agree on this?');

  await page.getByTestId('comment-resolve').click();
  await expect(page.getByTestId('comment')).toHaveCount(0);

  // Still there, just out of the way.
  await page.getByTestId('toggle-resolved').click();
  await expect(page.getByTestId('comment')).toContainText('can we agree on this?');

  await context.close();
});
