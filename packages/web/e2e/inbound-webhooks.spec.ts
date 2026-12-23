// Settings → Inbound webhooks (card ce4b3b31): the owner can set up an inbound webhook without REST.
// One end-to-end flow with an observable before/after at every step:
//   1. Create through the form (generic scheme, WAKE mode, generated secret): the client gate blocks an
//      empty form, then the URL and secret are revealed once and the REST row carries the right target.
//   2. A signed POST in the generic scheme reaches the target session: the event text lands in its
//      queue and the endpoint's lastFiredAt is stamped (in REST and on the row).
//   3. Dismissing the reveal removes the secret from the page.
//   4. Disable: the row and REST flip, and the same kind of signed POST now gets a 404.
//   5. Delete with confirm: the row and the REST row are gone.
//
// ⛔ WAKE mode only. A SPAWN-mode endpoint fired here would boot a real engine and trip the fixture's
// no-spawn guard. The wake target is a seeded session WITH a canned pty entry, so `isAlive` is true and
// the ingress never reaches `resume()` (which would also spawn). Endpoints live on the SHARED e2e daemon,
// so afterEach deletes every endpoint that exists.
import { createHmac, randomUUID } from "node:crypto";
import { expect, test, type Page } from "./fixtures/daemon";

interface EndpointRow { id: string; path: string; name: string; sourceType: string; mode: string; targetSessionId: string | null; agentId: string | null; enabled: boolean; lastFiredAt: string | null }

