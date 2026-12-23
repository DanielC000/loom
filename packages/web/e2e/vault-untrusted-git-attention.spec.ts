// Card e96aebf2 — a vault the daemon stops committing because git's answer does not match the disk shows on
// the attention list, with the daemon's own reason, and leaves it once the daemon files the clear.
import { test, expect } from "./fixtures/daemon";

test("an untrusted git answer surfaces as VAULT NOT COMMITTING and clears", async ({ page, loomDaemon }) => {
  const vaultPath = `/notes/untrusted-${Date.now()}`;
  const message = `git answers with "/notes" for "${vaultPath}", but the nearest .git is in "${vaultPath}".`;
  const seed = (reason: string) => loomDaemon.seedOrchestrationEvent({
    managerSessionId: "", kind: "vault_autocommit_refused_code_repo", detail: { reason, vaultPath, message },
  });
  await seed("untrusted-git-answer");
  await page.goto(`${loomDaemon.baseURL}/`);

  const row = page.locator('[data-testid="attention-row"][data-kind="VAULT NOT COMMITTING"]').filter({ hasText: vaultPath });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Your files stay on disk");
  await expect(row).toContainText("the nearest .git is in");

  await seed("untrusted-git-answer-cleared");
  await page.reload();
  // Witness that the list has loaded before asserting the row is gone.
  await seed("untrusted-git-answer");
  await expect(row).toHaveCount(1);
  await seed("untrusted-git-answer-cleared");
  await expect(row).toHaveCount(0);
});
