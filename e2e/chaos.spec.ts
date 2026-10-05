import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { test, expect, type BrowserContext, type Page } from '@playwright/test';

import { editorText, freshUser, signUp, typeIntoEditor } from './fixtures.js';

/**
 * Cluster failover under live traffic.
 *
 * chaos.sh arranges an outage but relies on a human typing in two browsers to
 * prove convergence — left idle it reports nothing, because an idle cluster has
 * no ops to lose. This test is the automated version: it keeps two replicas
 * editing the same file, kills a server instance mid-stream, keeps typing, brings
 * the instance back, and asserts both replicas converge to a text that contains
 * every character typed through the outage.
 *
 * Only meaningful against the three-instance compose stack, where Caddy can move
 * a dropped client to a surviving instance and the cluster bus plus anti-entropy
 * are what carry the two replicas back together. Against the single-process dev
 * server there is nothing to fail over to — killing it just ends the test — so
 * the whole describe is skipped unless E2E_BASE_URL points at the stack.
 */

const BASE_URL = process.env.E2E_BASE_URL;
// Only the compose stack has instances to kill. The dev server is one process.
const CLUSTER = BASE_URL !== undefined && /localhost(?::80)?\/?$|127\.0\.0\.1/.test(BASE_URL);

const COMPOSE = (() => {
  // deploy/compose.yml sits one level up from this e2e/ directory.
  const here = fileURLToPath(new URL('.', import.meta.url));
  return `docker compose -f "${here}../deploy/compose.yml"`;
})();

function compose(args: string): void {
  execSync(`${COMPOSE} ${args}`, { stdio: 'pipe' });
}

/**
 * The editor's document text with peer cursors stripped.
 *
 * `editorText` reads `.cm-content` innerText, which includes the `.peer-caret`
 * widgets CodeMirror injects for other replicas — their name pill and initials
 * land in the text. That is fine for `toContain`, but a convergence check needs
 * the two replicas' *document* text to be identical, and each one renders the
 * other's cursor, so their innerText never matches. Clone the content, drop the
 * caret widgets, and join the line divs the way innerText would.
 */
async function docText(page: Page): Promise<string> {
  return page.locator('[data-testid="ws-editor"] .cm-content').evaluate((content) => {
    const clone = content.cloneNode(true) as HTMLElement;
    for (const caret of clone.querySelectorAll('.peer-caret')) caret.remove();
    return Array.from(clone.querySelectorAll('.cm-line'))
      .map((line) => line.textContent ?? '')
      .join('\n');
  });
}

/**
 * One instant Prometheus scalar, or null if nothing has been scraped yet. Prometheus
 * is published on 127.0.0.1:9090 by deploy/compose.yml; only reachable because the
 * CLUSTER gate restricts this file to the local stack.
 */
async function promScalar(query: string): Promise<number | null> {
  const url = `http://127.0.0.1:9090/api/v1/query?query=${encodeURIComponent(query)}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { result?: { value?: [number, string] }[] } };
    const first = body.data?.result?.[0]?.value?.[1];
    return first === undefined ? null : Number(first);
  } catch {
    return null;
  }
}

/**
 * Block until all three instances are up and bused. Each chaos test kills or stops
 * part of the stack and restores it; without a barrier the next test can start on a
 * still-recovering cluster — a server mid-restart, the bus not yet reconnected — and
 * fail on a slow convergence that is the leftover, not a real regression. Playwright
 * runs these serially (workers: 1), so one settled check between them is enough.
 */
async function waitForClusterHealth(timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const bus = await promScalar('sum(tandem_bus_connected)');
    if (bus === 3) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('cluster did not return to full health (sum(bus_connected) === 3) in time');
}

test.describe('chaos: cluster failover under live traffic', () => {
  test.skip(!CLUSTER, 'needs the three-instance compose stack (set E2E_BASE_URL=http://localhost)');

  // The outage window plus reconnect/anti-entropy settle is slow; give it room.
  test.setTimeout(150_000);

  // Never start a chaos test on a stack the previous one left recovering.
  test.beforeEach(async () => {
    await waitForClusterHealth();
  });

  test('kill a server instance mid-edit; both replicas converge with no lost text', async ({
    browser,
  }) => {
    const context: BrowserContext = await browser.newContext();
    const a: Page = await context.newPage();
    const b: Page = await context.newPage();

    // The instance we sacrifice. server-2 by convention; restored in finally so a
    // failed assertion never leaves the stack a man down for the next test.
    const victim = 'server-2';
    let victimDown = false;

    try {
      const who = freshUser('chaos');
      await signUp(a, who);

      await a.getByTestId('new-workspace').click();
      await expect(a.getByTestId('workspace-title')).toBeVisible();
      const workspaceUrl = a.url();

      await a.getByTestId('explorer-new').click();
      await a.getByTestId('explorer-new-input').fill('/chaos.txt');
      await a.getByTestId('explorer-new-input').press('Enter');
      await expect(a.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

      // Second replica joins the same workspace.
      await b.goto(workspaceUrl);
      await expect(b.getByTestId('workspace-title')).toBeVisible();
      const bFile = b.locator('.ws-explorer-row button', { hasText: 'chaos.txt' });
      await expect(bFile).toBeVisible();
      await bFile.click();
      await expect(b.locator('[data-testid="ws-editor"] .cm-content')).toBeVisible();

      // Baseline edit from A, seen by B — proves the two are wired before chaos.
      await typeIntoEditor(a, 'before-');
      await expect.poll(() => editorText(b), { timeout: 10_000 }).toContain('before-');

      // ─── pull an instance out from under live traffic ───
      compose(`kill -s SIGKILL ${victim}`);
      victimDown = true;

      // Keep both replicas writing while one instance is gone. Whichever client was
      // pinned to the victim reconnects through Caddy to a survivor; the other keeps
      // going untouched. Neither edit may be lost.
      await typeIntoEditor(a, 'A-during-');
      await typeIntoEditor(b, 'B-during-');

      // ─── restore the instance ───
      compose(`start ${victim}`);
      victimDown = false;

      // After reconnect, the bus and anti-entropy carry both sides together. Assert
      // on both replicas, not just one: convergence means identical final text.
      // Use docText (peer cursors stripped) so a colleague's name pill never counts
      // as document content.
      for (const page of [a, b]) {
        await expect.poll(() => docText(page), { timeout: 30_000 }).toContain('A-during-');
        await expect.poll(() => docText(page), { timeout: 30_000 }).toContain('B-during-');
        await expect.poll(() => docText(page), { timeout: 30_000 }).toContain('before-');
      }

      // Identical, not merely each-contains: the CRDT must agree on order too.
      const finalA = await docText(a);
      const finalB = await docText(b);
      expect(finalA).toBe(finalB);
    } finally {
      if (victimDown) {
        try {
          compose(`start ${victim}`);
        } catch {
          // Best effort — a later `docker compose up` will reconcile it.
        }
      }
      await context.close();
    }
  });

  // A redis-outage scenario belongs here too — stop the bus, type on both replicas,
  // restart it, and assert they reconverge via anti-entropy. It is intentionally not
  // added yet: writing it surfaced a separate, intermittent correctness bug where a
  // replica loses its *own* already-acked edit after the bus reconnects and repair
  // runs (symptom: page A ends up with the peer's "B-deaf-" but not its own
  // "A-deaf-", even though its status bar read "Saved" before the restart). That is a
  // resync/repair defect, not a test artifact, and deserves its own investigation
  // before a test is pinned to the behaviour. The manual `deploy/chaos.sh
  // redis-outage` covers the scenario in the meantime.
});