async function listEndpoints(baseURL: string): Promise<EndpointRow[]> {
  const res = await fetch(`${baseURL}/api/webhook-endpoints`);
  if (!res.ok) throw new Error(`GET /api/webhook-endpoints -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as EndpointRow[];
}

/** POST a delivery signed exactly as the panel's generic-scheme help describes. */
async function postGeneric(url: string, secret: string, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const deliveryId = `e2e-${randomUUID()}`;
  const sig = createHmac("sha256", secret).update(`v1.${deliveryId}.${ts}.${body}`).digest("hex");
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-loom-signature": `sha256=${sig}`,
      "x-loom-timestamp": ts,
      "x-loom-delivery-id": deliveryId,
    },
    body,
  });
}

const section = (page: Page) => page.getByTestId("settings-section-inbound-webhooks");

test.describe("inbound webhooks settings", () => {
  test.afterEach(async ({ loomDaemon }) => {
    for (const e of await listEndpoints(loomDaemon.baseURL)) {
      await fetch(`${loomDaemon.baseURL}/api/webhook-endpoints/${e.id}`, { method: "DELETE" });
    }
  });

  test("create → reveal once → signed POST wakes the target → disable refuses → delete", async ({ page, loomDaemon }) => {
    const stamp = Date.now();
    const title = `hook-target-${stamp}`;
    const target = await loomDaemon.seedLiveSession({ agentName: `Hook ${stamp}`, title, ptyGeometry: { cols: 120, rows: 30 } });
    // Arm the canned session busy with one delivered entry, so the webhook's nudge is HELD in its queue
    // where this spec can read it (the fixture's documented recipe for observing a delivery).
    await loomDaemon.enqueueMessage({ sessionId: target.sessionId, text: "e2e: arm busy" });
    const name = `Game events ${stamp}`;
    const before = (await listEndpoints(loomDaemon.baseURL)).length;

    await page.goto(`${loomDaemon.baseURL}/home?tab=settings`);
    await expect(section(page).getByText("Inbound webhooks", { exact: true })).toBeVisible();
    await section(page).getByRole("button", { name: "New endpoint" }).click();

    const form = section(page).getByRole("group", { name: "New inbound webhook" });
    const create = form.getByRole("button", { name: "Create endpoint" });

    // BEFORE: an empty form is refused client-side, with a reason per field, and nothing is created.
    await create.click();
    await expect(form.getByText("Name the endpoint so you can tell it apart later.")).toBeVisible();
    await expect(form.getByText("Pick the session this endpoint wakes.")).toBeVisible();
    await expect(create).toBeDisabled();
    expect(await listEndpoints(loomDaemon.baseURL)).toHaveLength(before);

    // The generic scheme is the default, and its signing help is shown inline.
    await expect(form.getByTestId("webhook-generic-help")).toContainText("X-Loom-Delivery-Id");
    await expect(form.getByText(/Pick a manager\. When a manager recycles/)).toBeVisible();

    await form.locator("label:has(> span:text-is('Name')) input").fill(name);
    await form.locator("select:has(optgroup)").selectOption({ label: `${target.projectName} / ${target.agentName} · ${title}` });
    await expect(create).toBeEnabled();
    await create.click();

    // AFTER: the reveal shows the URL and a fresh 256-bit hex secret exactly once.
    const reveal = section(page).getByTestId("webhook-created");
    await expect(reveal).toBeVisible();
    const url = (await reveal.getByTestId("webhook-created-url").textContent()) ?? "";
    const secret = (await reveal.getByTestId("webhook-created-secret").textContent()) ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    // REST: the row carries the chosen target, and the metadata never includes the secret.
    const rows = await listEndpoints(loomDaemon.baseURL);
    const created = rows.find((r) => r.name === name);
    expect(created).toBeTruthy();
    expect(created!).toMatchObject({ sourceType: "generic", mode: "wake", targetSessionId: target.sessionId, agentId: null, enabled: true, lastFiredAt: null });
    expect(JSON.stringify(rows)).not.toContain(secret);
    // The URL points at the daemon this page talks to, at the endpoint's own path (no hard-coded port).
    expect(url).toBe(`${loomDaemon.baseURL}/hooks/${created!.path}`);

    // A signed delivery wakes the target: the event lands in its queue and lastFiredAt is stamped.
    const sentinel = `sentinel-${randomUUID()}`;
    const fired = await postGeneric(url, secret, { event: "player_joined", sentinel });
    expect(fired.status).toBe(200);
    await expect.poll(async () => {
      const res = await fetch(`${loomDaemon.baseURL}/api/sessions/${target.sessionId}/queue`);
      const q = (await res.json()) as { pending: { text: string }[] };
      return q.pending.some((m) => m.text.includes(sentinel));
    }, { timeout: 10_000 }).toBe(true);
    await expect.poll(async () => (await listEndpoints(loomDaemon.baseURL)).find((r) => r.id === created!.id)?.lastFiredAt ?? null).not.toBeNull();

    // Dismissing the reveal drops the secret from the page for good.
    await reveal.getByRole("button", { name: "Done" }).click();
    await expect(section(page).getByTestId("webhook-created")).toHaveCount(0);
    expect(await page.content()).not.toContain(secret);

    // The row now reports when it last fired (reload: the list is fetched fresh).
    await page.reload();
    const row = section(page).getByTestId(`webhook-row-${created!.id}`);
    await expect(row.getByTestId("webhook-last-fired")).not.toHaveText("never");
    await expect(row.getByText("enabled", { exact: true })).toBeVisible();

    // Under the owner's global pause a signed delivery is told to retry, and the row says so.
    await expect(row.getByTestId("webhook-pause-refused")).toHaveCount(0);
    await fetch(`${loomDaemon.baseURL}/api/orchestration/pause`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    try {
      const held = await postGeneric(url, secret, { event: "while_paused" });
      expect(held.status).toBe(503);
      expect(held.headers.get("retry-after")).toBe("60");
    } finally {
      // The daemon is shared with every other spec: never leave it paused.
      await fetch(`${loomDaemon.baseURL}/api/orchestration/resume`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    }
    await page.reload();
    await expect(row.getByTestId("webhook-pause-refused")).toContainText("1 request refused while paused or held");

    // Disable: the row and REST flip, and a correctly signed delivery is now refused with a 404.
    await row.getByRole("button", { name: "Disable" }).click();
    await expect(row.getByText("disabled", { exact: true })).toBeVisible();
    expect((await listEndpoints(loomDaemon.baseURL)).find((r) => r.id === created!.id)?.enabled).toBe(false);
    const refused = await postGeneric(url, secret, { event: "player_left" });
    expect(refused.status).toBe(404);

    // Delete asks first; keeping it changes nothing, confirming removes it everywhere.
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await row.getByRole("button", { name: "Keep" }).click();
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Delete", exact: true }).click();
    await row.getByRole("button", { name: "Delete endpoint" }).click();
    await expect(row).toHaveCount(0);
    expect((await listEndpoints(loomDaemon.baseURL)).find((r) => r.id === created!.id)).toBeUndefined();
  });
});
