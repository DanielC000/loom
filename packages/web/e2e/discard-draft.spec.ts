import type { Route } from "@playwright/test";
import { expect, test } from "./fixtures/daemon";

// Card a33bdfc0 — the session page's "Unsent text" readout offers a confirm-gated discard of the human's
// stranded raw-terminal draft, and the confirm shows the draft verbatim.
//
// Leg 1 is fully REAL: the human types into a seeded session's terminal, the daemon holds a queued message
// behind the draft, the dialog reads the draft back from the daemon, "Keep it" leaves it alone, and
// "Discard draft" clears it so the held message drains. Leg 2 route-mocks the two draft routes to reach the
// states this harness cannot type its way into deterministically: a draft the daemon can't read exactly, and a
// draft that changed between the confirm and the click (409). The daemon side of both is covered by
// packages/daemon/test/human-draft-discard.mjs.

test.describe("session page: discard an unsent terminal draft (card a33bdfc0)", () => {
  test("REAL: the confirm shows the typed draft; Keep it keeps it; Discard clears it and the queue drains", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await loomDaemon.seedLiveSession({
      role: "worker", agentName: "DiscardWkr", id: `e2e-discard-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready-a33bdfc0\r\n",
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    await expect(page.locator(".xterm-accessibility-tree > div").filter({ hasText: "ready-a33bdfc0" })).toBeVisible();

    const DRAFT = "a half-finished thought";
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type(DRAFT);
    let delivered = true;
    await expect.poll(async () => {
      if (!delivered) return false;
      const r = await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "held manager direction", source: "system", kind: "agent" });
      delivered = r.delivered;
      return delivered;
    }, { message: "the daemon never held a message behind the typed draft", timeout: 10_000 }).toBe(false);

    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "human-draft", { timeout: 10_000 });
    const start = readout.getByTestId("discard-draft-start");

    // Open → the dialog reads the draft back from the daemon and shows it verbatim.
    await start.click();
    const dialog = page.getByTestId("discard-draft-confirm");
    await expect(dialog).toHaveAttribute("data-state", "exact");
    await expect(dialog.getByTestId("discard-draft-text")).toHaveText(DRAFT);
    await expect(dialog).toContainText(`${DRAFT.length} characters`);
    await expect(dialog.getByTestId("discard-draft-keep")).toBeFocused();

    // Keep it → nothing changes: still held, same reason.
    await dialog.getByTestId("discard-draft-keep").click();
    await expect(dialog).toHaveCount(0);
    await expect(start).toBeFocused();
    await expect(readout).toHaveAttribute("data-reason", "human-draft");

    // Escape closes it too, without discarding.
    await start.click();
    await expect(dialog).toHaveAttribute("data-state", "exact");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(readout).toHaveAttribute("data-reason", "human-draft");

    // Discard → the dialog closes, the draft is gone, and the held message drains (the queue empties).
    await start.click();
    await expect(dialog.getByTestId("discard-draft-text")).toHaveText(DRAFT);
    await dialog.getByTestId("discard-draft-go").click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("queue-ledger-bar")).toHaveCount(0, { timeout: 10_000 });
  });

  test("MOCKED: an inexact draft gets no discard button; a draft that changed is shown again", async ({ page, loomDaemon }) => {
    test.setTimeout(120_000);
    const s = await loomDaemon.seedLiveSession({
      role: "worker", agentName: "DiscardMock", id: `e2e-discard-mock-${Date.now()}`,
      ptyGeometry: { cols: 80, rows: 24 }, ptyBytes: "ready\r\n",
    });
    await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "first turn (delivers)", source: "human", kind: "agent" });
    const held = await loomDaemon.enqueueMessage({ sessionId: s.sessionId, text: "a held queued turn", source: "human", kind: "agent" });
    expect(held.delivered, "fixture precondition: the second enqueue must be HELD").toBe(false);

    // Only drainBlock is rewritten on the real /queue response; the draft routes are mocked.
    await page.route(`**/api/sessions/${s.sessionId}/queue`, async (route: Route) => {
      if (route.request().method() !== "GET") return route.continue();
      const res = await route.fetch();
      const body = (await res.json()) as Record<string, unknown>;
      await route.fulfill({ response: res, json: { ...body, drainBlock: { reason: "human-draft" } } });
    });
    const H1 = "1".repeat(64), H2 = "2".repeat(64);
    const draft = (text: string, hash: string) => ({ harness: "claude", present: true, units: text.length, exact: true, text, images: 0, hash });
    const inexact = { harness: "claude", present: true, units: 9, exact: false, text: "", images: 0, hash: null, inexactReason: "untracked-input" };
    let peeks: unknown[] = [inexact];
    await page.route(`**/api/sessions/${s.sessionId}/draft/peek`, (route) => route.fulfill({ json: peeks.shift() ?? peeks[0] }));
    const discardBodies: unknown[] = [];
    let discardReply: { status: number; json: unknown } = { status: 409, json: { error: "The draft changed. Review it again.", reason: "draft-changed" } };
    await page.route(`**/api/sessions/${s.sessionId}/draft/discard`, (route) => {
      discardBodies.push(route.request().postDataJSON());
      return route.fulfill(discardReply);
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${loomDaemon.baseURL}/session/${s.sessionId}`);
    const readout = page.getByTestId("queue-drain-block");
    await expect(readout).toHaveAttribute("data-reason", "human-draft", { timeout: 10_000 });
    const dialog = page.getByTestId("discard-draft-confirm");

    // Inexact: plain explanation, no draft text, only Close.
    await readout.getByTestId("discard-draft-start").click();
    await expect(dialog).toHaveAttribute("data-state", "inexact");
    await expect(dialog).toContainText("Loom can't clear this draft");
    await expect(dialog.getByTestId("discard-draft-inexact")).toContainText("Clear it in the terminal instead.");
    await expect(dialog.getByTestId("discard-draft-go")).toHaveCount(0);
    await expect(dialog.getByTestId("discard-draft-text")).toHaveCount(0);
    await dialog.getByTestId("discard-draft-close").click();
    await expect(dialog).toHaveCount(0);
    expect(discardBodies, "an inexact draft never reaches the discard route").toEqual([]);

    // A discard the human interrupted by typing: its own title and words, still only Close.
    peeks = [{ ...inexact, inexactReason: "typed-during-clear" }];
    await readout.getByTestId("discard-draft-start").click();
    await expect(dialog).toHaveAttribute("data-state", "inexact");
    await expect(dialog).toContainText("Loom stopped clearing this draft");
    await expect(dialog.getByTestId("discard-draft-inexact")).toHaveText("You typed while Loom was clearing this draft. Clear the rest in the terminal.");
    await expect(dialog.getByTestId("discard-draft-go")).toHaveCount(0);
    await dialog.getByTestId("discard-draft-close").click();
    await expect(dialog).toHaveCount(0);
    expect(discardBodies).toEqual([]);

    // A discard stopped by an on-screen prompt: the same title, its own words, still only Close.
    peeks = [{ ...inexact, inexactReason: "prompt-during-clear" }];
    await readout.getByTestId("discard-draft-start").click();
    await expect(dialog).toHaveAttribute("data-state", "inexact");
    await expect(dialog).toContainText("Loom stopped clearing this draft");
    await expect(dialog.getByTestId("discard-draft-inexact")).toHaveAttribute("data-reason", "prompt-during-clear");
    await expect(dialog.getByTestId("discard-draft-inexact")).toHaveText("A prompt appeared while Loom was clearing this draft. Answer it, then clear the rest in the terminal.");
    await expect(dialog.getByTestId("discard-draft-go")).toHaveCount(0);
    await dialog.getByTestId("discard-draft-close").click();
    await expect(dialog).toHaveCount(0);
    expect(discardBodies).toEqual([]);

    // Changed between the confirm and the click: 409 → "review it again" with the CURRENT text, no discard.
    peeks = [draft("first version", H1), draft("second version", H2)];
    await readout.getByTestId("discard-draft-start").click();
    await expect(dialog.getByTestId("discard-draft-text")).toHaveText("first version");
    await dialog.getByTestId("discard-draft-go").click();
    await expect(dialog.getByTestId("discard-draft-changed")).toHaveText("The draft changed. Review it again.");
    await expect(dialog.getByTestId("discard-draft-text")).toHaveText("second version");
    expect(discardBodies).toEqual([{ hash: H1 }]);

    // A fresh click discards the text now shown (its own hash), and the dialog closes.
    discardReply = { status: 200, json: { discarded: true, units: 14 } };
    await dialog.getByTestId("discard-draft-go").click();
    await expect(dialog).toHaveCount(0);
    expect(discardBodies).toEqual([{ hash: H1 }, { hash: H2 }]);
  });
});
