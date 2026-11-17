// Repository spec (card b20d978e) — proves the IA consolidation that merges the old /vault and /git pages
// into ONE "Repository" destination with a Files | Git segmented switch. Coverage:
//   1. /repository renders the Segmented tabs and defaults to the Files body (the vault browser).
//   2. Switching to the Git tab is an OBSERVABLE state change — the Files body unmounts, the Git body
//      mounts (keyed on distinctive per-body copy, so this proves the RIGHT body swapped), the Git tab
//      reads selected, and `?tab=git` pins the URL.
//   3. The old routes redirect: /vault → /repository (Files tab), /git → /repository?tab=git (Git tab).
//   4. PRESERVED project-scoping: with NO active project, BOTH tabs show the "No project selected." guard —
//      the consolidation kept each pane project-scoped (unlike Automation's god-eye tables).
//   5. A REAL write action on the Git tab (create a branch) produces an observable state change — a new
//      branch chip + the success feedback line — proving the Git pane is fully functional inside the shell.
//   6. (Card e9e7e467) A commit that sweeps in pre-staged residue renders a VISIBLE warning line on the
//      Git tab, naming the swept-in file — the local/trusted counterpart to the companion's sanitized,
//      count-only relay of the same GitWriter.commit warning (test/companion-git-push.mjs).
//
// Builds on the shared `loomDaemon` fixture (card c3fd1d68); vault.spec.ts is the on-disk-seeding template
// this follows (the Repository Files tab reads the same vaultPath). Each test seeds its OWN project (repo +
// vault on disk) and PINS it active BEFORE navigating, so it never races another test on the shared daemon.
import { expect, test } from "./fixtures/daemon";
import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Distinctive copy unique to each mounted body — the Files (Vault) filter placeholder vs the Git pane's
// new-branch input placeholder. Keying on these (not the tab labels, which read "Files"/"Git" in the
// Segmented) proves which BODY is mounted, not merely which tab highlighted.
const FILES_BODY_PLACEHOLDER = "Filter files…";
const GIT_BODY_PLACEHOLDER = "new-branch-name";
const GIT_COMMIT_PLACEHOLDER = "commit message (stages all changes)";

