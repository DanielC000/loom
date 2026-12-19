// Settings → Secret key (card 6ad95cfe): the key-missing state, the restore path ("Check now" notices the
// original file coming back), and the human-only type-to-confirm "Start a fresh key" that KEEPS every
// sealed row and flags it "re-enter" until it is saved again.
//
// ⛔ This spec deletes secret.key, so it runs on its OWN isolated daemon (fixtures/isolated-daemon.ts), never
// the shared `loomDaemon`: a concurrently-running spec on the shared daemon would see a key-missing daemon and
// fail for a reason that isn't its own. It imports Playwright's own `test`, not fixtures/daemon's, so the
// shared daemon is never even booted for it.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { ISOLATED_DAEMON_BOOT_TIMEOUT_MS, startIsolatedDaemon, type IsolatedDaemon } from "./fixtures/isolated-daemon";

const WORKSPACE_SETTINGS = "/home?tab=settings";
const SENTINEL = `sk-${randomUUID().slice(0, 8)}`; // fixture identity: a silent fallback to other data can't carry it

let d: IsolatedDaemon;
let keyPath: string;
let originalKey: Buffer;
const connIds: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(ISOLATED_DAEMON_BOOT_TIMEOUT_MS + 30_000);
  d = await startIsolatedDaemon("secret-key");
  keyPath = path.join(d.loomHome, "secret.key");
  for (const name of [`${SENTINEL}-forge-ci`, `${SENTINEL}-error-feed`]) {
    const r = await d.api("/api/connections", { method: "POST", body: { name, host: "api.example.com", authScheme: "api-key", secret: `secret-for-${name}` } });
    expect(r.status, `seeding connection ${name}: ${await r.clone().text()}`).toBe(201);
    connIds.push(((await r.json()) as { id: string }).id);
  }
  expect(existsSync(keyPath), "the first save created this daemon's own key").toBe(true);
  originalKey = readFileSync(keyPath);
});

test.afterAll(async () => { await d?.stop(); });

test.beforeEach(async ({ context }) => {
  await context.addInitScript((token: string) => {
    try {
      localStorage.setItem("loom.setupWelcomeDismissed", "1");
      localStorage.setItem("loom.loopbackToken", token);
    } catch { /* storage unavailable */ }
  }, d.loopbackSecret);
});

const panel = (page: Page) => page.getByTestId("secret-key-panel");
async function openSettings(page: Page) {
  await page.goto(d.baseURL + WORKSPACE_SETTINGS);
  await expect(page.getByTestId("settings-section-secret-key")).toBeVisible();
}

test("a missing key shows what is stranded and restore-first steps; Check now notices the original coming back", async ({ page }) => {
  rmSync(keyPath);
  await openSettings(page);
  await expect(panel(page)).toHaveAttribute("data-state", "missing");
  await expect(panel(page).getByText("Missing", { exact: true })).toBeVisible();
  await expect(panel(page).getByText("<LOOM_HOME>/secret.key").first()).toBeVisible();
  await expect(page.getByTestId("secret-key-tile-connection")).toContainText("2");
  await expect(panel(page).getByText("Put the original key back")).toBeVisible();
  await expect(page.getByTestId("settings-index-secret-key-dot")).toBeVisible();
  // The fresh-key confirm stays CLOSED until the owner opens the "lost for good" disclosure.
  await expect(page.getByTestId("fresh-key-disclosure")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("fresh-key-confirm")).toHaveCount(0);
  // A connection save is refused while the key is missing — with the restore-first message, never a new key.
  const refused = await d.api("/api/connections", { method: "POST", body: { name: `${SENTINEL}-new`, host: "api.example.com", authScheme: "api-key", secret: "x" } });
  expect(refused.status).toBe(409);
  expect(existsSync(keyPath)).toBe(false);

  // Restore the ORIGINAL key, press Check now: the panel flips to Present with nothing to re-enter.
  writeFileSync(keyPath, originalKey);
  await page.getByTestId("secret-key-check-now").click();
  await expect(panel(page)).toHaveAttribute("data-state", "present");
  await expect(page.getByTestId("secret-key-reenter-summary")).toHaveCount(0);
  await expect(page.getByTestId("settings-index-secret-key-dot")).toHaveCount(0);
});

