import type { Route } from "@playwright/test";
import { expect, test, type Page } from "./fixtures/daemon";

// Card 3a21b728 — the session page's "Not sending: Context full" readout offers a human recycle, but only
// for a manager or Platform Lead. The harness seeds canned, hook-less ptys and refuses any claude spawn, so
// a session can't REALLY exhaust its context here: the legs rewrite ONLY the `drainBlock` field of the real
// /queue response (as session-drain-block.spec.ts does) and route-fulfil the recycle POST. Everything the
// page does with those answers is the real code. The route itself (refusals, halted result, fixed handoff)
// is covered by packages/daemon/test/human-recycle-exhausted-rest.mjs.

async function forceContextExhausted(page: Page, sessionId: string) {
  await page.route(`**/api/sessions/${sessionId}/queue`, async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { pending: unknown[] };
    await route.fulfill({ response: res, json: { ...body, drainBlock: { reason: "context-exhausted" } } });
  });
}

// Card 5b26d672: the session ROW's own `contextExhaustedAt` (what the daemon stamps on a real exhaustion),
// independent of the queue. Rewrites only that one field of the real /api/sessions answer for this session.
async function forceExhaustedRow(page: Page, sessionId: string) {
  await page.route("**/api/sessions", async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const rows = (await res.json()) as Array<{ id: string }>;
    await route.fulfill({
      response: res,
      json: rows.map((r) => (r.id === sessionId ? { ...r, contextExhaustedAt: new Date().toISOString() } : r)),
    });
  });
}

async function seedEmptyQueue(loomDaemon: Parameters<Parameters<typeof test>[2]>[0]["loomDaemon"], role: "manager" | "worker" | "plain") {
  return loomDaemon.seedLiveSession({
    role, agentName: `ExhEmpty-${role}`, id: `e2e-exh-empty-${role}-${Date.now()}`,
    ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready\r\n",
  });
}

async function seedWithHeldMessage(loomDaemon: Parameters<Parameters<typeof test>[2]>[0]["loomDaemon"], role: "manager" | "worker" | "plain") {
  const s = await loomDaemon.seedLiveSession({
    role, agentName: `Exh-${role}`, id: `e2e-exh-${role}-${Date.now()}`,
    ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready\r\n",
  });
  await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "first turn (delivers)", source: "human", kind: "agent" });
  const held = await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "a held queued turn", source: "human", kind: "agent" });
  expect(held.delivered, "fixture precondition: the second enqueue must be HELD").toBe(false);
  return s;
}

