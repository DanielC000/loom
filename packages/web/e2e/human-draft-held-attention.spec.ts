import type { Route } from "@playwright/test";
import { expect, test, type Page } from "./fixtures/daemon";

// Card 8eb004fb — a session whose queue has sat behind the human's OWN unsent terminal text for longer than
// HUMAN_DRAFT_ATTENTION_MS raises an attention item that names the hold, how long, how many messages wait and both
// recourses (Ctrl-U in the terminal, or the session page's discard). It never clears anything.
//
// The daemon stamps `drainBlock.since` / `queued` (covered by packages/daemon/test/human-draft-held-visibility.mjs);
// real minutes cannot pass here, so the leg rewrites ONLY the `drainBlock` field of the real /api/sessions response for
// this run's own seeded session. Leg 2 is the NEGATIVE control: the same row with a hold only 1 minute old must NOT
// appear, and it is asserted only after the page has actually received that response.
//
// FIXTURE IDENTITY: the e2e daemon is shared, so every locator is scoped to this run's own session via `data-session-id`.
const PROJECT_KEY = "loom.projectId";

async function pinProject(page: Page, projectId: string) {
  await page.addInitScript(([key, id]) => {
    try { if (localStorage.getItem(key) === null) localStorage.setItem(key, id); } catch { /* storage unavailable */ }
  }, [PROJECT_KEY, projectId] as const);
}

test("an old-enough human-draft hold raises an attention item; a young one does not", async ({ page, loomDaemon }) => {
  test.setTimeout(90_000);
  const s = await loomDaemon.seedLiveSession({ role: "worker", agentName: `DraftHeld${Date.now().toString(36).slice(-4)}`, id: `e2e-held-${Date.now()}` });
  await pinProject(page, s.projectId);

  let heldForMs = 6 * 60_000;
  let responses = 0;
  await page.route("**/api/sessions", async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as Array<Record<string, unknown>>;
    const patched = body.map((row) => row.id === s.sessionId
      ? { ...row, drainBlock: { reason: "human-draft", since: Date.now() - heldForMs, queued: 2 } } : row);
    responses++;
    await route.fulfill({ response: res, json: patched });
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(loomDaemon.baseURL + "/home");
  const row = page.locator(`[data-testid="attention-row"][data-session-id="${s.sessionId}"]`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(row).toHaveAttribute("data-kind", "UNSENT TEXT HOLDING MESSAGES");
  const text = row.getByTestId("attention-row-text");
  await expect(text).toHaveAttribute("title", /2 messages waiting 6 min behind unsent text/);
  await expect(text).toHaveAttribute("title", /Ctrl-U in the terminal/);
  await expect(text).toHaveAttribute("title", /Discard draft on the session page/);
  await expect(text).toHaveAttribute("title", /Nothing is cleared for you/);

  // NEGATIVE control: the same session, the same block, but only 1 minute old.
  heldForMs = 60_000;
  const before = responses;
  await page.reload();
  await expect.poll(() => responses, { message: "the reloaded page never fetched /api/sessions" }).toBeGreaterThan(before);
  // The page has the young-hold response in hand; the readout for the session must not have produced an item.
  await expect(page.getByTestId("atlas-band-needs")).toBeVisible();
  await expect(row).toHaveCount(0);
});