// Card 832463ae: the shell banner (direction A). Runs BEFORE the fresh-key test, which loses the original key.
test("a missing key raises the shell banner on every page; it links to Settings and clears by itself once the key is back", async ({ page }) => {
  rmSync(keyPath);
  await page.goto(d.baseURL + "/");
  const banner = page.getByTestId("secret-key-banner");
  await expect(banner).toHaveAttribute("data-state", "missing");
  await expect(banner).toContainText("Stored credentials can't be read: the secret key file is missing.");
  await expect(banner).toContainText("2 secrets on this daemon are sealed"); // the fixture's own two connections
  await expect(banner).toContainText("<LOOM_HOME>/secret.key");
  const status = (await (await d.api("/api/secret-key")).json()) as { state: string; missingSince: string | null };
  expect(status.state).toBe("missing");
  expect(status.missingSince, "the daemon reports the episode's onset").not.toBeNull();
  await expect(page.getByTestId("secret-key-banner-meta")).toContainText("Missing since");
  // A broken state with one fix: no dismiss while the key is missing.
  await expect(page.getByTestId("secret-key-banner-dismiss")).toHaveCount(0);

  // The link lands on Workspace Settings, scrolled to the Secret key section (the banner stays up there too).
  await page.getByTestId("secret-key-banner-open").click();
  await expect(page).toHaveURL(/tab=settings&section=secret-key/);
  await expect(page.getByTestId("settings-section-secret-key")).toBeInViewport();
  await expect(page.getByTestId("settings-index-secret-key")).toHaveAttribute("aria-current", "location");
  await expect(panel(page)).toHaveAttribute("data-state", "missing");
  await expect(banner).toHaveAttribute("data-state", "missing");

  // ANOTHER machine's key comes back (right shape, wrong bytes): the file is found, but nothing it seals reads,
  // so the banner warns and never claims "read again".
  writeFileSync(keyPath, randomBytes(32));
  await page.getByTestId("secret-key-banner-check").click();
  await expect(banner).toHaveAttribute("data-state", "wrong-key");
  await expect(banner).toContainText("Secret key file found, but 2 of 2 secrets can't be read with it.");
  await expect(banner).not.toContainText("read again");
  await expect(page.getByTestId("secret-key-banner-open")).toBeVisible();
  const wrong = (await (await d.api("/api/secret-key")).json()) as { missingSince: string | null };
  expect(wrong.missingSince, "the file is present, so the missing episode closed").toBeNull();

  // The ORIGINAL key replaces it: the same line, derived from the status, now says the secrets read again.
  writeFileSync(keyPath, originalKey);
  await page.getByTestId("secret-key-banner-check").click();
  await expect(banner).toHaveAttribute("data-state", "restored");
  await expect(banner).toContainText("Secret key found.");
  await expect(banner).toContainText("All 2 secrets read again.");
  const after = (await (await d.api("/api/secret-key")).json()) as { state: string; missingSince: string | null };
  expect(after.missingSince, "the episode cleared without a restart").toBeNull();
  await page.getByTestId("secret-key-banner-dismiss").click();
  await expect(banner).toHaveCount(0);
});

