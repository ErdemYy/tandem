import type { Page } from '@playwright/test';

/**
 * Small helpers shared by the workspace-flow specs.
 *
 * Each test signs up a fresh user rather than seeding one out-of-band: the flow
 * of the app under test starts at /login, and using the real signup keeps the
 * cookie, session and me-lookup exercised by every case. Emails are
 * timestamp-suffixed so parallel runs (or CI reruns without a fresh DB) do not
 * collide on the `users.email` unique constraint.
 */

let counter = 0;

/** A unique email + display name for this test run. */
export function freshUser(prefix = 'e2e'): {
  email: string;
  password: string;
  displayName: string;
} {
  counter += 1;
  const stamp = `${Date.now().toString(36)}${counter}`;
  return {
    email: `${prefix}-${stamp}@tandem.test`,
    password: 'a-long-enough-password-for-argon2',
    displayName: `E2E ${stamp}`,
  };
}

/**
 * Register and land on the dashboard.
 *
 * On success the page has navigated away from /login; the caller can then click
 * `new-workspace` or otherwise continue.
 */
export async function signUp(
  page: Page,
  who: { email: string; password: string; displayName: string },
): Promise<void> {
  await page.goto('/');
  await page.getByTestId('switch-mode').click();
  await page.getByTestId('name').fill(who.displayName);
  await page.getByTestId('email').fill(who.email);
  await page.getByTestId('password').fill(who.password);
  await page.getByTestId('submit').click();
  // The dashboard renders the "New workspace" button — waiting for it doubles
  // as the "signup succeeded" assertion.
  await page.getByTestId('new-workspace').waitFor();
}

/**
 * Type into the visible CodeMirror surface.
 *
 * CodeMirror is contenteditable; `fill` is unreliable, so we click into the
 * content and use raw keyboard input, which routes through the editor's own
 * input handler exactly like a human keystroke.
 */
export async function typeIntoEditor(page: Page, text: string): Promise<void> {
  const content = page.locator('[data-testid="ws-editor"] .cm-content');
  await content.click();
  await page.keyboard.type(text, { delay: 5 });
}

/** The current visible text of the editor. */
export async function editorText(page: Page): Promise<string> {
  return await page
    .locator('[data-testid="ws-editor"] .cm-content')
    .innerText()
    // CodeMirror wraps each line in a div; innerText collapses them with \n,
    // which is what the CRDT itself sees, so tests can compare directly.
    .then((s) => s.replace(/​/g, ''));
}
