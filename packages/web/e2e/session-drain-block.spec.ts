import type { Route } from "@playwright/test";
import { expect, test, type Page } from "./fixtures/daemon";

// Card c0990900 — the session page's queue strip says why its queued messages are not sending.
//
// The first leg is fully REAL: two human enqueues on a seeded live session, the first delivers (arming
// busy) and the second is held, so the real daemon's GET /api/sessions/:id/queue names `busy`.
// The other states (a raw-terminal draft, a rate-limit park) cannot be produced by this harness: it seeds
// canned, hook-less ptys and refuses any claude spawn. So those legs rewrite ONLY the `drainBlock` field of
// the real /queue response; everything the page does with it is the real code. The daemon side (each gate,
// the projections, the live push) is covered by packages/daemon/test/session-drain-block.mjs and
// ws-fleet-session-feed.mjs.

/** Serve GET /api/sessions/:id/queue from the real daemon, with `drainBlock` replaced while `override()` is non-undefined. */
async function overrideDrainBlock(page: Page, sessionId: string, override: () => { reason: string } | null | undefined) {
  await page.route(`**/api/sessions/${sessionId}/queue`, async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { pending: unknown[]; drainBlock?: unknown };
    const o = override();
    await route.fulfill({ response: res, json: o === undefined ? body : { ...body, drainBlock: o } });
  });
}

test.describe("session page: why the queue isn't sending (card c0990900)", () => {
  test("names the real busy gate, a raw draft, and a rate-limit park whose Clear / retry works", async ({ page, loomDaemon }) => {
    test.setTimeout(150_000);
    const s = await loomDaemon.seedLiveSession({
      role: "worker", agentName: "DrainWkr", id: `e2e-drain-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready\r\n",
    });
    await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "first turn (delivers)", source: "human", kind: "agent" });
    const held = await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "a held queued turn", source: "human", kind: "agent" });
    expect(held.delivered, "fixture precondition: the second enqueue must be HELD").toBe(false);

    let override: { reason: string } | null | undefined = undefined;
    await overrideDrainBlock(page, s.sessionId, () => override);
    const clearCalls: string[] = [];
    await page.route(`**/api/sessions/${s.sessionId}/rate-limit/clear`, async (route) => {
      clearCalls.push(route.request().method());
      override = undefined; // the park is over: the next poll serves the daemon's own answer again
      await route.fulfill({ json: { id: s.sessionId } });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.getByTestId("queue-ledger-bar")).toBeVisible();

    // REAL: the daemon itself names the gate (busy: the first turn is in flight).
    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "busy");
    await expect(page.getByTestId("queue-drain-block-label")).toHaveText("Not sending: Mid-turn.");
    await expect(readout).toContainText("Sends when the current turn ends.");
    await expect(page.getByTestId("clear-rate-limit")).toHaveCount(0);

    // The human's own raw draft: named as theirs; its only control is the confirm-gated discard (card a33bdfc0).
    override = { reason: "human-draft" };
    await expect(readout).toHaveAttribute("data-reason", "human-draft", { timeout: 10_000 });
    await expect(readout).toContainText("You have unsent text in the terminal.");
    await expect(readout.getByRole("button")).toHaveCount(1);
    await expect(readout.getByTestId("discard-draft-start")).toHaveText("Discard draft…");

    // A rate-limit park: Clear / retry sits right in the strip, and clicking it ends the park.
    override = { reason: "rate-limited" };
    await expect(readout).toHaveAttribute("data-reason", "rate-limited", { timeout: 10_000 });
    await expect(page.getByTestId("queue-drain-block-label")).toHaveText("Not sending: Usage limit.");
    const clear = readout.getByTestId("clear-rate-limit");
    await expect(clear).toHaveText("Clear / retry");
    await clear.click();
    expect(clearCalls).toEqual(["POST"]);
    // The click invalidates the queue poll, so the strip falls back to the daemon's real answer at once.
    await expect(readout).toHaveAttribute("data-reason", "busy", { timeout: 5_000 });
    await expect(page.getByTestId("clear-rate-limit")).toHaveCount(0);

    // Nothing blocking → no readout (the strip itself stays while a message is queued).
    override = null;
    await expect(readout).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId("queue-ledger-bar")).toBeVisible();
  });

  test("a REAL raw-terminal draft holds the queue and is named as the human's own text", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await loomDaemon.seedLiveSession({
      role: "worker", agentName: "DraftWkr", id: `e2e-draft-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready-c0990900\r\n",
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.locator(".xterm-accessibility-tree > div").filter({ hasText: "ready-c0990900" })).toBeVisible();

    // The human types into the raw terminal and does not press Enter: the daemon's composer goes dirty.
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type("half a thought");
    // A message arriving now must be HELD rather than landing on the draft. Poll the enqueue until the
    // daemon has seen the typed bytes (they reach it over the terminal socket, asynchronously).
    let delivered = true;
    await expect.poll(async () => {
      if (!delivered) return false;
      const r = await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "manager direction", source: "system", kind: "agent" });
      delivered = r.delivered;
      return delivered;
    }, { message: "the daemon never held a message behind the typed draft", timeout: 10_000 }).toBe(false);

    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "human-draft", { timeout: 10_000 });
    await expect(page.getByTestId("queue-drain-block-label")).toHaveText("Not sending: Unsent text.");
    await expect(readout).toContainText("You have unsent text in the terminal.");
    // Nothing on the strip discards it without a confirm: its one control only opens the dialog.
    await expect(readout.getByRole("button")).toHaveCount(1);
    await expect(readout.getByTestId("discard-draft-start")).toHaveText("Discard draft…");
  });
});