// Card ffd3b52e: a key file that is PRESENT but unreadable raises the same banner, in the same layout, with its
// own copy. Also runs BEFORE the fresh-key test.
test("a wrong-length key file raises the unreadable banner (same layout, no fresh-key offer) and clears once a valid key is back", async ({ page }) => {
  writeFileSync(keyPath, randomBytes(5)); // present, but not a 32-byte key
  await page.goto(d.baseURL + "/");
  const banner = page.getByTestId("secret-key-banner");
  await expect(banner).toHaveAttribute("data-state", "unreadable");
  await expect(banner).toHaveAttribute("data-reason", "wrong-length");
  await expect(banner).toContainText("Stored credentials can't be read: the secret key file is the wrong length.");
  await expect(banner).toContainText("2 secrets on this daemon are sealed");
  await expect(banner).toContainText("<LOOM_HOME>/secret.key");
  await expect(banner).not.toContainText(d.loomHome);
  await expect(page.getByTestId("secret-key-banner-meta")).toContainText("Unreadable since");
  await expect(page.getByTestId("secret-key-banner-dismiss")).toHaveCount(0);
  await expect(page.getByTestId("secret-key-banner-open")).toBeVisible();
  const status = (await (await d.api("/api/secret-key")).json()) as { state: string; missingSince: string | null; canStartFresh: boolean; unusable: { reason: string } | null };
  expect(status.state).toBe("unreadable");
  expect(status.unusable?.reason).toBe("wrong-length");
  expect(status.missingSince, "missingSince keeps its meaning: null unless the file is missing").toBeNull();
  expect(status.canStartFresh, "a fresh key is never offered over an unreadable file").toBe(false);

  writeFileSync(keyPath, originalKey);
  await page.getByTestId("secret-key-banner-check").click();
  await expect(banner).toHaveAttribute("data-state", "restored");
  await expect(banner).toContainText("All 2 secrets read again.");
  await expect(banner).toContainText("Sessions started without it get their credentials on their next resume.");
  await expect(banner).not.toContainText("while it was missing");
  await page.getByTestId("secret-key-banner-dismiss").click();
  await expect(banner).toHaveCount(0);
});

test("starting a fresh key needs the exact phrase, keeps every row, and flags each one re-enter until it is saved again", async ({ page }) => {
  rmSync(keyPath);
  await openSettings(page);
  await expect(panel(page)).toHaveAttribute("data-state", "missing");

  await page.getByTestId("fresh-key-disclosure").click();
  const confirm = page.getByTestId("fresh-key-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("these 2 secrets permanently unreadable");
  await expect(confirm).toContainText(`${SENTINEL}-forge-ci`);
  await expect(confirm).toContainText(`${SENTINEL}-error-feed`);
  const start = page.getByTestId("fresh-key-start");
  const phrase = page.getByTestId("fresh-key-phrase");
  await expect(start).toBeDisabled();
  await phrase.fill("start a fresh");
  await expect(start).toBeDisabled();
  await phrase.fill("Start a fresh key");
  await expect(start).toBeDisabled();
  // "Keep looking" closes it and clears the typed phrase.
  await page.getByRole("button", { name: "Keep looking for the original" }).click();
  await expect(confirm).toHaveCount(0);
  await page.getByTestId("fresh-key-disclosure").click();
  await expect(page.getByTestId("fresh-key-phrase")).toHaveValue("");
  await page.getByTestId("fresh-key-phrase").fill("start a fresh key");
  await expect(start).toBeEnabled();
  await start.click();

  await expect(panel(page)).toHaveAttribute("data-state", "present");
  await expect(page.getByTestId("secret-key-reenter-summary")).toContainText("2 secrets");
  // The owner just started the fresh key: the shell shows no "found / read again" line over it.
  await expect(page.getByTestId("secret-key-banner")).toHaveCount(0);
  await expect(page.getByText("read again")).toHaveCount(0);
  await expect(page.getByTestId("reenter-tile-connection")).toContainText("2");
  expect(existsSync(keyPath)).toBe(true);
  expect(Buffer.compare(readFileSync(keyPath), originalKey), "a NEW key was created").not.toBe(0);

  // Nothing was deleted: both connections are still listed, each flagged where it lives.
  const conns = (await (await d.api("/api/connections")).json()) as { id: string }[];
  expect(connIds.every((id) => conns.some((c) => c.id === id))).toBe(true);
  for (const id of connIds) await expect(page.getByTestId(`reenter-${id}`)).toBeVisible();

  // Re-entering one secret clears ITS flag only (derived by the daemon from the current key).
  const re = await d.api(`/api/connections/${connIds[0]}`, { method: "PATCH", body: { secret: "re-entered" } });
  expect(re.status).toBe(200);
  await page.reload();
  await expect(page.getByTestId("settings-section-secret-key")).toBeVisible();
  await expect(page.getByTestId(`reenter-${connIds[0]}`)).toHaveCount(0);
  await expect(page.getByTestId(`reenter-${connIds[1]}`)).toBeVisible();
  await expect(page.getByTestId("reenter-tile-connection")).toContainText("1");
});