test.describe("session page: recycling a context-exhausted session (card 3a21b728)", () => {
  test("a manager gets a confirm-gated recycle, and a halted handoff is shown with its failed steps", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await seedWithHeldMessage(loomDaemon, "manager");
    await forceContextExhausted(page, s.sessionId);
    const posts: string[] = [];
    await page.route(`**/api/sessions/${s.sessionId}/recycle`, async (route) => {
      posts.push(route.request().method());
      await route.fulfill({ json: { sessionId: s.sessionId, session: { id: "fresh" }, halted: true, failedSteps: ["workers", "pendingQueueCarry"] } });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);

    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "context-exhausted", { timeout: 15_000 });
    await expect(page.getByTestId("queue-drain-block-label")).toHaveText("Not sending: Context full.");
    // Confirm-gated: the first click only asks, and nothing is sent until the confirm.
    await readout.getByTestId("recycle-exhausted-start").click();
    expect(posts).toEqual([]);
    await readout.getByTestId("recycle-exhausted-go").click();
    expect(posts).toEqual(["POST"]);
    // A halt is visible in the page, naming what did not transfer, never only in the 200 body.
    const halted = page.getByTestId("recycle-exhausted-halted");
    await expect(halted).toBeVisible();
    await expect(halted).toContainText("workers, pendingQueueCarry");
  });

  test("a refused recycle shows its reason and offers the button again", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await seedWithHeldMessage(loomDaemon, "manager");
    await forceContextExhausted(page, s.sessionId);
    await page.route(`**/api/sessions/${s.sessionId}/recycle`, (route) =>
      route.fulfill({ status: 409, json: { error: "cannot recycle: barred project" } }));
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await page.getByTestId("recycle-exhausted-start").click();
    await page.getByTestId("recycle-exhausted-go").click();
    await expect(page.getByTestId("recycle-exhausted-error")).toContainText("cannot recycle: barred project");
    await expect(page.getByTestId("recycle-exhausted-go")).toBeVisible();
  });

  test("a worker and a plain session get NO recycle button, and are told the real next step", async ({ page, loomDaemon }) => {
    test.setTimeout(150_000);
    const worker = await seedWithHeldMessage(loomDaemon, "worker");
    await forceContextExhausted(page, worker.sessionId);
    await page.goto(`${loomDaemon.baseURL}/session/${worker.sessionId}`);
    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "context-exhausted", { timeout: 15_000 });
    await expect(readout).toContainText("Its manager recycles it.");
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(0);

    const plain = await seedWithHeldMessage(loomDaemon, "plain");
    await forceContextExhausted(page, plain.sessionId);
    await page.goto(`${loomDaemon.baseURL}/session/${plain.sessionId}`);
    await expect(readout).toHaveAttribute("data-reason", "context-exhausted", { timeout: 15_000 });
    await expect(readout).toContainText("Spawn +");
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(0);
  });

  test("an exhausted manager with an EMPTY queue still gets the recycle control (card 5b26d672)", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await seedEmptyQueue(loomDaemon, "manager");
    await forceExhaustedRow(page, s.sessionId);
    const posts: string[] = [];
    await page.route(`**/api/sessions/${s.sessionId}/recycle`, async (route) => {
      posts.push(route.request().method());
      await route.fulfill({ json: { sessionId: s.sessionId, session: { id: "fresh" }, halted: false, failedSteps: [] } });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.getByTestId("context-exhausted-notice")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("queue-drain-block")).toHaveCount(0);
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(1);
    await page.getByTestId("recycle-exhausted-start").click();
    expect(posts).toEqual([]);
    await page.getByTestId("recycle-exhausted-go").click();
    await expect(page.getByTestId("recycle-exhausted-done")).toBeVisible();
    expect(posts).toEqual(["POST"]);
  });

  test("with a NON-empty queue there is exactly ONE recycle control, owned by the page notice", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await seedWithHeldMessage(loomDaemon, "manager");
    await forceContextExhausted(page, s.sessionId);
    await forceExhaustedRow(page, s.sessionId);
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.getByTestId("queue-drain-block")).toHaveAttribute("data-reason", "context-exhausted", { timeout: 15_000 });
    await expect(page.getByTestId("context-exhausted-notice")).toBeVisible();
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(1);
    await expect(page.getByTestId("queue-drain-block").getByTestId("recycle-exhausted-start")).toHaveCount(0);
  });

  test("an exhausted worker and plain session with an empty queue get their text and NO button", async ({ page, loomDaemon }) => {
    test.setTimeout(150_000);
    const worker = await seedEmptyQueue(loomDaemon, "worker");
    await forceExhaustedRow(page, worker.sessionId);
    await page.goto(`${loomDaemon.baseURL}/session/${worker.sessionId}`);
    const notice = page.getByTestId("context-exhausted-notice");
    await expect(notice).toContainText("Its manager recycles it.", { timeout: 15_000 });
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(0);

    const plain = await seedEmptyQueue(loomDaemon, "plain");
    await forceExhaustedRow(page, plain.sessionId);
    await page.goto(`${loomDaemon.baseURL}/session/${plain.sessionId}`);
    await expect(notice).toContainText("Spawn +", { timeout: 15_000 });
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(0);
  });

  test("a manager that is not context-exhausted shows no recycle control", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await seedWithHeldMessage(loomDaemon, "manager");
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.getByTestId("queue-drain-block")).toHaveAttribute("data-reason", "busy", { timeout: 15_000 });
    await expect(page.getByTestId("recycle-exhausted-start")).toHaveCount(0);
  });
});
