// Merge-quarantine panel (card 77986602, owner pick C · Gates section + A's pointer on the Git tab).
//
// Drives a REAL quarantine end to end, no list mocking for the populated path: two registered projects (real
// git repos) plus a corrupt orphan latch file that boot's PASS 2 fans out to both, and an ordinary
// unconfirmed-kill raise on a repo in no project. Both are planted through the daemon's own writer while
// the isolated daemon is stopped, then a restart re-arms them. The clears go through the real
// `POST /internal/merge-quarantine/clear-by-path`, and the spec checks the panel prints the response's
// reason byte-for-byte, flags the co-occupant the response names, and drops each row once the server's own
// list no longer has it. A final restart proves nothing re-arms.
//
// ⛔ Runs on its OWN isolated daemon (fixtures/isolated-daemon.ts): quarantine state is daemon-wide and is
// only re-armed at boot, so it can't live on the shared `loomDaemon`.
//
// Set MQ_SHOTS_DIR to an absolute directory to save a screenshot of each state there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { ISOLATED_DAEMON_BOOT_TIMEOUT_MS, startIsolatedDaemon, type IsolatedDaemon } from "./fixtures/isolated-daemon";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED = path.join(__dirname, "fixtures", "merge-quarantine-seed.mjs");
const SHOTS = process.env.MQ_SHOTS_DIR;
const ORPHAN_ID = "0123456789abcdef01234567";
const SENTINEL = `mq-${Date.now().toString(36)}`; // fixture identity: another daemon's data can't carry it
const RAISE_REASON = `${SENTINEL}: cherry-pick of 3f9a2c1 could not be confirmed dead after a kill`;

let d: IsolatedDaemon;
let scratch: string;
let quarantineDir = "";
const repo: Record<"a" | "b" | "loose", string> = { a: "", b: "", loose: "" };
const projectId: Record<"a" | "b", string> = { a: "", b: "" };

test.describe.configure({ mode: "serial" });

function makeRepo(name: string): string {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
  execFileSync("git", ["init", "-q", dir]);
  git("config", "user.email", "e2e@loom.test");
  git("config", "user.name", "Loom E2E");
  writeFileSync(path.join(dir, "README.md"), `# ${name}\n`, "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: seed");
  return dir;
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  // The Atlas pane scrolls inside the page, so a tall section is clipped at the viewport: grow it for the shot.
  const before = page.viewportSize();
  await page.setViewportSize({ width: 1440, height: 2600 });
  await page.getByTestId("merge-quarantine-section").screenshot({ path: path.join(SHOTS, `${name}.png`) });
  if (before) await page.setViewportSize(before);
}

const section = (page: Page) => page.getByTestId("merge-quarantine-section");
const entry = (page: Page, repoPath: string) => section(page).locator(`[data-testid="merge-quarantine-entry"][data-repo-path="${repoPath.replace(/\\/g, "\\\\")}"]`);
const receipt = (page: Page, repoPath: string) => section(page).locator(`[data-testid="merge-quarantine-receipt"][data-repo-path="${repoPath.replace(/\\/g, "\\\\")}"]`);

async function openGates(page: Page) {
  await page.goto(d.baseURL + "/gates");
  await expect(section(page)).toBeVisible();
}

async function listedPaths(): Promise<string[]> {
  const r = await d.api("/internal/merge-quarantine/list");
  expect(r.status).toBe(200);
  return ((await r.json()) as { items: { repoPath: string }[] }).items.map((i) => i.repoPath).sort();
}

test.beforeAll(async () => {
  test.setTimeout(ISOLATED_DAEMON_BOOT_TIMEOUT_MS * 2 + 60_000);
  scratch = mkdtempSync(path.join(tmpdir(), "loom-e2e-mq-repos-"));
  d = await startIsolatedDaemon("merge-quarantine");
  repo.a = makeRepo(`${SENTINEL}-atlas`);
  repo.b = makeRepo(`${SENTINEL}-billing`);
  repo.loose = makeRepo(`${SENTINEL}-prototype`);
  for (const k of ["a", "b"] as const) {
    const r = await d.api("/api/projects", { method: "POST", body: { name: `${SENTINEL}-${k === "a" ? "Atlas" : "Billing"}`, repoPath: repo[k] } });
    expect(r.status, `create project ${k}: ${await r.clone().text()}`).toBeLessThan(300);
    projectId[k] = ((await r.json()) as { id: string }).id;
  }
});

test.afterAll(async () => {
  await d?.stop();
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test.beforeEach(async ({ context }) => {
  await context.addInitScript((token: string) => {
    try {
      localStorage.setItem("loom.setupWelcomeDismissed", "1");
      localStorage.setItem("loom.loopbackToken", token);
    } catch { /* storage unavailable */ }
  }, d.loopbackSecret);
});

test("with nothing quarantined, Gates shows the empty state and the Git tab shows no pointer", async ({ page }) => {
  expect(await listedPaths()).toEqual([]);
  await openGates(page);
  await expect(section(page).getByTestId("merge-quarantine-empty")).toContainText("No repo is quarantined");
  await expect(section(page).getByTestId("merge-quarantine-count")).toHaveCount(0);
  await shot(page, "1-empty");

  await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), projectId.a);
  await page.goto(d.baseURL + "/repository?tab=git");
  await expect(page.getByPlaceholder("new-branch-name")).toBeVisible();
  await expect(page.getByTestId("merge-quarantine-pointer")).toHaveCount(0);
});

