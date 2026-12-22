// e2e spec — starting an ADDITIONAL Platform Lead while one is live asks for confirmation first.
//
// Multiple concurrent Leads exist only in the dev edition (LOOM_DEV=1), which the shared fixture never boots
// (fixtures/daemon.ts is LOOM_DEV=0), so this spec reaches the dev edition the way atlas-platform.spec.ts does:
// it fulfils GET /api/platform/home with the REAL reserved home as a dev payload. Two more reads are faked
// CLIENT-side — GET /api/sessions (one live Lead for the operator agent, so the "N live" count and the confirm
// have something to count) and the session-start POST itself (so no real claude is ever spawned; the fixture's
// no-spawn guard forbids it). The SERVER side of the same rule (409 without `confirmAdditional:true`) is proven
// against the real route by packages/daemon/test/gateway-additional-lead-confirm.mjs.
import { expect, test, type LoomDaemon, type Page } from "./fixtures/daemon";

type HomeAgent = { id: string; name: string; profileId: string | null };
type SetupHome = { project: { id: string; name: string }; agents: HomeAgent[] };

async function readSetupHome(d: LoomDaemon): Promise<SetupHome> {
  const res = await fetch(`${d.baseURL}/api/setup/home`, { headers: { authorization: `Bearer ${d.loopbackSecret}` } });
  if (!res.ok) throw new Error(`GET /api/setup/home -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as SetupHome;
}

/** Serve the dev edition + one live Lead; capture every session-start POST body instead of sending it. */
async function serveDevHomeWithLiveLead(page: Page, d: LoomDaemon): Promise<{ posts: Array<Record<string, unknown>> }> {
  const home = await readSetupHome(d);
  const operator = home.agents.find((a) => a.name === "Platform");
  const auditor = home.agents.find((a) => a.name === "Workspace Auditor");
  expect(operator, "the reserved home's operator agent").toBeTruthy();
  expect(auditor, "the reserved home's workspace-auditor agent").toBeTruthy();
  await page.route("**/api/platform/home", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      project: home.project,
      agents: home.agents.map((a) => (a.id === auditor!.id ? { ...a, name: "Platform Auditor" } : a)),
      liveSessions: [],
    }),
  }));
  const now = new Date().toISOString();
  await page.route("**/api/sessions", (route) => route.request().method() !== "GET" ? route.fallback() : route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify([{
      id: "live-lead-1", projectId: home.project.id, agentId: operator!.id, engineSessionId: null, title: null,
      cwd: "", processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now,
      lastError: null, role: "platform",
    }]),
  }));
  const posts: Array<Record<string, unknown>> = [];
  await page.route(`**/api/agents/${operator!.id}/sessions`, (route) => {
    posts.push(JSON.parse(route.request().postData() ?? "{}"));
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "stubbed — no real spawn in e2e" }) });
  });
  return { posts };
}

test.describe("additional Platform Lead confirm", () => {
  test("declining the confirm sends nothing; accepting sends confirmAdditional with the ui origin", async ({ page, loomDaemon }) => {
    const { posts } = await serveDevHomeWithLiveLead(page, loomDaemon);
    await page.goto(`${loomDaemon.baseURL}/platform`);

    // The live-Lead count is on the card, and the spawn stays available (dev: multiple Leads may coexist).
    // Scoped to <main>: the nav chrome renders its own "1 live" badges (workspace Terminals, the Platform node).
    await expect(page.locator("main").getByText("1 live", { exact: true })).toBeVisible();
    const spawn = page.getByRole("button", { name: "Spawn Lead" });
    await expect(spawn).toBeEnabled();

    // Decline: the dialog names the live count, and NO start request leaves the page.
    const seen: string[] = [];
    page.once("dialog", async (dlg) => { seen.push(dlg.message()); await dlg.dismiss(); });
    await spawn.click();
    await expect.poll(() => seen.length).toBe(1);
    expect(seen[0]).toMatch(/1 Platform Lead is already live/i);
    expect(posts, "a declined confirm must not start anything").toEqual([]);

    // Accept: the request carries the explicit confirm + the ui origin the daemon records.
    page.once("dialog", (dlg) => dlg.accept());
    await spawn.click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ role: "platform", origin: "ui", confirmAdditional: true });
  });
});
