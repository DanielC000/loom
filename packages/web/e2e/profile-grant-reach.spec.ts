// Profile grant BLAST RADIUS spec (card 3c4e0df6) — proves the Profiles editor refuses to widen a trust
// boundary silently.
//
// Profiles are GLOBAL. A human-only grant added to one reaches every agent already bound to it, in every
// project, on their next session. Before this card the human got no signal at all. This spec exercises the
// confirm as an INTERACTIVE control with an observable before/after on each branch — a render-only check
// would not distinguish "the panel drew" from "Cancel actually withheld the save":
//   1. Adding a grant with an agent bound opens the confirm, naming the agent and its project.
//   2. CANCEL leaves the stored profile UNCHANGED (REST read-back) — the grant did not land.
//   3. SAVE applies it, and the daemon files the `profile_grant_reach` audit event.
//   4. The same three, driven from the `vaultWrite` toggle (card 6eb31db4) — the key whose "after" value
//      this editor used to PIN to `false`, so a tick that saves silently is the regression it guards.
//   5. NEGATIVE CONTROL: a grant-free edit (description only) saves straight through with NO confirm.
//   6. FAIL-CLOSED: with the agents request ABORTED, the confirm STILL appears — and never claims zero.
//   7. STILL LOADING (card 586a0efe) — the OTHER half of (6)'s one unresolved state: a DELAYED request
//      holds the save with a "checking…" hint and no write, then lands it on its own; an edit made while
//      it is held wins; Cancel kills it for good, even once the list arrives.
//
// (6) and (7) are the load-bearing ones and the reason this spec exists alongside the unit test. The
// planner is pure, so a unit test supplies its own inputs and can never be wrong about WHEN the caller
// sampled them (the 654869e2 lesson). Driving a real route is the only way to hold the UI in each
// unresolved state and prove `isSuccess ? data : null` is what Profiles.tsx actually passes, rather than
// `data ?? []` — and, for (7), that the hold resolves off LIVE state rather than a click-time snapshot,
// which no pure test can see at all.
//
// Builds on the shared `loomDaemon` fixture; profiles-agents.spec.ts is the template. Seeds its OWN
// uniquely-named profile + agent over REST and never touches a BUNDLED profile, so the shared store stays
// clean. The fixture is worker-scoped (other specs' profiles/agents coexist), so every assertion addresses
// rows by unique name/id, never by list position.
import { expect, openActorsProfile, test } from "./fixtures/daemon";

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface SeededProfile { id: string; name: string; description: string; browserTesting?: boolean; vaultWrite?: boolean; restrictedTools?: boolean; role?: string | null }
interface SeededAgent { id: string; projectId: string; name: string; profileId: string | null }
interface ReachEvent {
  kind: string;
  detail?: { profileId?: string; agentCount?: number; addedKeys?: string[]; source?: string; roleChange?: { from: string | null; to: string | null } };
}

const seedProfile = (baseURL: string, name: string) =>
  apiJson<SeededProfile>(`${baseURL}/api/profiles`, { method: "POST", body: JSON.stringify({ name }) });

const getProfile = (baseURL: string, id: string) =>
  apiJson<SeededProfile>(`${baseURL}/api/profiles/${encodeURIComponent(id)}`);

const seedAgent = (baseURL: string, projectId: string, name: string) =>
  apiJson<SeededAgent>(`${baseURL}/api/projects/${projectId}/agents`, { method: "POST", body: JSON.stringify({ name, startupPrompt: "" }) });

const bindAgent = (baseURL: string, agentId: string, profileId: string) =>
  apiJson<SeededAgent>(`${baseURL}/api/agents/${agentId}`, { method: "POST", body: JSON.stringify({ profileId }) });

const reachEventsFor = async (baseURL: string, profileId: string) => {
  const rows = await apiJson<ReachEvent[]>(`${baseURL}/api/orchestration/events?kinds=profile_grant_reach`);
  return rows.filter((e) => e.detail?.profileId === profileId);
};

/** Seed a profile with ONE agent bound to it, and assert that fixture identity before the test proceeds —
 *  so a confirm that renders can only be about THIS profile's own reach, never a sibling spec's data. */
