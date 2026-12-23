// The fleet pill and chip say how old a daemon-wide pause is, and when it is not saved (card b4256302).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/daemon";

test.afterEach(async ({ loomDaemon }) => {
  // Pause is daemon-global: leave the shared daemon running for later specs.
  await fetch(`${loomDaemon.baseURL}/api/orchestration/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
});

test("a pause shows since when, on the pill and the chip", async ({ page, loomDaemon }) => {
  await page.goto(loomDaemon.baseURL + "/home");
  const bar = page.getByTestId("atlas-fleet-controls-bar");
  const pill = bar.getByTestId("fleet-orch-pill");
  await expect(pill).toHaveText("orchestration: running");
  await bar.getByTestId("fleet-pause").click();
  await expect(pill).toHaveText(/^orchestration: paused since \S.*\d{2}:\d{2}/);
  await expect(page.getByTestId("atlas-orch-chip")).toHaveAttribute("title", /PAUSED daemon-wide since .*\d{2}:\d{2}/);
});

test("a pause state that could not be saved is named", async ({ page, loomDaemon }) => {
  // The daemon cannot be made to fail a write from here, so the REST seed is rewritten and the socket is cut.
  await page.routeWebSocket(/\/ws\/fleet/, (ws) => ws.close());
  await page.route("**/api/orchestration/status", (route) => route.fulfill({
    json: { pausedScopes: ["global"], schedulerEnabled: false, pauses: [{ scope: "global", since: null }], unsaved: true },
  }));
  await page.goto(loomDaemon.baseURL + "/home");
  await expect(page.getByTestId("atlas-fleet-controls-bar").getByTestId("fleet-orch-pill")).toHaveText("orchestration: paused · not saved");
});

const seed = async (page: Page, baseURL: string, body: unknown) => {
  await page.routeWebSocket(/\/ws\/fleet/, (ws) => ws.close());
  await page.route("**/api/orchestration/status", (route) => route.fulfill({ json: body as object }));
  await page.goto(baseURL + "/home");
};

test("an unreadable stored pause is named on the pill and the chip", async ({ page, loomDaemon }) => {
  await seed(page, loomDaemon.baseURL, { pausedScopes: ["global"], schedulerEnabled: false, pauses: [{ scope: "global", since: null, unreadable: true }], unsaved: false });
  await expect(page.getByTestId("atlas-fleet-controls-bar").getByTestId("fleet-orch-pill")).toHaveText("orchestration: paused · saved state was unreadable");
  await expect(page.getByTestId("atlas-orch-chip")).toHaveAttribute("title", /saved state was unreadable/);
});

for (const [managers, words] of [[1, "1 manager paused"], [2, "2 managers paused"]] as const) {
  test(`${words} without a global pause is named`, async ({ page, loomDaemon }) => {
    const pauses = Array.from({ length: managers }, (_, i) => ({ scope: `m${i}`, since: null }));
    await seed(page, loomDaemon.baseURL, { pausedScopes: pauses.map((p) => p.scope), schedulerEnabled: false, pauses, unsaved: false });
    await expect(page.getByTestId("atlas-fleet-controls-bar").getByTestId("fleet-orch-pill")).toHaveText(`orchestration: running · ${words}`);
    await expect(page.getByTestId("atlas-orch-chip")).toHaveAttribute("title", new RegExp(words));
  });
}
