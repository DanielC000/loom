// The two inputs for `reviewWorktreeExclude` (decision f6e67afa): the primary repo's on the project Settings tab
// and a registry entry's in the repo editor. Both are driven through the real daemon: type, save, reload, still
// there; a refused pattern shows the server's reason and stores nothing. No claude ever spawns.
import { expect, test } from "./fixtures/daemon";
import type { Page } from "@playwright/test";

const GOOD = "/evidence/**/*.log /judge/runs/";

async function pinActiveProject(page: Page, projectId: string) {
  await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), projectId);
}

type Listed = {
  id: string; repoPath: string;
  config?: { orchestration?: { reviewWorktreeExclude?: string[] } };
  repos?: { key: string; reviewWorktreeExclude?: string[] }[];
};

async function listed(baseURL: string, projectId: string): Promise<Listed> {
  const list = await (await fetch(`${baseURL}/api/projects`)).json() as Listed[];
  const p = list.find((x) => x.id === projectId);
  expect(p).toBeTruthy();
  return p!;
}

test.describe("left out of review worktrees", () => {
  test("the project's patterns are saved, and a refused one shows why", async ({ page, loomDaemon }) => {
    const project = await loomDaemon.createProject(`rwe-${Date.now()}`);
    await pinActiveProject(page, project.id);
    await page.goto(`${loomDaemon.baseURL}/settings`);
    const input = page.getByPlaceholder("e.g. /evidence/**/*.log (blank = full tree)");
    const save = page.getByRole("button", { name: "Save", exact: true }).first();
    const stored = async () => (await listed(loomDaemon.baseURL, project.id)).config?.orchestration?.reviewWorktreeExclude ?? null;

    await input.fill("/*");
    await save.click();
    await expect(page.getByText(/reviewWorktreeExclude/).first()).toBeVisible();
    expect(await stored()).toBeNull();

    await input.fill(GOOD);
    await save.click();
    await expect.poll(stored).toEqual(GOOD.split(" "));
    await page.reload();
    await expect(input).toHaveValue(GOOD);
  });

  test("a registered repo's patterns are saved, and a refused one shows why", async ({ page, loomDaemon }) => {
    const project = await loomDaemon.createProject(`rwe-reg-${Date.now()}`);
    // A second project only to borrow a real git repo that is not this project's own.
    const donor = await loomDaemon.createProject(`rwe-donor-${Date.now()}`);
    const donorPath = (await listed(loomDaemon.baseURL, donor.id)).repoPath;
    await pinActiveProject(page, project.id);
    await page.goto(`${loomDaemon.baseURL}/settings`);
    await expect(page.getByTestId("settings-section-project-lifecycle")).toBeVisible();
    const stored = async () => (await listed(loomDaemon.baseURL, project.id)).repos ?? [];

    await page.getByRole("button", { name: /Register repo/ }).click();
    await page.getByRole("textbox", { name: /Repo 1 key/ }).fill("api");
    await page.getByRole("textbox", { name: /Repo 1 path/ }).fill(donorPath);
    const input = page.getByRole("textbox", { name: "Repo 1 left out of review worktrees" });
    const save = page.getByRole("button", { name: /Save registered repos/ });

    await input.fill("/*");
    await save.click();
    await expect(page.getByRole("alert")).toContainText(/reviewWorktreeExclude/);
    expect(await stored()).toEqual([]);

    // Typed, not filled: the field splits on single spaces, so typing one has to work.
    await input.fill("");
    await input.pressSequentially(GOOD);
    await save.click();
    await expect.poll(async () => (await stored())[0]?.reviewWorktreeExclude).toEqual(GOOD.split(" "));
    await page.reload();
    await expect(input).toHaveValue(GOOD);
  });
});