async function seedBoundRig(baseURL: string, label: string, createProject: (n: string) => Promise<{ id: string; name: string }>) {
  const profile = await seedProfile(baseURL, `Grant Reach ${label} ${Date.now()}`);
  const project = await createProject(`grant-reach-${label}-${Date.now()}`);
  const agent = await seedAgent(baseURL, project.id, `Bound Agent ${label}`);
  const bound = await bindAgent(baseURL, agent.id, profile.id);
  expect(bound.profileId).toBe(profile.id);          // the binding this card's whole computation keys off
  // And every grant these tests tick is genuinely absent first, so a later `true` can only be this save.
  expect(profile.browserTesting ?? false).toBe(false);
  expect(profile.vaultWrite ?? false).toBe(false);
  return { profile, project, agent };
}

// Card 8206994d: ProfileEditor's planGrantSave races useAllAgents() unless the agents list is already
// warm by the time Save is clicked — pass `{ waitForAgents: false }` ONLY for a test that deliberately
// holds `/api/agents` unresolved/aborted itself (the FAIL-CLOSED test below), since pre-warming it there
// would defeat the very state that test exists to exercise.
const openProfile = async (
  page: import("@playwright/test").Page, baseURL: string, name: string, opts: { waitForAgents?: boolean } = {},
) => {
  if (opts.waitForAgents === false) {
    await page.goto(`${baseURL}/actors`);
    await page.getByRole("button").filter({ hasText: name }).first().click();
  } else {
    await openActorsProfile(page, baseURL, name);
  }
};

const browserToggle = (page: import("@playwright/test").Page) =>
  page.locator("label", { hasText: "Browser testing" }).locator('input[type="checkbox"]');

/** The vaultWrite grant toggle (card 6eb31db4) — by testid, not by label text: its own copy names the
 *  `vault_write` tool, so a hasText locator would also match the capability-picker rows describing it. */
const vaultWriteToggle = (page: import("@playwright/test").Page) =>
  page.getByTestId("profile-vault-write");

/** The Role picker's selectable card for a given role key (components/RolePicker.tsx's own testid). */
const roleCard = (page: import("@playwright/test").Page, roleKey: string) =>
  page.getByTestId(`role-card-${roleKey}`);

/** Navigate IN-APP — a page.goto would build a fresh QueryClient and drop the very cache these tests exist
 *  to exercise. Via the Workspace node's own tab link (Actors and Automation are tabs there since card
 *  41eab0eb; the classic rail these tests used to click went with that shell, card acbb6df6), so the
 *  page must already be ON the Workspace node — `/actors` and `/automation` both land there. */
async function railTo(page: import("@playwright/test").Page, tabKey: "actors" | "automation") {
  await page.getByTestId(`atlas-tab-${tabKey}`).click();
  await expect(page).toHaveURL(new RegExp(`/home\\?tab=${tabKey}`));
}

