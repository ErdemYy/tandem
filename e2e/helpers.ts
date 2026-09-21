import { expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * Shared steps for the end-to-end suite.
 *
 * Every test registers its own account and creates its own document. Phase 3 persists
 * everything, so a shared fixture would leak state from one run into the next — and a
 * suite that only passes against a fresh database is a suite nobody trusts.
 */

const PASSWORD = 'an-end-to-end-password';

export function freshEmail(label: string): string {
  return `e2e-${label}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Registers a new account and lands on the document list. */
export async function signUp(
  context: BrowserContext,
  label: string,
): Promise<{ page: Page; email: string }> {
  const page = await context.newPage();
  await page.goto('/');
  const email = freshEmail(label);

  await page.getByTestId('switch-mode').click();
  await page.getByTestId('name').fill(label);
  await page.getByTestId('email').fill(email);
  await page.getByTestId('password').fill(PASSWORD);
  await page.getByTestId('submit').click();

  await expect(page.getByTestId('new-document')).toBeVisible();
  return { page, email };
}

/** Creates a document and returns its id, with the editor open and connected. */
export async function createDocument(page: Page): Promise<string> {
  await page.getByTestId('new-document').click();
  await expect(page.getByTestId('status')).toHaveText('Connected');
  await page.locator('.cm-content').waitFor();

  const id = new URL(page.url()).pathname.split('/').pop();
  if (id === undefined || id === '') throw new Error(`no document id in ${page.url()}`);
  return id;
}

export async function openDocument(page: Page, docId: string): Promise<void> {
  await page.goto(`/d/${docId}`);
  await expect(page.getByTestId('status')).toHaveText('Connected');
  await page.locator('.cm-content').waitFor();
}

export async function typeInto(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.type(text, { delay: 12 });
}

/**
 * The document's text, as the editor shows it.
 *
 * Read line by line with the peer cursor widgets stripped out. Those widgets live
 * inside the editor's content, so reading the whole element would report a colleague's
 * name as part of the document.
 */
export async function editorText(page: Page): Promise<string> {
  const lines = await page.evaluate(() =>
    [...document.querySelectorAll('.cm-content .cm-line')].map((line) => {
      const copy = line.cloneNode(true) as HTMLElement;
      for (const caret of copy.querySelectorAll('.peer-caret')) caret.remove();
      return copy.textContent ?? '';
    }),
  );
  // Non-breaking spaces are how CodeMirror renders trailing spaces; they are not what
  // the document contains.
  return lines.join('\n').replace(/ /g, ' ');
}

/** Shares a document with another account, from the owner's editor page. */
export async function shareWith(
  ownerPage: Page,
  email: string,
  role: 'editor' | 'viewer',
): Promise<void> {
  await ownerPage.getByTestId('open-share').click();
  await expect(ownerPage.getByTestId('share-dialog')).toBeVisible();
  await ownerPage.getByTestId('share-email').fill(email);
  await ownerPage.getByTestId('share-role').selectOption(role);
  await ownerPage.getByTestId('share-submit').click();
  await expect(ownerPage.getByTestId('members')).toContainText(role);
  await ownerPage.getByTestId('close-share').click();
}