test("a planted orphan latch + a raise re-arm at boot and list on Gates, grouped, with list-derived tags", async ({ page }) => {
  test.setTimeout(ISOLATED_DAEMON_BOOT_TIMEOUT_MS + 30_000);
  await d.restart((home) => {
    quarantineDir = execFileSync(process.execPath, [SEED], {
      env: {
        ...process.env, LOOM_HOME: home, LOOM_TEST: "1",
        LOOM_E2E_MQ_RAISES: JSON.stringify([{ repoPath: repo.loose, branch: "(batch fast-forward)", reason: RAISE_REASON, opId: "c3d9e7a1-0b4f-4e2d-9a6c-71f8b2e05d33" }]),
        LOOM_E2E_MQ_ORPHAN: ORPHAN_ID,
      },
      encoding: "utf8", timeout: 30_000,
    });
  });
  expect(existsSync(path.join(quarantineDir, `${ORPHAN_ID}.json`))).toBe(true);
  expect(await listedPaths(), "boot re-armed exactly the three planted repos").toEqual([repo.a, repo.b, repo.loose].sort());

  await openGates(page);
  await expect(section(page).getByTestId("merge-quarantine-count")).toHaveText("3 refuse merges");
  const group = section(page).getByTestId("merge-quarantine-orphan-group");
  await expect(group).toHaveAttribute("data-orphan-file", `${ORPHAN_ID}.json`);
  await expect(group).toContainText("2 repos still reference it");
  await expect(group.getByTestId("merge-quarantine-entry")).toHaveCount(2);
  await expect(entry(page, repo.a)).toContainText(`${SENTINEL}-Atlas`);
  await expect(entry(page, repo.a)).toContainText("Boot placeholder");
  await expect(entry(page, repo.a)).toContainText("Orphan latch file");
  // The raise is outside every project, and keeps its own recorded reason verbatim.
  const loose = entry(page, repo.loose);
  await expect(loose).toContainText("No project");
  await expect(loose).toContainText("Kill not confirmed");
  await expect(loose).toContainText("Not in any project");
  await expect(loose.getByTestId("merge-quarantine-reason")).toHaveText(RAISE_REASON);
  await shot(page, "2-populated");

  // The project chip narrows the section to that project's repos; the group still counts every reference.
  // The Gates filter chips are the aria-pressed buttons (the Atlas tree also has a button per project).
  await page.locator("button[aria-pressed]").filter({ hasText: new RegExp(`^${SENTINEL}-Billing$`) }).click();
  await expect(section(page).getByTestId("merge-quarantine-entry")).toHaveCount(1);
  await expect(entry(page, repo.b)).toBeVisible();
  await expect(section(page).getByTestId("merge-quarantine-orphan-group")).toContainText("2 repos still reference it · 1 shown by this filter");
});

test("the Git tab of an affected project shows the one-line pointer, which opens Gates", async ({ page }) => {
  await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), projectId.a);
  await page.goto(d.baseURL + "/repository?tab=git");
  const pointer = page.getByTestId("merge-quarantine-pointer");
  await expect(pointer).toContainText("1 repo in this project is quarantined.");
  if (SHOTS) await pointer.screenshot({ path: path.join(SHOTS, "3-git-pointer.png") });
  await pointer.getByRole("button", { name: "Open Gates" }).click();
  await expect(section(page)).toBeVisible();
  await expect(page).toHaveURL(/gates/);
});

test("Clear asks first: Keep it is focused, Escape and Keep it both cancel without calling the daemon", async ({ page }) => {
  let clears = 0;
  page.on("request", (r) => { if (r.url().includes("/clear-by-path")) clears++; });
  await openGates(page);
  const row = entry(page, repo.a);
  await row.getByRole("button", { name: "Clear…" }).click();
  const confirm = row.getByTestId("merge-quarantine-confirm");
  await expect(confirm).toContainText("Clear this quarantine?");
  await expect(confirm).toContainText("1 other repo still references it.");
  await expect(confirm.getByRole("button", { name: "Keep it" })).toBeFocused();
  await shot(page, "4-confirm");
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await row.getByRole("button", { name: "Clear…" }).click();
  await row.getByRole("button", { name: "Keep it" }).click();
  await expect(row.getByTestId("merge-quarantine-confirm")).toHaveCount(0);
  expect(clears).toBe(0);
  expect(await listedPaths()).toHaveLength(3);
});