test.describe("profile grant blast radius", () => {
  test("Cancel withholds the grant; Save applies it and files the audit event", async ({ page, loomDaemon }) => {
    const { profile, project, agent } = await seedBoundRig(loomDaemon.baseURL, "main", (n) => loomDaemon.createProject(n));

    await openProfile(page, loomDaemon.baseURL, profile.name);
    const toggle = browserToggle(page);
    await expect(toggle).not.toBeChecked();

    // BEFORE: no confirm is on screen, and nothing has been granted.
    await expect(page.getByTestId("grant-reach-confirm")).toHaveCount(0);

    // ACT: tick a human-only capability and press Save. The save must NOT go straight through.
    await toggle.check();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // AFTER (observable #1): the confirm appears and names the real blast radius — this agent, its project.
    const confirm = page.getByTestId("grant-reach-confirm");
    await expect(confirm).toBeVisible();
    await expect(page.getByTestId("grant-reach-count")).toContainText("1 agent");
    await expect(page.getByTestId("grant-reach-agents")).toContainText(agent.name);
    await expect(page.getByTestId("grant-reach-agents")).toContainText(project.name);

    // ACT: Cancel.
    await page.getByTestId("grant-reach-cancel").click();

    // AFTER (observable #2 — the state change that matters): the confirm closes, and the STORED profile is
    // untouched. Asserted against REST, not the UI, because the editor still holds the ticked box locally —
    // the point is precisely that the local tick never reached the store.
    await expect(confirm).toHaveCount(0);
    expect((await getProfile(loomDaemon.baseURL, profile.id)).browserTesting ?? false).toBe(false);
    expect(await reachEventsFor(loomDaemon.baseURL, profile.id)).toHaveLength(0);

    // ACT: Save again, and this time confirm.
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(confirm).toBeVisible();
    await page.getByTestId("grant-reach-save").click();

    // AFTER (observable #3): the grant lands in the store, and the daemon's audit row exists.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.browserTesting)).toBe(true);
    await expect.poll(async () => (await reachEventsFor(loomDaemon.baseURL, profile.id)).length).toBe(1);
    const events = await reachEventsFor(loomDaemon.baseURL, profile.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.detail?.addedKeys).toEqual(["browserTesting"]);
    expect(events[0]?.detail?.agentCount).toBe(1);
    expect(events[0]?.detail?.source).toBe("rest");
  });

  test("the vaultWrite toggle grants through the same confirm: Cancel withholds, Save persists", async ({ page, loomDaemon }) => {
    // Card 6eb31db4. `vaultWrite` is a human-only grant with no agent write path at all, and until this
    // card the editor had no control for it — only raw REST could set it, while CLAUDE.md promised the
    // Profiles UI. It is also the key card 3c4e0df6's "after" adapter PINNED to `false`, so this test is
    // the wiring half of that fix: if the pin came back, the tick below would still save, just silently
    // and with no confirm — which is why Cancel's read-back (observable #2) is the load-bearing assertion
    // here, not the confirm's appearance.
    const { profile, project, agent } = await seedBoundRig(loomDaemon.baseURL, "vault", (n) => loomDaemon.createProject(n));

    await openProfile(page, loomDaemon.baseURL, profile.name);
    const toggle = vaultWriteToggle(page);

    // BEFORE: the control exists (the whole point of this card), reads OFF, and nothing is prompted.
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId("grant-reach-confirm")).toHaveCount(0);

    // ACT: tick it and press Save. An EXERCISED control, not a rendered one — the tick must flip state.
    await toggle.check();
    await expect(toggle).toBeChecked();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // AFTER (observable #1): the confirm fires, names THIS grant by its human label, and names the real
    // blast radius — proving the adapter now reports the live value rather than a pinned `false`.
    const confirm = page.getByTestId("grant-reach-confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("vault write");
    await expect(page.getByTestId("grant-reach-count")).toContainText("1 agent");
    await expect(page.getByTestId("grant-reach-agents")).toContainText(agent.name);
    await expect(page.getByTestId("grant-reach-agents")).toContainText(project.name);

    // ACT: Cancel.
    await page.getByTestId("grant-reach-cancel").click();

    // AFTER (observable #2): the confirm closes and the STORED row is untouched — asserted over REST,
    // because the editor still holds the ticked box locally. That local tick never reached the store.
    await expect(confirm).toHaveCount(0);
    await expect(toggle).toBeChecked();
    expect((await getProfile(loomDaemon.baseURL, profile.id)).vaultWrite ?? false).toBe(false);
    expect(await reachEventsFor(loomDaemon.baseURL, profile.id)).toHaveLength(0);

    // ACT: Save again, and confirm this time.
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(confirm).toBeVisible();
    await page.getByTestId("grant-reach-save").click();

    // AFTER (observable #3): the grant lands in the store — the re-GET is the before/after state change
    // this card is actually about — and the daemon files its audit row naming the key.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.vaultWrite)).toBe(true);
    await expect.poll(async () => (await reachEventsFor(loomDaemon.baseURL, profile.id)).length).toBe(1);
    const events = await reachEventsFor(loomDaemon.baseURL, profile.id);
    expect(events[0]?.detail?.addedKeys).toEqual(["vaultWrite"]);
    expect(events[0]?.detail?.agentCount).toBe(1);
    expect(events[0]?.detail?.source).toBe("rest");

    // And the editor settles: the save cleared `dirty`, so the row reads "saved" rather than offering a
    // Save that can never settle (the stuck-dirty failure card 65aa951c's comparers exist to avoid).
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
  });

  test("a ROLE CHANGE goes through the same confirm (card be447b3f): Cancel withholds, Save audits it", async ({ page, loomDaemon }) => {
    // role/restrictedTools widen reach exactly like a grant, but neither IS a grant (@decision 8c27ae8e),
    // so this is the same mechanism extended to a non-grant key — and role carries a from/to VALUE a bare
    // key name can't express, which is the one thing this test must show on top of the browserTesting/
    // vaultWrite cases above.
    const { profile, project, agent } = await seedBoundRig(loomDaemon.baseURL, "role", (n) => loomDaemon.createProject(n));
    expect(profile.role ?? null).toBeNull(); // fixture identity: starts role-less (plain), like the others start grant-less

    await openProfile(page, loomDaemon.baseURL, profile.name);
    await expect(page.getByTestId("grant-reach-confirm")).toHaveCount(0);

    // ACT: pick the "worker" role card and press Save. An EXERCISED control, not a rendered one.
    await roleCard(page, "worker").click();
    await expect(roleCard(page, "worker")).toHaveAttribute("data-selected", "true");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // AFTER (observable #1): the confirm fires AND names the role change by its real from/to values —
    // the clause GrantReachConfirm renders alongside the generic "you are granting X" sentence.
    const confirm = page.getByTestId("grant-reach-confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("a role change");
    const roleChangeLine = page.getByTestId("grant-reach-role-change");
    await expect(roleChangeLine).toContainText("none"); // from: null, rendered as "none"
    await expect(roleChangeLine).toContainText("worker"); // to: "worker"
    await expect(page.getByTestId("grant-reach-count")).toContainText("1 agent");
    await expect(page.getByTestId("grant-reach-agents")).toContainText(agent.name);
    await expect(page.getByTestId("grant-reach-agents")).toContainText(project.name);

    // ACT: Cancel.
    await page.getByTestId("grant-reach-cancel").click();

    // AFTER (observable #2): the confirm closes and the STORED role is UNCHANGED — asserted over REST,
    // since the editor still holds the picked card locally.
    await expect(confirm).toHaveCount(0);
    expect((await getProfile(loomDaemon.baseURL, profile.id)).role ?? null).toBeNull();
    expect(await reachEventsFor(loomDaemon.baseURL, profile.id)).toHaveLength(0);

    // ACT: Save again, and confirm this time.
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(confirm).toBeVisible();
    await page.getByTestId("grant-reach-save").click();

    // AFTER (observable #3): the role lands in the store, and the daemon's audit row carries the real
    // roleChange — this is the field a bare addedKeys entry of "role" cannot express on its own.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.role)).toBe("worker");
    await expect.poll(async () => (await reachEventsFor(loomDaemon.baseURL, profile.id)).length).toBe(1);
    const events = await reachEventsFor(loomDaemon.baseURL, profile.id);
    expect(events[0]?.detail?.addedKeys).toEqual(["role"]);
    expect(events[0]?.detail?.agentCount).toBe(1);
    expect(events[0]?.detail?.source).toBe("rest");
    expect(events[0]?.detail?.roleChange).toEqual({ from: null, to: "worker" });
  });

  test("NEGATIVE CONTROL: a grant-free edit saves with no confirm and no event", async ({ page, loomDaemon }) => {
    const { profile } = await seedBoundRig(loomDaemon.baseURL, "neg", (n) => loomDaemon.createProject(n));

    await openProfile(page, loomDaemon.baseURL, profile.name);

    // ACT: change only the description — an edit that grants nothing, on a profile that HAS a bound agent
    // (so a confirm would fire if the trigger were "any save" rather than "a save that adds a grant").
    const blurb = `edited ${Date.now()}`;
    const description = page.locator("textarea").first();
    await description.fill(blurb);
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // AFTER: it saved straight through — no prompt was ever shown, and no audit row was filed.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.description)).toBe(blurb);
    await expect(page.getByTestId("grant-reach-confirm")).toHaveCount(0);
    expect(await reachEventsFor(loomDaemon.baseURL, profile.id)).toHaveLength(0);
  });

  test("FAIL-CLOSED: with the agent list unreachable the confirm still fires, and never claims zero", async ({ page, loomDaemon }) => {
    const { profile } = await seedBoundRig(loomDaemon.baseURL, "abort", (n) => loomDaemon.createProject(n));

    // Hold the UI in the "agents query never resolved" state for the whole test. This is the ONLY way to
    // prove the component passes `isSuccess ? data : null` rather than `data ?? []` — with `?? []` the
    // planner would see an empty list, read it as "nobody is bound", and save the grant with no prompt.
    await page.route("**/api/agents", (r) => r.abort());

    await openProfile(page, loomDaemon.baseURL, profile.name, { waitForAgents: false });
    await browserToggle(page).check();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // AFTER: the confirm STILL appears, worded as unknown — never as a count, and never as "0 agents".
    const confirm = page.getByTestId("grant-reach-confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(/could not load/i);
    await expect(page.getByTestId("grant-reach-count")).toHaveCount(0);
    await expect(confirm).not.toContainText(/\b0 agents\b/);

    // And Cancel still withholds the save, exactly as in the loaded case.
    await page.getByTestId("grant-reach-cancel").click();
    expect((await getProfile(loomDaemon.baseURL, profile.id)).browserTesting ?? false).toBe(false);
  });

  test("STILL LOADING (delayed, not aborted): the save is HELD and says so, writes nothing, then lands on its own (card 586a0efe)", async ({ page, loomDaemon }) => {
    // The real-world shape of the bug card 8206994d investigated: `/api/agents` isn't BROKEN, it's merely
    // still loading when Save is clicked — the cold-cache window every fresh page load opens for real.
    // Card 8206994d pinned the PRE-586a0efe behaviour here (the "could not load" confirm). 586a0efe keeps
    // the fail-closed half of that — nothing is written while the reach is unknown — and replaces the
    // wrong WORDING with a held, self-resolving save, which is what this test now pins instead.
    //
    // Run on a profile with ZERO bound agents on purpose: the plan that eventually lands is therefore
    // `save`, so the hold has to release into a REAL WRITE with no further clicking. A test on a bound
    // profile would end at a confirm panel and could not tell "held then resolved" from "held forever".
    const profile = await seedProfile(loomDaemon.baseURL, `Grant Reach Delayed ${Date.now()}`);
    expect(profile.role ?? null).toBeNull();

    await page.route("**/api/agents", async (route) => {
      await new Promise((r) => setTimeout(r, 3000));
      await route.fallback();
    });

    // Deliberately the RAW goto+click (never `openProfile`/`openActorsProfile`) — pre-warming the agents
    // list here would defeat the exact still-loading window this test exists to pin.
    await page.goto(`${loomDaemon.baseURL}/actors`);
    await page.getByRole("button").filter({ hasText: profile.name }).first().click();
    await roleCard(page, "worker").click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // DURING: the held state is named as LOADING, and never as a failure. Both polarities are asserted —
    // a hint that merely appeared would not prove the misleading confirm is gone.
    await expect(page.getByTestId("grant-reach-checking")).toBeVisible();
    await expect(page.getByTestId("grant-reach-checking")).toContainText(/checking which agents/i);
    await expect(page.getByTestId("grant-reach-confirm")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/could not load/i);
    // Save is visibly PENDING, not dead: disabled against a double-submit, but labelled for what it is
    // waiting on rather than left reading "Save" under a click that did nothing.
    await expect(page.getByRole("button", { name: "Checking…", exact: true })).toBeDisabled();

    // AND NOTHING IS WRITTEN WHILE HELD. Sampled INSIDE the route's own 3s window (the click lands within
    // ~1s of it opening), so this is a real observation of the held state, not a post-hoc one.
    expect((await getProfile(loomDaemon.baseURL, profile.id)).role ?? null).toBeNull();

    // AFTER: the list resolves and the save completes BY ITSELF — no second click anywhere above. Polled
    // against REST (this spec's own observable for a landed write), not the UI's own "saved" label.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.role), { timeout: 15_000 }).toBe("worker");
    await expect(page.getByTestId("grant-reach-checking")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  });

  test("STILL LOADING: editing again while the save is held saves the LATEST value, not the stale one (card 586a0efe)", async ({ page, loomDaemon }) => {
    // Lesson 196: the held save re-plans from LIVE form state when the list arrives, never from a patch
    // captured at click time. A snapshot would be invisible to the human — they can see the field they
    // just changed, and would get the value they had abandoned. So: click Save on `worker`, then switch to
    // `manager` while held, and assert the STORED role is `manager`.
    const profile = await seedProfile(loomDaemon.baseURL, `Grant Reach Relan ${Date.now()}`);
    expect(profile.role ?? null).toBeNull();

    await page.route("**/api/agents", async (route) => {
      await new Promise((r) => setTimeout(r, 4000));
      await route.fallback();
    });

    await page.goto(`${loomDaemon.baseURL}/actors`);
    await page.getByRole("button").filter({ hasText: profile.name }).first().click();
    await roleCard(page, "worker").click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("grant-reach-checking")).toBeVisible();

    // The second edit, made while the save is held. The role picker stays live on purpose: a held save is
    // not a modal, and freezing the form would be a worse answer than re-planning off it.
    await roleCard(page, "manager").click();

    // The LATEST value landed. A stale-snapshot regression fails here with `worker` — a distinct, named
    // wrong value, not merely an absent one, so this cannot pass for want of any write at all.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.role), { timeout: 15_000 }).toBe("manager");
  });

  test("STILL LOADING: Cancel on the held save withholds it even after the list resolves (card 586a0efe)", async ({ page, loomDaemon }) => {
    // The hold is the only state in this flow with no decision in it, so it needs an out: a human cannot
    // see the request it is waiting on. Cancel must CLEAR the hold, not just hide the hint — otherwise the
    // save fires anyway the moment the list lands, which is the worst of both worlds.
    const profile = await seedProfile(loomDaemon.baseURL, `Grant Reach Cancel ${Date.now()}`);
    expect(profile.role ?? null).toBeNull();

    await page.route("**/api/agents", async (route) => {
      await new Promise((r) => setTimeout(r, 3000));
      await route.fallback();
    });

    await page.goto(`${loomDaemon.baseURL}/actors`);
    await page.getByRole("button").filter({ hasText: profile.name }).first().click();
    await roleCard(page, "worker").click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("grant-reach-checking")).toBeVisible();
    await page.getByTestId("grant-reach-checking-cancel").click();

    // Save is live again (the editor is still dirty), and the hint is gone.
    await expect(page.getByTestId("grant-reach-checking")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();

    // Well past the route's own 3s window: the resolved list must NOT revive the cancelled save.
    await page.waitForTimeout(4000);
    expect((await getProfile(loomDaemon.baseURL, profile.id)).role ?? null).toBeNull();
  });

  test("a page that warmed the shared agent cache first does NOT suppress the confirm", async ({ page, loomDaemon }) => {
    // REGRESSION, code review of 8bf2772b. The Profiles editor used to run its OWN useQuery on the
    // ["allAgents"] key while lib/useAllAgents.ts ran a DIFFERENT queryFn on that same key — one that
    // projected each row to {id,label} and DROPPED profileId. Automation/Settings all mount that hook.
    // Visit one of them first and the editor reads the cached projected rows as isSuccess: every row
    // has profileId undefined, NOTHING looks bound, and the save goes through with no prompt at all.
    // A cache hit of the WRONG SHAPE reads exactly like a clean load — never like an error.
    const { profile, agent } = await seedBoundRig(loomDaemon.baseURL, "cache", (n) => loomDaemon.createProject(n));

    // Hold the stale-cache window open deterministically: the FIRST /api/agents fetch (the warming page
    // mount) passes through; every later one — including the background refetch Profiles fires on mount
    // — is stalled. Without this the test races that refetch and would pass for the wrong reason.
    let fetches = 0;
    await page.route("**/api/agents", async (route) => {
      fetches += 1;
      if (fetches > 1) await new Promise((r) => setTimeout(r, 15_000));
      await route.continue();
    });

    // STEP 1: land on Automation’s Events tab, whose target picker mounts the shared hook, and wait for
    // the real response so the cache is genuinely WARM (not merely requested) before navigating on.
    const warmed = page.waitForResponse((r) => r.url().includes("/api/agents") && r.status() === 200);
    await page.goto(`${loomDaemon.baseURL}/automation?tab=events`);
    await warmed;

    // STEP 2: navigate IN-APP (the rail link, never page.goto) — a full reload builds a fresh
    // QueryClient and throws away the very cache entry this test is about.
    await railTo(page, "actors");
    await page.getByRole("button").filter({ hasText: profile.name }).first().click();

    // STEP 3: add a grant and save. The confirm must appear — and specifically the COUNTED variant, not
    // the unknown one: the cache is warm, so the editor must be reading raw rows that still carry
    // profileId. Asserting the count separates all three states that matter — raw cache (pass),
    // projected cache (no confirm at all: the bug), and not-loaded (confirm-unknown).
    await browserToggle(page).check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("grant-reach-confirm")).toBeVisible();
    await expect(page.getByTestId("grant-reach-count")).toContainText("1 agent");
    await expect(page.getByTestId("grant-reach-agents")).toContainText(agent.name);

    // And Cancel still withholds it, so a green here can never be a save that merely looked prompted.
    await page.getByTestId("grant-reach-cancel").click();
    expect((await getProfile(loomDaemon.baseURL, profile.id)).browserTesting ?? false).toBe(false);
  });

  test("DELETE widening (card 8fd36112/be447b3f round 3): the post-delete notice names what was granted", async ({ page, loomDaemon }) => {
    // Unlike a save, a widening DELETE has no editor left to confirm it IN — the row is gone by the time
    // the response lands. This proves the AFTER notice actually renders from the real response, with a
    // before/after DOM difference (the notice is absent, then present, naming the real key/agent/count),
    // not merely "the component compiles".
    const profile = await seedProfile(loomDaemon.baseURL, `Grant Reach Delete ${Date.now()}`);
    await apiJson(`${loomDaemon.baseURL}/api/profiles/${profile.id}`, {
      method: "PUT", body: JSON.stringify({ role: "worker", restrictedTools: true }),
    });
    const project = await loomDaemon.createProject(`grant-reach-delete-${Date.now()}`);
    const agent = await seedAgent(loomDaemon.baseURL, project.id, "Delete Reach Agent");
    await bindAgent(loomDaemon.baseURL, agent.id, profile.id);

    await openProfile(page, loomDaemon.baseURL, profile.name);

    // BEFORE: no notice is on screen — nothing has been deleted yet.
    await expect(page.getByTestId("delete-grant-reach-notice")).toHaveCount(0);

    // ACT: Delete -> Confirm. Card f1338ba2: a restricted profile an agent uses is refused, in an alert.
    const alerts: string[] = [];
    page.on("dialog", (d) => { alerts.push(d.message()); void d.accept(); });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect.poll(() => alerts.join("\n")).toContain(`${agent.name} (${project.name})`);
    expect((await getProfile(loomDaemon.baseURL, profile.id)).id).toBe(profile.id);

    // The way out the message names exists right here: untick, save, delete.
    await page.locator("label", { hasText: "Restricted tools" }).locator('input[type="checkbox"]').uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByTestId("grant-reach-save").click();
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p.restrictedTools)).toBe(false);
    await page.getByRole("button", { name: "Cancel", exact: true }).click(); // the refused delete's own confirm
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();

    // AFTER: the profile is really gone (REST read-back), and the notice names the real widening — the
    // role (the backstop re-roles), the real agent, and the real count.
    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p).catch((e) => String(e)))
      .toMatch(/404|not found/i);
    const notice = page.getByTestId("delete-grant-reach-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(profile.name);
    await expect(page.getByTestId("delete-grant-reach-count")).toContainText("1 agent");
    await expect(page.getByTestId("delete-grant-reach-agents")).toContainText(agent.name);
    await expect(page.getByTestId("delete-grant-reach-agents")).toContainText(project.name);
    await expect(page.getByTestId("delete-grant-reach-role-change")).toContainText("worker");

    // ACT: Dismiss.
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(notice).toHaveCount(0);
  });

  test("an agent whose profile was deleted says so, on its card and in its editor (card f1338ba2)", async ({ page, loomDaemon }) => {
    const { profile, project, agent } = await seedBoundRig(loomDaemon.baseURL, "gone", (n) => loomDaemon.createProject(n));
    await page.addInitScript((id) => { localStorage.setItem("loom.projectId", id); }, project.id);
    await page.goto(`${loomDaemon.baseURL}/agents`);
    const card = page.getByTestId(`atlas-agent-card-${agent.id}`);
    // BEFORE: the rig is named, and nothing calls it deleted.
    await expect(card).toContainText(profile.name);
    await expect(card).not.toContainText("profile deleted");

    // No body, so no JSON content type (apiJson's): the daemon refuses an empty body declared as JSON.
    expect((await fetch(`${loomDaemon.baseURL}/api/profiles/${profile.id}`, { method: "DELETE" })).ok).toBe(true);
    await page.reload();
    await expect(card).toContainText("profile deleted");

    await page.getByTestId(`atlas-agent-edit-${agent.id}`).click();
    await expect(page.getByTestId("agent-profile-missing")).toContainText("This agent's profile was deleted");
    const select = page.getByTestId(`agent-profile-${agent.id}`);
    await expect(select).toHaveValue(profile.id);
    // "none" is a real choice again, and clears the note.
    await select.selectOption("");
    await expect(page.getByTestId("agent-profile-missing")).toHaveCount(0);
  });

  test("NEGATIVE CONTROL: deleting a profile that widens nothing shows no notice", async ({ page, loomDaemon }) => {
    const { profile } = await seedBoundRig(loomDaemon.baseURL, "delete-neg", (n) => loomDaemon.createProject(n));
    expect(profile.role ?? null).toBeNull(); // fixture identity: already at the backstop state

    await openProfile(page, loomDaemon.baseURL, profile.name);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();

    await expect.poll(() => getProfile(loomDaemon.baseURL, profile.id).then((p) => p).catch((e) => String(e)))
      .toMatch(/404|not found/i);
    await expect(page.getByTestId("delete-grant-reach-notice")).toHaveCount(0);
  });

  test("the pages sharing that cache still render agent labels after Profiles has used it", async ({ page, loomDaemon }) => {
    // The OTHER direction of the same collision. With one owner per key the cache holds RAW rows, so a
    // label consumer must derive its own shape via `select` instead of expecting a pre-projected cache;
    // if it did not, this picker would render options with an undefined label.
    const { profile, agent, project } = await seedBoundRig(loomDaemon.baseURL, "labels", (n) => loomDaemon.createProject(n));

    // Profiles FIRST, so the cache is populated by the RAW consumer, then navigate in-app to a label one.
    // The editor must actually be OPENED: the hook lives inside ProfileEditor, which only mounts once a
    // profile is selected, so a bare landing on /actors fetches nothing at all.
    await page.goto(`${loomDaemon.baseURL}/actors`);
    const warmed = page.waitForResponse((r) => r.url().includes("/api/agents") && r.status() === 200);
    await page.getByRole("button").filter({ hasText: profile.name }).first().click();
    await warmed;
    await railTo(page, "automation");
    // The Time|Events switch is a Segmented control: role="radio", not a plain button.
    await page.getByRole("radio", { name: "Events", exact: true }).click();

    // The Events builder’s target picker is god-eye (any project’s agent), labelled "Project / Agent".
    await page.getByRole("button", { name: /new trigger/i }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /spawn an agent/i }).click();
    await expect(dialog.locator("option", { hasText: `${project.name} / ${agent.name}` })).toHaveCount(1);
  });
});

