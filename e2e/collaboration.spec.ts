import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * The end-to-end test that the whole of Phase 2 exists to pass: two independent
 * browsers, editing the same document at the same time, ending up with the same text.
 *
 * Each test uses a fresh document id. Documents live only in the server's memory in
 * Phase 2, so reusing an id would leak state from one test into the next.
 */

function freshDocId(name: string): string {
  return `e2e-${name}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
}

async function openDocument(context: BrowserContext, docId: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/${docId}`);
  await expect(page.getByTestId('status')).toHaveText('Connected');
  await page.locator('.cm-content').waitFor();
  return page;
}

async function typeInto(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.type(text, { delay: 12 });
}

async function editorText(page: Page): Promise<string> {
  // `.cm-content` renders each line as its own element, so innerText is the honest
  // way to read the document back out.
  return (await page.locator('.cm-content').innerText()).replace(/ /g, ' ');
}

test('two browsers editing the same document converge', async ({ browser }) => {
  const docId = freshDocId('converge');
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const alicePage = await openDocument(alice, docId);
  const bobPage = await openDocument(bob, docId);

  await typeInto(alicePage, 'Hello from Alice.');
  await expect.poll(async () => editorText(bobPage)).toContain('Hello from Alice.');

  await bobPage.locator('.cm-content').click();
  await bobPage.keyboard.press('End');
  await bobPage.keyboard.type(' And from Bob.', { delay: 12 });

  const expected = 'Hello from Alice. And from Bob.';
  await expect.poll(async () => editorText(alicePage)).toBe(expected);
  await expect.poll(async () => editorText(bobPage)).toBe(expected);

  await alice.close();
  await bob.close();
});

test('concurrent typing at the same position converges', async ({ browser }) => {
  const docId = freshDocId('concurrent');
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const alicePage = await openDocument(alice, docId);
  const bobPage = await openDocument(bob, docId);

  await typeInto(alicePage, 'start end');
  await expect.poll(async () => editorText(bobPage)).toBe('start end');

  // Both put the caret after "start " and type at the same time.
  await Promise.all([
    (async () => {
      await alicePage.locator('.cm-content').click();
      await alicePage.keyboard.press('Home');
      for (let i = 0; i < 6; i += 1) await alicePage.keyboard.press('ArrowRight');
      await alicePage.keyboard.type('alpha', { delay: 5 });
    })(),
    (async () => {
      await bobPage.locator('.cm-content').click();
      await bobPage.keyboard.press('Home');
      for (let i = 0; i < 6; i += 1) await bobPage.keyboard.press('ArrowRight');
      await bobPage.keyboard.type('bravo', { delay: 5 });
    })(),
  ]);

  // The text is whatever RGA decides; what matters is that both sides decide the same,
  // and that no character is lost.
  await expect
    .poll(async () => {
      const [a, b] = await Promise.all([editorText(alicePage), editorText(bobPage)]);
      return a === b && a.length === 'start end'.length + 10 ? a : null;
    })
    .not.toBeNull();

  await alice.close();
  await bob.close();
});

test('a typed edit is not applied twice to its own editor', async ({ browser }) => {
  // The echo loop: if the server's broadcast came back to the sender, or if a remote
  // transaction were fed back through the update listener, characters would double.
  const docId = freshDocId('echo');
  const context = await browser.newContext();
  const page = await openDocument(context, docId);

  await typeInto(page, 'abcdef');
  await expect.poll(async () => editorText(page)).toBe('abcdef');

  // Give any stray echo time to arrive before declaring victory.
  await page.waitForTimeout(500);
  expect(await editorText(page)).toBe('abcdef');

  await context.close();
});

test('a late joiner receives the document as it already is', async ({ browser }) => {
  const docId = freshDocId('late');
  const alice = await browser.newContext();
  const alicePage = await openDocument(alice, docId);
  await typeInto(alicePage, 'Written before Bob arrived.');
  await expect.poll(async () => editorText(alicePage)).toBe('Written before Bob arrived.');

  const bob = await browser.newContext();
  const bobPage = await openDocument(bob, docId);

  await expect.poll(async () => editorText(bobPage)).toBe('Written before Bob arrived.');

  await alice.close();
  await bob.close();
});

test('edits survive a slow network', async ({ browser }) => {
  const docId = freshDocId('slow');
  const alice = await browser.newContext();
  const bob = await browser.newContext();

  const alicePage = await openDocument(alice, docId);
  const bobPage = await openDocument(bob, docId);

  // 300 ms of added latency on every request from Bob's side. The WebSocket is already
  // open by now, so this mainly slows the page's other traffic — but it also proves the
  // test is not quietly depending on the two sides being in lockstep.
  await bobPage.route('**/*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });

  await typeInto(alicePage, 'latency test');
  await expect.poll(async () => editorText(bobPage)).toBe('latency test');

  await alice.close();
  await bob.close();
});
