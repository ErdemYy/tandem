import { expect, test } from '@playwright/test';

import { createDocument, signUp, typeInto } from './helpers.js';

/**
 * The accessibility properties that are easy to lose.
 *
 * Not an audit — an audit is a person with a screen reader, and this is not that. These
 * are the three things that were actually wrong when the editor was first checked, so
 * they are the three most likely to break again: an editor with no name, a title field
 * named only by a placeholder that vanishes once it has a value, and a connection status
 * that changes silently.
 */

test('the editor and its controls have accessible names', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'a11y');
  await createDocument(page);

  // CodeMirror's editable element is a bare contenteditable div. Without an explicit
  // label a screen reader announces the document itself as an unnamed text field.
  await expect(page.getByRole('textbox', { name: 'Document text' })).toBeVisible();

  // A placeholder is not a label: it disappears as soon as the document has a title.
  const title = page.getByRole('textbox', { name: 'Document title' });
  await expect(title).toBeVisible();
  await title.fill('Named now');
  await expect(page.getByRole('textbox', { name: 'Document title' })).toBeVisible();

  await expect(page.getByRole('button', { name: 'History' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share' })).toBeVisible();

  await context.close();
});

test('the connection status is announced when it changes', async ({ browser }) => {
  const context = await browser.newContext();
  const { page } = await signUp(context, 'a11y-live');
  await createDocument(page);

  // A live region, so losing the connection reaches someone who is not watching the
  // corner of the screen where it is drawn. Scoped to the toolbar: CodeMirror keeps its
  // own `cm-announced` region for announcing its own state, and matching both would be
  // a test that passes because of somebody else's markup.
  const live = page.locator('.meta[aria-live="polite"]');
  await expect(live).toContainText('Connected');
  await expect(live).toContainText('Saved');

  await context.close();
});

test('the editor can be left with the keyboard', async ({ browser }) => {
  // Tab must move focus rather than insert a tab character. CodeMirror leaves Tab
  // unbound by default for exactly this reason, and binding it — which is tempting for
  // indentation — would trap every keyboard user inside the document.
  const context = await browser.newContext();
  const { page } = await signUp(context, 'a11y-keys');
  await createDocument(page);
  await typeInto(page, 'text');

  await page.keyboard.press('Tab');

  const focused = await page.evaluate(() => {
    const active = document.activeElement;
    return active === null ? null : active.className;
  });
  expect(focused ?? '').not.toContain('cm-content');

  await context.close();
});
