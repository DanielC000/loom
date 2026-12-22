// Dist-importer advisory switch e2e (card d0d9326f) — the per-project `orchestration.distImporterAdvisory`
// key ("auto" default, "off") in Settings → Merge gate. Driven FOR REAL through the ordinary human PATCH; every
// assertion about what was stored reads the override back off `GET /api/projects`.
//
// WHAT THIS DOES NOT PROVE: that "off" actually stops the daemon starting an advisory — that is the daemon
// test `dist-importer-advisory-switch.mjs` (the fixture's no-spawn guard forbids manufacturing a landing here).
import { expect, test } from "./fixtures/daemon";
import type { Page } from "@playwright/test";

async function pinActiveProject(page: Page, projectId: string) {
  await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), projectId);
}
const uniq = (p: string) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function readStored(baseURL: string, projectId: string): Promise<string | null> {
  const projects = (await (await fetch(`${baseURL}/api/projects`)).json()) as Array<{ id: string; config?: { orchestration?: { distImporterAdvisory?: string } } }>;
  const row = projects.find((p) => p.id === projectId);
  if (!row) throw new Error(`project ${projectId} is not on this daemon — wrong daemon or wrong id`);
  return row.config?.orchestration?.distImporterAdvisory ?? null;
}

const panelOf = (page: Page) => page.getByTestId("dist-advisory-panel");
const saveButton = (page: Page) => page.getByRole("button", { name: "Save", exact: true }).first();

test.describe("Settings dist-importer advisory switch (card d0d9326f)", () => {
  test("defaults to auto, Off persists the key, and back to auto CLEARS it", async ({ page, loomDaemon }) => {
    const project = await loomDaemon.createProject(uniq("dias-ui"));
    await pinActiveProject(page, project.id);
    await page.goto(`${loomDaemon.baseURL}/settings`);

    const control = panelOf(page).getByTestId("dist-advisory");
    await expect(panelOf(page)).toBeVisible();
    await expect(control.getByRole("radio", { name: "Run advisory check" })).toHaveAttribute("aria-checked", "true");
    expect(await readStored(loomDaemon.baseURL, project.id)).toBeNull();

    await control.getByRole("radio", { name: "Off" }).click();
    await expect(panelOf(page)).toContainText("No automatic test check is started after an ungated landing");
    await expect(saveButton(page)).toBeEnabled();
    await saveButton(page).click();
    await expect.poll(() => readStored(loomDaemon.baseURL, project.id)).toBe("off");

    // A reload re-seeds the control from the PERSISTED override, not optimistic client state.
    await page.reload();
    await expect(panelOf(page).getByTestId("dist-advisory").getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true");

    // Back to the default REMOVES the key — a stored default would be indistinguishable from a deliberate choice.
    await panelOf(page).getByTestId("dist-advisory").getByRole("radio", { name: "Run advisory check" }).click();
    await saveButton(page).click();
    await expect.poll(() => readStored(loomDaemon.baseURL, project.id)).toBeNull();
  });
});
