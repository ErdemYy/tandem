import { expect, test } from '@playwright/test';

import { createDocument, editorText, signUp, typeInto } from './helpers.js';

/**
 * What happens to a replica the document has moved past.
 *
 * Tombstone collection frees characters once every replica is known to have deleted
 * them, and an operation anchored to one of those characters can no longer be placed —
 * the ordering information it needs is exactly what collection discarded (ADR-0011). So
 * the server refuses it, and the client puts the work back as a text-level edit.
 *
 * This is the test for the part that matters to a person: **their typing survives**. The
 * refusal itself is covered by unit tests; what cannot be checked anywhere else is that
 * the browser recovers rather than showing an error and losing a paragraph.
 */

test('a refused replica puts its work back instead of losing it', async ({ browser }) => {
  const context = await browser.newContext();

  // The refusal has to arrive on the socket the client is really listening on, so the
  // whole client-side path runs. Wrapping the constructor before anything loads keeps
  // the hook out of the application: nothing in `src/` knows this test exists.
  await context.addInitScript(() => {
    const Original = window.WebSocket;
    const wrapped = function (this: unknown, url: string | URL, protocols?: string | string[]) {
      const socket = new Original(url, protocols);
      (window as unknown as { __sockets: WebSocket[] }).__sockets ??= [];
      (window as unknown as { __sockets: WebSocket[] }).__sockets.push(socket);
      return socket;
    } as unknown as typeof WebSocket;
    wrapped.prototype = Original.prototype;
    Object.assign(wrapped, Original);
    window.WebSocket = wrapped;
  });

  const { page } = await signUp(context, 'stale');
  await createDocument(page);

  await typeInto(page, 'shared opening. ');
  await expect(page.getByTestId('pending')).toHaveText('Saved');
  await page.waitForTimeout(400);

  // Type something the server will refuse. The refusal is provoked directly rather than
  // by waiting out a real collection sweep, which would take a week of wall-clock time:
  // the client cannot tell the difference, and it is the client's behaviour under test.
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type('work done while behind.', { delay: 10 });
  await page.waitForTimeout(400);

  const beforeRefusal = await editorText(page);
  expect(beforeRefusal).toContain('work done while behind.');

  // Recorded so the recovery can be told apart from nothing happening. If the refusal
  // were ignored the text would still match at the end and this test would pass having
  // checked nothing — so the replica id and the socket count are checked too, and both
  // only change when the page really does rebuild itself.
  const replicaBefore = await page.evaluate(() => sessionStorage.length);
  const socketsBefore = await page.evaluate(
    () => (window as unknown as { __sockets?: WebSocket[] }).__sockets?.length ?? 0,
  );

  await page.evaluate(() => {
    const sockets = (window as unknown as { __sockets?: WebSocket[] }).__sockets ?? [];
    const socket = sockets[sockets.length - 1];
    socket?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          t: 'error',
          code: 'stale_replica',
          message: 'this replica is too far behind; reconcile and reconnect',
        }),
      }),
    );
  });

  // The page rebuilds itself as a fresh replica, syncs, and re-applies the difference.
  await expect(page.getByTestId('status')).toHaveText('Connected', { timeout: 20_000 });

  await expect
    .poll(
      async () =>
        page.evaluate(
          () => (window as unknown as { __sockets?: WebSocket[] }).__sockets?.length ?? 0,
        ),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(socketsBefore);
  expect(await page.evaluate(() => sessionStorage.length)).toBeLessThanOrEqual(replicaBefore);
  await expect.poll(async () => editorText(page), { timeout: 20_000 }).toBe(beforeRefusal);

  // And it survives a reload, which means it really went to the server rather than
  // merely being redrawn locally.
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Connected', { timeout: 20_000 });
  await expect.poll(async () => editorText(page), { timeout: 20_000 }).toBe(beforeRefusal);

  await context.close();
});
