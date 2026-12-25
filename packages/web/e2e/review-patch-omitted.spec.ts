// The review surface when the daemon leaves the patch out (card 037f646f): it says why and what to do, and
// claims nothing about changes it never saw. The diff answer is canned by `page.route`; no real claude spawns.
import { randomUUID } from "node:crypto";
import { expect, test, type LoomDaemon, type Page } from "./fixtures/daemon";

async function openReview(page: Page, loomDaemon: LoomDaemon, patchOmitted: object) {
  const short = `o${Math.random().toString(36).slice(2, 9)}`.slice(0, 8);
  const mgr = await loomDaemon.seedLiveSession({ role: "manager", agentName: `PatchOmittedMgr-${short}` });
  const wkr = await loomDaemon.seedLiveSession({
    project: mgr.project, agentId: mgr.agentId, role: "worker", id: `${short}-${randomUUID()}`,
    parentSessionId: mgr.sessionId, branch: `loom/patch-omitted-${short}`,
    task: { title: `patch-omitted-${short}` },
  });
  await page.route(`**/api/sessions/${wkr.sessionId}/diff`, (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ filesChanged: 7171, insertions: 1234, deletions: 56, patch: "", uncommitted: true, patchOmitted }),
  }));
  await page.goto(`${loomDaemon.baseURL}/review/${wkr.sessionId}`);
}

const cases = [
  { name: "files too large", omitted: { reason: "files-too-large", bytes: 100 * 1048576, limitBytes: 32 * 1048576 },
    text: "The patch is too large to show here: the changed files hold 100.0 MiB (limit 32.0 MiB). The file and line counts above are complete. To read the changes, look at single files in the repository." },
  { name: "patch too large", omitted: { reason: "patch-too-large", bytes: 9 * 1048576, limitBytes: 8 * 1048576 },
    text: "The patch is too large to show here: it is 9.0 MiB (limit 8.0 MiB). The file and line counts above are complete. To read the changes, look at single files in the repository." },
  { name: "unreadable", omitted: { reason: "unreadable" },
    text: "The patch could not be read. The file and line counts above are complete. Open this view again in a few seconds to retry." },
];

for (const c of cases) {
  test(`a left-out patch says why, with the counts and no risk summary: ${c.name}`, async ({ page, loomDaemon }) => {
    await openReview(page, loomDaemon, c.omitted);
    await expect(page.getByTestId("review-patch-omitted")).toHaveText(c.text);
    // The notice is on screen, so the page has rendered this answer; none of these may be on it.
    await expect(page.getByText(/low risk|No changes|Could not parse|auto-derived/i)).toHaveCount(0);
    await expect(page.getByText("7171 files · +1234 −56")).toBeVisible();
    await expect(page.getByText("uncommitted", { exact: true })).toBeVisible();
    await expect(page.getByTestId("review-files")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve & merge" })).toBeVisible();
  });
}