test("a clear that never reaches the daemon says nothing changed and offers Try again", async ({ page }) => {
  await page.route("**/internal/merge-quarantine/clear-by-path", (r) => r.abort("failed"));
  await openGates(page);
  const row = entry(page, repo.loose);
  await row.getByRole("button", { name: "Clear…" }).click();
  await row.getByRole("button", { name: "Clear quarantine" }).click();
  await expect(row.getByTestId("merge-quarantine-clear-error")).toContainText("The clear didn't reach the daemon, so nothing changed");
  await expect(row.getByRole("button", { name: "Try again" })).toBeVisible();
  await shot(page, "5-clear-failed");
  expect(await listedPaths()).toHaveLength(3);
});

test("clearing one orphan claimant prints the response verbatim and flags the co-occupant it names", async ({ page }) => {
  await openGates(page);
  const row = entry(page, repo.a);
  await row.getByRole("button", { name: "Clear…" }).click();
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/clear-by-path") && r.request().method() === "POST"),
    row.getByRole("button", { name: "Clear quarantine" }).click(),
  ]);
  const body = (await res.json()) as { reason?: string; liftedRepoPaths: string[]; latchKept?: boolean; stillBlockedCoOccupants: { repoPath: string }[] };
  expect(body.liftedRepoPaths).toContain(repo.a);
  expect(body.latchKept, "the orphan file stays while B still references it").toBe(true);
  expect(body.stillBlockedCoOccupants.map((c) => c.repoPath)).toContain(repo.b);

  // The server's own list no longer has A, so its answer moves to a receipt; the reason is byte-for-byte.
  const r = receipt(page, repo.a);
  await expect(r).toBeVisible();
  const resp = r.getByTestId("merge-quarantine-response");
  await expect(resp).toHaveAttribute("data-headline", "Lifted");
  await expect(resp).toContainText("latchKept");
  expect(typeof body.reason).toBe("string");
  expect(await resp.locator('[data-field="reason"]').textContent()).toBe(body.reason);
  await expect(resp.locator('[data-field="stillBlockedCoOccupants"]')).toContainText(repo.b);
  await expect(entry(page, repo.a)).toHaveCount(0);
  await expect(entry(page, repo.b).getByTestId("merge-quarantine-flag")).toContainText(`by the clear of ${repo.a}`);
  await expect(section(page).getByTestId("merge-quarantine-orphan-group")).toContainText("1 repo still references it · cleared 1 of 2");
  expect(existsSync(path.join(quarantineDir, `${ORPHAN_ID}.json`))).toBe(true);
  await shot(page, "6-cleared-one-claimant");
});

test("clearing the last claimant deletes the orphan file, then the raise clears, and the section goes empty", async ({ page }) => {
  await openGates(page);
  for (const p of [repo.b, repo.loose]) {
    const row = entry(page, p);
    await row.getByRole("button", { name: "Clear…" }).click();
    await row.getByRole("button", { name: "Clear quarantine" }).click();
    await expect(receipt(page, p).getByTestId("merge-quarantine-response")).toHaveAttribute("data-headline", "Lifted");
    await expect(entry(page, p)).toHaveCount(0);
  }
  expect(existsSync(path.join(quarantineDir, `${ORPHAN_ID}.json`)), "the last clear deleted the orphan file").toBe(false);
  expect(await listedPaths()).toEqual([]);
  await expect(section(page).getByTestId("merge-quarantine-empty")).toBeVisible();
  await expect(section(page).getByTestId("merge-quarantine-count")).toHaveCount(0);
  await shot(page, "7-all-cleared");
  // Dismiss drops a receipt.
  await receipt(page, repo.b).getByRole("button", { name: "Dismiss" }).click();
  await expect(receipt(page, repo.b)).toHaveCount(0);
});

test("a restart after the clears arms nothing again", async ({ page }) => {
  test.setTimeout(ISOLATED_DAEMON_BOOT_TIMEOUT_MS + 30_000);
  await d.restart();
  expect(await listedPaths()).toEqual([]);
  await openGates(page);
  await expect(section(page).getByTestId("merge-quarantine-empty")).toBeVisible();
});

test("a refused list read shows the status and body, and Try again re-reads", async ({ page }) => {
  let refuse = true;
  await page.route("**/internal/merge-quarantine/list", (r) => (refuse ? r.fulfill({ status: 403, body: "forbidden", contentType: "text/plain" }) : r.continue()));
  await openGates(page);
  const err = section(page).getByTestId("merge-quarantine-error");
  await expect(err).toContainText("Couldn't load merge quarantines. The daemon answered 403 forbidden.");
  await expect(err).toContainText("This list only loads from the machine the daemon runs on.");
  await shot(page, "8-error");
  refuse = false;
  await err.getByRole("button", { name: "Try again" }).click();
  await expect(section(page).getByTestId("merge-quarantine-empty")).toBeVisible();
});

test("while the list loads, the section shows a loading skeleton", async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/internal/merge-quarantine/list", async (r) => { await held; await r.continue(); });
  await page.goto(d.baseURL + "/gates");
  await expect(section(page).getByTestId("merge-quarantine-loading")).toBeVisible();
  await shot(page, "9-loading");
  release();
  await expect(section(page).getByTestId("merge-quarantine-empty")).toBeVisible();
});