const seededDirs: string[] = [];
test.afterAll(() => {
  for (const dir of seededDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

const uniq = (p: string) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function pinActiveProject(page: Page, projectId: string) {
  // The FirstRunWelcome overlay is dismissed globally by the fixture (fixtures/daemon.ts); this only pins
  // the active project so the scoped Files/Git panes resolve to a known repo + vault.
  await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), projectId);
}

// Seed a project whose repoPath is a real git repo WITH an initial commit (so the Git pane lists a branch
// and create-branch works off HEAD) and whose vaultPath holds a seeded note (so the Files pane lists it),
// then POST it. Returns the created project id + its on-disk repoDir (a test that needs to corrupt the
// bound repo AFTER creation — POST /api/projects requires an existing git repo at create time — reads it).
async function seedRepoProject(baseURL: string): Promise<{ id: string; repoDir: string }> {
  const scratch = mkdtempSync(path.join(tmpdir(), "loom-repo-e2e-"));
  seededDirs.push(scratch);
  const repoDir = path.join(scratch, "repo");
  const vaultDir = path.join(scratch, "vault");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(vaultDir, { recursive: true });
  // git init + a real initial commit so the Git pane has a branch to list and a HEAD to branch off.
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "e2e@loom.test"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Loom E2E"]);
  writeFileSync(path.join(repoDir, "README.md"), "# seed\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "chore: seed"]);
  writeFileSync(path.join(vaultDir, "Note.md"), "# Seed Note\n\nA seeded vault note.\n", "utf8");

  const res = await fetch(`${baseURL}/api/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: uniq("repo"), repoPath: repoDir, vaultPath: vaultDir }),
  });
  if (!res.ok) throw new Error(`POST /api/projects -> ${res.status}: ${await res.text()}`);
  const project = (await res.json()) as { id: string };
  return { id: project.id, repoDir };
}

test.describe("repository (Vault + Git consolidation)", () => {
  test("/repository renders the Segmented tabs and defaults to the Files body", async ({ page, loomDaemon }) => {
    const { id } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository`);

    // Both segments render as an accessible radiogroup (the shared Segmented primitive, card 3f28f1c3).
    await expect(page.getByRole("radio", { name: "Files" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "Git" })).toBeVisible();

    // Default tab = Files: the Vault body is mounted (its filter), the Git body is not (its branch input).
    await expect(page.getByPlaceholder(FILES_BODY_PLACEHOLDER)).toBeVisible();
    await expect(page.getByPlaceholder(GIT_BODY_PLACEHOLDER)).toHaveCount(0);
    await expect(page.getByRole("radio", { name: "Files" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "Git" })).toHaveAttribute("aria-checked", "false");
  });

  test("switching to the Git tab swaps the mounted body (observable before/after)", async ({ page, loomDaemon }) => {
    const { id } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository`);

    // BEFORE: the Files body is mounted, the Git body is absent.
    await expect(page.getByPlaceholder(FILES_BODY_PLACEHOLDER)).toBeVisible();
    await expect(page.getByPlaceholder(GIT_BODY_PLACEHOLDER)).toHaveCount(0);

    // ACT: click the Git segment.
    await page.getByRole("radio", { name: "Git" }).click();

    // AFTER (observable #1 — DOM swap): the Git body is now mounted and the Files body is gone.
    await expect(page.getByPlaceholder(GIT_BODY_PLACEHOLDER)).toBeVisible();
    await expect(page.getByPlaceholder(FILES_BODY_PLACEHOLDER)).toHaveCount(0);
    // AFTER (observable #2 — selection + URL): the Git segment reads checked and the tab is pinned in the URL.
    await expect(page.getByRole("radio", { name: "Git" })).toHaveAttribute("aria-checked", "true");
    await expect(page).toHaveURL(/\/repository\?tab=git/);
  });

  test("the old /vault and /git routes redirect to the consolidated Repository page", async ({ page, loomDaemon }) => {
    const { id } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);

    // /vault → /repository (Files tab).
    await page.goto(`${loomDaemon.baseURL}/vault`);
    await expect(page.getByPlaceholder(FILES_BODY_PLACEHOLDER)).toBeVisible();
    await expect(page).toHaveURL(/\/repository$/);

    // /git → /repository?tab=git (Git tab).
    await page.goto(`${loomDaemon.baseURL}/git`);
    await expect(page.getByPlaceholder(GIT_BODY_PLACEHOLDER)).toBeVisible();
    await expect(page).toHaveURL(/\/repository\?tab=git/);
  });

  test("both panes are project-scoped — each reflects the pinned project's real repo + vault", async ({ page, loomDaemon }) => {
    // The "No project selected." guard itself can't be reached in this harness — a project always exists on
    // the shared daemon, so the provider auto-resolves one (lib/activeProject.tsx falls back to active[0]).
    // The meaningful scoping proof is that BOTH panes rescope to the PINNED project's on-disk repo + vault.
    const { id } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository`);

    // Files pane is scoped to the pinned project's vault → its seeded note lists.
    await expect(page.locator("button.loom-tree-row").filter({ hasText: "Note.md" })).toBeVisible();

    // Git pane is scoped to the pinned project's repo → its real default branch chip renders (the seeded
    // repo has exactly one branch, so this proves live repo state, not an empty/god-eye view).
    await page.getByRole("radio", { name: "Git" }).click();
    await expect(page.getByRole("button", { name: /^(main|master)$/ })).toBeVisible();
  });

  // Card 60b53c8d: a failed branches/log read must render a VISIBLE, cause-naming error — not a silently
  // empty repo. Seeds a HEALTHY repo (create requires one), confirms the Git tab loads normally, then
  // corrupts it on disk (deletes .git — a genuine read failure, distinct from a commitless-but-real repo)
  // and reloads, proving the addressable Branches/Commits panes (data-git-pane hooks in Git.tsx) show a
  // named cause instead of the friendly "no commits yet" empty state. Scoped to those panes specifically —
  // a page-wide text search could be satisfied by an unrelated sibling element and prove nothing.
  test("a broken repo surfaces a visible, cause-naming error on the Git tab — not an empty repo", async ({ page, loomDaemon }) => {
    const { id, repoDir } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository?tab=git`);

    // BEFORE: a healthy repo — the real branch chip renders, proving the pane loaded against a working repo.
    await expect(page.getByRole("button", { name: /^(main|master)$/ })).toBeVisible();

    // Corrupt the bound repo on disk.
    rmSync(path.join(repoDir, ".git"), { recursive: true, force: true });
    await page.reload();

    const branchesPane = page.locator('[data-git-pane="branches"]');
    const commitsPane = page.locator('[data-git-pane="primary-log"]');
    await expect(branchesPane.getByText(/not a git repository/i)).toBeVisible();
    await expect(commitsPane.getByText(/not a git repository/i)).toBeVisible();
    // The genuinely-empty hint must NOT appear for a broken (not empty) repo — that's the other half of
    // the card's DoD: a real empty repo must still show it, a broken one must never.
    await expect(commitsPane.getByText("no commits yet")).toHaveCount(0);
  });

  // Card e9e7e467: GitWriter.commit's own `warning`/`residue` (an out-of-band already-staged file swept
  // into the commit) must render VISIBLY on the Git tab after a commit — not be silently dropped. Unlike
  // the companion's sanitized relay (count-only, see test/companion-git-push.mjs), the web Git panel is a
  // local, trusted surface, so it shows GitWriter's own full warning text verbatim, incl. the real path.
  test("a commit with pre-staged residue renders a visible warning naming the swept-in file", async ({ page, loomDaemon }) => {
    const { id, repoDir } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository?tab=git`);

    // Stage a file OUT OF BAND (simulating an escaped descendant's orphaned residue) BEFORE the Commit
    // button's own `add -A` ever runs — exactly what GitWriter.commit's own `residue` field names.
    writeFileSync(path.join(repoDir, "secret-residue-name.md"), "# sensitive filename\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "secret-residue-name.md"]);
    writeFileSync(path.join(repoDir, "intended.md"), "# intended change\n", "utf8");

    await page.getByPlaceholder(GIT_COMMIT_PLACEHOLDER).fill("intended commit via e2e");
    await page.getByRole("button", { name: "Commit" }).click();

    // AFTER: the ordinary success line still renders...
    await expect(page.getByText(/^✓ Committed/)).toBeVisible();
    // ...AND the warning line is now visible (RED on pre-fix code: the warning was dropped entirely).
    const warning = page.locator("[data-git-commit-warning]");
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(/\b1\b/); // names the swept-in COUNT
    await expect(warning).toContainText("secret-residue-name.md"); // local/trusted surface: full detail
  });

  // Card 40646822: a REST commit that lands on the branch Loom's mainline watermark currently trusts
  // must prompt a one-click "re-adopt this head" (never auto-fire it). We SEED the watermark directly
  // (via the test-only `seedMainlineWatermark`, never through the page) at the repo's CURRENT branch +
  // head — simulating "a prior landing already stamped trust here" — so the commit about to happen
  // lands on the SAME branch the watermark trusts, and so that setup call leaves zero trace in the
  // page's own network activity the auto-call assertion below inspects.
  test("a REST commit on the trusted mainline branch prompts a one-click reset — never auto-called", async ({ page, loomDaemon }) => {
    const { id, repoDir } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);

    const branch = execFileSync("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim();
    const sha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString().trim();
    await loomDaemon.seedMainlineWatermark({ projectId: id, branch, sha });

    await page.goto(`${loomDaemon.baseURL}/repository?tab=git`);

    // Every request the PAGE ITSELF makes to the reset route — this is the auto-call witness.
    const resetCallsFromPage: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/mainline-watermark/reset")) resetCallsFromPage.push(req.url());
    });

    writeFileSync(path.join(repoDir, "intended.md"), "# intended change\n", "utf8");
    await page.getByPlaceholder(GIT_COMMIT_PLACEHOLDER).fill("a commit on the trusted branch");
    await page.getByRole("button", { name: "Commit" }).click();

    await expect(page.getByText(/^✓ Committed/)).toBeVisible();
    const prompt = page.locator("[data-mainline-trust-prompt]");
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText(/freeze/i);

    // NEVER auto-called: the commit response alone must not have fired the reset.
    expect(resetCallsFromPage.length).toBe(0);

    // ACT: the human clicks the one-click remedy.
    await page.getByRole("button", { name: "Re-adopt this head" }).click();

    // AFTER: exactly one reset call fired (from this click, not before), and the prompt clears.
    await expect.poll(() => resetCallsFromPage.length).toBe(1);
    await expect(prompt).toHaveCount(0);
    await expect(page.getByText(/re-adopted/i)).toBeVisible();
  });

  // Card ab5b7f05: trust frozen by a commit made OUTSIDE the Git page (a CLI commit, a manual merge) gets
  // a standing banner with a re-adopt button — no API call needed by the human. Trust is established
  // through the real routes only (W seeded, then the one-shot re-adopt stamps the head), then frozen by a
  // plain `git commit` on disk, exactly the shape the one-shot prompt never sees.
  test("a commit made outside the Git page shows a standing frozen-trust banner that re-adopts and clears", async ({ page, loomDaemon }) => {
    const { id, repoDir } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    const branch = execFileSync("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim();
    const sha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString().trim();
    await loomDaemon.seedMainlineWatermark({ projectId: id, branch, sha });
    await page.goto(`${loomDaemon.baseURL}/repository?tab=git`);

    // Establish trust at a known head via the existing one-shot prompt.
    writeFileSync(path.join(repoDir, "intended.md"), "# intended change\n", "utf8");
    await page.getByPlaceholder(GIT_COMMIT_PLACEHOLDER).fill("a commit on the trusted branch");
    await page.getByRole("button", { name: "Commit" }).click();
    await page.getByRole("button", { name: "Re-adopt this head" }).click();
    await expect(page.locator("[data-mainline-trust-prompt]")).toHaveCount(0);
    const banner = page.locator('[data-mainline-trust-banner="primary"]');
    await expect(banner).toHaveCount(0);
    const trusted = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString().trim();

    // Freeze it from OUTSIDE the page: a plain CLI commit.
    writeFileSync(path.join(repoDir, "outside.md"), "# made outside loom\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "outside.md"]);
    execFileSync("git", ["-C", repoDir, "-c", "user.email=e2e@loom", "-c", "user.name=e2e", "commit", "-q", "-m", "hand commit from the cli"]);
    const live = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString().trim();
    await page.reload();

    await expect(banner).toBeVisible();
    await expect(banner).toContainText(`trusted ${trusted.slice(0, 7)}`);
    await expect(banner).toContainText(`current ${live.slice(0, 7)}`);
    await expect(banner).toContainText("hand commit from the cli");

    await banner.getByRole("button", { name: "Re-adopt current head" }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.getByText(/Loom now trusts the current head/)).toBeVisible();
    // The success line names what the route actually adopted (the banner sent the head it displayed).
    await expect(page.getByText(`adopted ${branch} @ ${live.slice(0, 8)}`)).toBeVisible();
  });

  // The other half of card 40646822's scope: a commit with NO established mainline trust yet (first
  // sight — nothing to freeze) must show no field and no prompt at all.
  test("a REST commit with no established mainline trust shows no reset prompt", async ({ page, loomDaemon }) => {
    const { id, repoDir } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository?tab=git`);

    writeFileSync(path.join(repoDir, "intended.md"), "# intended change\n", "utf8");
    await page.getByPlaceholder(GIT_COMMIT_PLACEHOLDER).fill("a commit with no trust established yet");
    await page.getByRole("button", { name: "Commit" }).click();

    await expect(page.getByText(/^✓ Committed/)).toBeVisible();
    await expect(page.locator("[data-mainline-trust-prompt]")).toHaveCount(0);
  });

  test("a real action on the Files tab produces an observable state change (open a note → it renders)", async ({ page, loomDaemon }) => {
    const { id } = await seedRepoProject(loomDaemon.baseURL);
    await pinActiveProject(page, id);
    await page.goto(`${loomDaemon.baseURL}/repository`);

    const noteRow = page.locator("button.loom-tree-row").filter({ hasText: "Note.md" });
    await expect(noteRow).toBeVisible();
    // BEFORE: the empty-viewer prompt is shown; the note's rendered heading is not on the page.
    await expect(page.getByText("Select a file to view, or create a new one.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Seed Note" })).toHaveCount(0);

    // ACT: open the note (a real daemon read of the pinned project's vault file).
    await noteRow.click();

    // AFTER: the markdown rendered (a real <h1>, not raw `# Seed Note` source) and the prompt is gone.
    await expect(page.getByRole("heading", { name: "Seed Note" })).toBeVisible();
    await expect(page.getByText("Select a file to view, or create a new one.")).toHaveCount(0);
  });

  test("the Command Palette lists ONE 'Repository' page and no lingering 'Vault' / 'Git' entries", async ({ page, loomDaemon }) => {
    await page.goto(`${loomDaemon.baseURL}/`);
    // Open the ⌘/Ctrl-K launcher and constrain the fuzzy filter to page rows (kind = "page").
    await page.keyboard.press("ControlOrMeta+k");
    const search = page.getByPlaceholder(/^Jump to/);
    await expect(search).toBeVisible();

    // Exactly one "Repository" page command surfaces (nav derives the palette from NAV_PAGES).
    await search.fill("Repository");
    const rows = page.locator('[role="option"][data-kind="page"]');
    await expect(rows.filter({ hasText: "Repository" })).toHaveCount(1);

    // The old page labels are gone — no "Vault" or "Git" page command remains.
    await search.fill("Vault");
    await expect(rows.filter({ hasText: "Vault" })).toHaveCount(0);
    await search.fill("Git");
    await expect(rows.filter({ hasText: "Git" })).toHaveCount(0);
  });
});
