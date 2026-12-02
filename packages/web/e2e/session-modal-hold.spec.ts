import type { Route } from "@playwright/test";
import { expect, test, type Page } from "./fixtures/daemon";

// Card 91d182c6 — the session page's "Deliveries paused" notice + Resume control. The e2e daemon cannot
// hold a session for real: a mid-session modal hold needs a past-SessionStart claude pty showing a modal,
// and this harness only seeds canned, hook-less ptys (and refuses any claude spawn). So the HOLD itself is
// injected on the wire (the `modalHold` field of GET /api/sessions, for this one seeded session) and the
// release route is answered here; everything the page does with them is the real code. The daemon side —
// the field's projection and its live /ws/fleet push — is covered by packages/daemon/test/
// ws-fleet-session-feed.mjs and claude-mid-session-modal-service.mjs.

const HOLD = { since: "2026-12-02T22:00:00.000Z", signature: "unknown-modal" };

/** Serve GET /api/sessions from the real daemon, with `modalHold` set on `sessionId` while `isHeld()`. */
async function injectHold(page: Page, sessionId: string, isHeld: () => boolean) {
  await page.route(/\/api\/sessions(\?.*)?$/, async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const rows = (await res.json()) as { id: string; modalHold?: unknown }[];
    await route.fulfill({ response: res, json: rows.map((r) => (r.id === sessionId ? { ...r, modalHold: isHeld() ? HOLD : null } : r)) });
  });
}

test.describe("session page: Resume deliveries (card 91d182c6)", () => {
  test("shown while held, hidden when not; a still-on-screen refusal arms a confirm that forces", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await loomDaemon.seedLiveSession({
      role: "worker", agentName: "HoldWkr", id: `e2e-hold-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "held worker\r\n",
    });
    const plain = await loomDaemon.seedLiveSession({
      project: s.project, role: "plain", agentName: "NotHeld", id: `e2e-nohold-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "not held\r\n",
    });

    let held = true;
    const releaseBodies: unknown[] = [];
    await injectHold(page, s.sessionId, () => held);
    await page.route(`**/api/sessions/${s.sessionId}/modal-hold/release`, async (route) => {
      const body = route.request().postDataJSON() as { force?: boolean } | null;
      releaseBodies.push(body);
      if (body?.force !== true) {
        await route.fulfill({ status: 409, json: { error: "the prompt still seems to be on screen; resume anyway only if you have resolved it", stillOnScreen: true } });
        return;
      }
      held = false;
      await route.fulfill({ json: { released: true, held: true, candidate: true } });
    });

    // Not held: no notice on a session that carries no hold (the contrast case for the held one below).
    await page.goto(`${loomDaemon.baseURL}/session/${plain.sessionId}`);
    await expect(page.getByTestId("session-node")).toBeVisible();
    await expect(page.getByTestId("modal-hold-notice")).toHaveCount(0);

    // Held: the notice names why and since when, and offers the control.
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    const notice = page.getByTestId("modal-hold-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Deliveries paused");
    await expect(page.getByTestId("modal-hold-signature")).toHaveText("unknown-modal");
    await expect(page.getByTestId("modal-hold-since")).toHaveAttribute("datetime", HOLD.since);
    const button = page.getByTestId("resume-deliveries");
    await expect(button).toHaveText("Resume deliveries");

    // First click: a plain release, soft-refused because the prompt is still on screen → the confirm arms.
    await button.click();
    await expect(button).toHaveAttribute("data-state", "confirm");
    await expect(button).toHaveText("Prompt still on screen — resume anyway?");
    expect(releaseBodies).toEqual([null]);

    // Second click inside the confirm window forces; the refetch then carries no hold and the notice goes.
    await button.click();
    await expect(notice).toHaveCount(0);
    expect(releaseBodies).toEqual([null, { force: true }]);
  });
});
