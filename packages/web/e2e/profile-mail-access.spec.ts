// Card dd0f334b — the Profiles editor's read-only Thunderbird mail-access picker.
//
// A human ticks the mail folders a session under this rig may READ. The folder list comes from the daemon's
// `GET /api/mail/thunderbird`, which reads a SYNTHETIC profile (example.test names, empty mbox files) the
// `loomDaemon` fixture builds and hands to the daemon through the human-only LOOM_THUNDERBIRD_PROFILE override —
// the owner's real Thunderbird profile is never read.
//
// Proves: the control is off by default and carries the privacy warning; enabling it lists the account with its
// detected store format and nested folders; ticking folders and saving persists EXACTLY those folders (a folder
// left unticked is absent from the stored allowlist); unticking everything and saving clears it; the control is
// unavailable on the codex harness (v1 is claude-only).
import { expect, openActorsProfile, test } from "./fixtures/daemon";

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface StoredProfile { id: string; name: string; mailAccess?: { folders: { account: string; path: string }[] } | null }

const ACCOUNT = "imap:alice@imap.example.test";
const seeded: { baseURL: string; id: string }[] = [];

// A leaked profile would show up in every later spec's profile list on this worker-scoped daemon — clean up loudly.
test.afterEach(async () => {
  for (const { baseURL, id } of seeded.splice(0, seeded.length)) {
    const res = await fetch(`${baseURL}/api/profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`cleanup: DELETE profile ${id} -> ${res.status}: ${await res.text()}`);
  }
});

test.describe("profile mail access picker", () => {
  test("pick folders → saved exactly; untick all → cleared", async ({ page, loomDaemon }) => {
    const base = loomDaemon.baseURL;
    const created = await apiJson<StoredProfile>(`${base}/api/profiles`, { method: "POST", body: JSON.stringify({ name: `Mail Rig ${Date.now()}`, role: "worker" }) });
    seeded.push({ baseURL: base, id: created.id });
    expect(created.mailAccess ?? null).toBeNull();

    await openActorsProfile(page, base, created.name);

    const toggle = page.getByTestId("profile-mail-access-toggle");
    await expect(toggle).not.toBeChecked();
    // The plain warning is on screen even while the control is off, and no folder list is rendered yet.
    await expect(page.getByTestId("profile-mail-access-warning")).toContainText("model provider");
    await expect(page.getByTestId("profile-mail-access-warning")).toContainText("private");
    await expect(page.getByTestId(`profile-mail-account-${ACCOUNT}`)).toHaveCount(0);

    await toggle.check();
    // The account and its DETECTED store format are shown, with the folders nested via .sbd on disk.
    await expect(page.getByTestId(`profile-mail-account-${ACCOUNT}`)).toBeVisible();
    await expect(page.getByTestId(`profile-mail-store-${ACCOUNT}`)).toContainText("mbox store");
    const inbox = page.getByTestId(`profile-mail-folder-${ACCOUNT}::INBOX`);
    const receipts = page.getByTestId(`profile-mail-folder-${ACCOUNT}::INBOX/Receipts`);
    const secret = page.getByTestId(`profile-mail-folder-${ACCOUNT}::Secret`);
    await expect(inbox).toBeVisible();
    await expect(receipts).toBeVisible();
    await expect(secret).toBeVisible();
    // Nothing is ticked by default: enabling the capability grants NO folder until the human picks one.
    await expect(inbox).not.toBeChecked();
    await expect(secret).not.toBeChecked();

    await inbox.check();
    await receipts.check();
    await expect(page.getByTestId("profile-mail-access-count")).toContainText("2 folders");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
    await expect(page.getByTestId("profile-save-error")).toHaveCount(0);

    // The STORE is the proof (never the UI's own state): exactly the two ticked folders, and NOT Secret.
    const stored = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(created.id)}`);
    expect(stored.mailAccess?.folders.map((f) => `${f.account}|${f.path}`).sort()).toEqual([`${ACCOUNT}|INBOX`, `${ACCOUNT}|INBOX/Receipts`]);
    expect(JSON.stringify(stored.mailAccess)).not.toContain("Secret");

    // Reload: the picker re-seeds from the store with the same two folders ticked.
    await openActorsProfile(page, base, created.name);
    await expect(page.getByTestId("profile-mail-access-toggle")).toBeChecked();
    await expect(page.getByTestId(`profile-mail-folder-${ACCOUNT}::INBOX/Receipts`)).toBeChecked();
    await expect(page.getByTestId(`profile-mail-folder-${ACCOUNT}::Secret`)).not.toBeChecked();

    // Untick everything: an empty selection is NO access (stored as none), not an empty-but-present grant.
    await page.getByTestId(`profile-mail-folder-${ACCOUNT}::INBOX`).uncheck();
    await page.getByTestId(`profile-mail-folder-${ACCOUNT}::INBOX/Receipts`).uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
    const cleared = await apiJson<StoredProfile>(`${base}/api/profiles/${encodeURIComponent(created.id)}`);
    expect(cleared.mailAccess ?? null).toBeNull();
  });

  test("the control is unavailable on the codex harness", async ({ page, loomDaemon }) => {
    const base = loomDaemon.baseURL;
    const created = await apiJson<StoredProfile>(`${base}/api/profiles`, { method: "POST", body: JSON.stringify({ name: `Mail Codex ${Date.now()}`, role: "worker" }) });
    seeded.push({ baseURL: base, id: created.id });
    await openActorsProfile(page, base, created.name);
    await expect(page.getByTestId("profile-mail-access-toggle")).toBeEnabled();
    await page.getByTestId("harness-card-codex").click();
    await expect(page.getByTestId("profile-mail-access-toggle")).toBeDisabled();
    await expect(page.getByTestId("profile-mail-access-warning")).toContainText("codex");
  });

  test("the folder-list endpoint serves names only (no path, no message)", async ({ loomDaemon }) => {
    const body = await apiJson<{ profileFound: boolean; accounts: { id: string; storeType: string; folders: string[] }[] }>(`${loomDaemon.baseURL}/api/mail/thunderbird`);
    expect(body.profileFound).toBe(true);
    expect(body.accounts.map((a) => a.id)).toEqual([ACCOUNT]);
    expect(body.accounts[0]!.folders.sort()).toEqual(["INBOX", "INBOX/Receipts", "Secret"]);
    expect(JSON.stringify(body)).not.toMatch(/thunderbird-profile|prefs\.js|[A-Za-z]:\\/);
  });
});
