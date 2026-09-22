import { execFileSync } from 'node:child_process';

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
 * The failures the cluster design claims to survive.
 *
 * These only mean anything against the compose stack, because a single dev server has
 * neither a bus to lose nor a sibling to fall back on — so the suite skips them unless
 * `E2E_BASE_URL` points at a deployed stack. They are slow and they take instances down,
 * so they run serially and never beside another test.
 */

const deployed = process.env.E2E_BASE_URL !== undefined;
const INSTANCES = ['server-1', 'server-2', 'server-3'] as const;

test.describe.configure({ mode: 'serial' });
test.skip(!deployed, 'needs the compose stack; set E2E_BASE_URL');

// Every instance healthy before anything is taken away. Without this the suite can start
// against a stack that is still coming up — after a rebuild, say — and then report a
// failure about convergence when the real story was that it never had three instances to
// begin with. It cost one confusing red run to learn.
test.beforeEach(async () => {
  await allHealthy();
});

function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', '-f', 'deploy/compose.yml', ...args], {
    encoding: 'utf8',
  });
}

/**
 * Waits until every server instance reports healthy again.
 *
 * Named explicitly rather than counted across the whole stack: Postgres and Redis report
 * healthy too, so a count would be satisfied while the instance that was just killed is
 * still starting, and the test would go on to assert against a cluster of two.
 */
async function allHealthy(): Promise<void> {
  await expect
    .poll(
      () =>
        compose('ps', ...INSTANCES, '--format', '{{.Service}}={{.Health}}')
          .split(/\r?\n/)
          .filter((line) => /=healthy$/.test(line.trim())).length,
      { timeout: 180_000, intervals: [2_000] },
    )
    .toBe(INSTANCES.length);
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.type(text, { delay: 10 });
}

/** Both clients agree, and neither lost anything either of them typed. */
async function convergesOn(pages: readonly Page[], fragments: readonly string[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const texts = await Promise.all(pages.map(async (page) => editorText(page)));
        const [first] = texts;
        if (first === undefined || !texts.every((text) => text === first)) return null;
        return fragments.every((fragment) => first.includes(fragment)) ? first : null;
      },
      { timeout: 120_000, intervals: [1_000] },
    )
    .not.toBeNull();
}

test('killing every instance in turn costs no edits', async ({ browser }) => {
  test.setTimeout(400_000);
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'chaos-kill-owner');
  const guest = await signUp(guestContext, 'chaos-kill-guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'start.');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('start.');

  // Each instance is killed outright rather than asked to stop, so no client gets a
  // close frame and every one of them has to notice for itself. Going through all three
  // is what makes the test deterministic: whichever instances these two sockets landed
  // on, both were dropped.
  const fragments = ['start.'];
  for (const [index, instance] of INSTANCES.entries()) {
    compose('kill', '-s', 'SIGKILL', instance);
    const owned = ` owner-${String(index)}.`;
    const guested = ` guest-${String(index)}.`;
    await typeAtEnd(owner.page, owned);
    await typeAtEnd(guest.page, guested);
    fragments.push(owned.trim(), guested.trim());
    compose('up', '-d', instance);
    await allHealthy();
  }

  await expect(owner.page.getByTestId('status')).toHaveText('Connected', { timeout: 120_000 });
  await expect(guest.page.getByTestId('status')).toHaveText('Connected', { timeout: 120_000 });
  await convergesOn([owner.page, guest.page], fragments);

  // And a fresh load agrees, so the text survived in Postgres and not just in memory.
  await openDocument(owner.page, docId);
  await convergesOn([owner.page], fragments);

  await ownerContext.close();
  await guestContext.close();
});

test('a Redis outage is repaired by anti-entropy', async ({ browser }) => {
  test.setTimeout(400_000);
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  const owner = await signUp(ownerContext, 'chaos-redis-owner');
  const guest = await signUp(guestContext, 'chaos-redis-guest');

  const docId = await createDocument(owner.page);
  await typeInto(owner.page, 'start.');
  await shareWith(owner.page, guest.email, 'editor');
  await openDocument(guest.page, docId);
  await expect.poll(async () => editorText(guest.page)).toBe('start.');

  // Everything published while Redis is down is lost for good — pub/sub is at-most-once
  // and nothing replays it. What closes the gap is each room re-reading the operation
  // log, which is only sound because counter order is commit order. See ADR-0007.
  compose('stop', 'redis');
  try {
    await typeAtEnd(owner.page, ' owner-deaf.');
    await typeAtEnd(guest.page, ' guest-deaf.');
  } finally {
    compose('up', '-d', 'redis');
  }
  await allHealthy();

  await convergesOn([owner.page, guest.page], ['start.', 'owner-deaf.', 'guest-deaf.']);

  await ownerContext.close();
  await guestContext.close();
});
