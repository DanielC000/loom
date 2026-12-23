// Remote Control's decision chain on project Settings and in the agent editor (card 3345bc27).
//
// ⛔ Its own isolated daemon: the user-level value comes from `settings.json` under that daemon's SANDBOXED
// home, which this spec writes. Never the host's real Claude settings. No session is spawned.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ISOLATED_DAEMON_BOOT_TIMEOUT_MS, startIsolatedDaemon, type IsolatedDaemon } from "./fixtures/isolated-daemon";

type Setting = "inherit" | "on" | "off";
let d: IsolatedDaemon;
let projectId: string;
const agentIds: Record<"Dev" | "Ops" | "Cody", string> = { Dev: "", Ops: "", Cody: "" };

test.describe.configure({ mode: "serial" });

async function json<T>(url: string, body?: unknown, method = "POST"): Promise<T> {
  const r = await d.api(url, body === undefined ? undefined : { method, body });
  if (!r.ok) throw new Error(`${url} -> ${r.status}: ${await r.text()}`);
  return (await r.json()) as T;
}
/** `undefined` = a settings file that does not say, which the daemon reports as `unknown`. */
function setUserDefault(v: boolean | undefined) {
  const dir = path.join(d.userHome, ".claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.json"), JSON.stringify(v === undefined ? {} : { remoteControlAtStartup: v }));
}
const setProject = (v: Setting) => json(`/api/projects/${projectId}/config`, { config: { remoteControl: v } }, "PATCH");
const setAgent = (name: keyof typeof agentIds, v: Setting) => json(`/api/agents/${agentIds[name]}`, { remoteControl: v });
const stored = () => json<{ project: Setting; agentOverrides: { agentName: string; setting: string }[]; userSetting: string }>(`/api/projects/${projectId}/remote-control`);

test.beforeAll(async () => {
  test.setTimeout(ISOLATED_DAEMON_BOOT_TIMEOUT_MS + 30_000);
  d = await startIsolatedDaemon("remote-control");
  const vaultPath = path.join(d.userHome, "vault");
  mkdirSync(vaultPath, { recursive: true });
  projectId = (await json<{ id: string }>("/api/projects", { name: "storefront", vaultPath })).id;
  const rig = await json<{ id: string }>("/api/profiles", { name: "Codex rig", role: "worker", harness: "codex" });
  for (const name of ["Dev", "Ops", "Cody"] as const) {
    agentIds[name] = (await json<{ id: string }>(`/api/projects/${projectId}/agents`, { name, startupPrompt: "x" })).id;
  }
  await json(`/api/agents/${agentIds.Cody}`, { profileId: rig.id });
});
test.afterAll(async () => { await d?.stop(); });

test.beforeEach(async ({ context }) => {
  setUserDefault(undefined);
  await setProject("inherit");
  for (const n of ["Dev", "Ops", "Cody"] as const) await setAgent(n, "inherit");
  await context.addInitScript(([token, id]) => {
    try {
      localStorage.setItem("loom.setupWelcomeDismissed", "1");
      localStorage.setItem("loom.loopbackToken", token);
      localStorage.setItem("loom.projectId", id);
    } catch { /* storage unavailable */ }
  }, [d.loopbackSecret, projectId] as const);
});

const project = (page: Page) => page.getByTestId("remote-control-project");
const agent = (page: Page) => page.getByTestId("remote-control-agent");
const row = (page: Page, on: "project" | "agent", level: "agent" | "project" | "user") => page.getByTestId(`remote-control-${on}-${level}`);
const openAgent = (page: Page, name: keyof typeof agentIds) => page.goto(`${d.baseURL}/agents?agent=${agentIds[name]}`);

test("an inheriting project shows the user default: on, off, and unknown (never as Off)", async ({ page }) => {
  for (const [v, value, result] of [
    [true, "On", "Inherit: On requested (from your Claude settings)"],
    [false, "Off", "Inherit: Off (from your Claude settings)"],
    [undefined, "Your Claude default", "Inherit: your Claude default"],
  ] as const) {
    setUserDefault(v);
    await page.goto(`${d.baseURL}/settings`);
    await expect(row(page, "project", "user")).toContainText(value);
    await expect(row(page, "project", "user")).toContainText("In effect");
    await expect(page.getByTestId("remote-control-project-result")).toContainText(result);
    await expect(project(page).getByText("On is a request, not a guarantee.")).toHaveCount(v === false ? 0 : 1);
  }
  await expect(row(page, "project", "user")).not.toContainText("Off");
});

test("a project value is a draft until Save, survives a reload, and inherit clears it", async ({ page }) => {
  setUserDefault(true);
  await page.goto(`${d.baseURL}/settings`);
  const save = page.getByTestId("settings-section-project-settings").getByRole("button", { name: "Save", exact: true }).last();
  const result = page.getByTestId("remote-control-project-result");
  await expect(row(page, "project", "user")).toContainText("In effect");

  // Keyboard: the radiogroup is one Tab stop, and arrows move and select.
  await project(page).getByRole("radio", { name: "Inherit" }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(project(page).getByRole("radio", { name: "Off" })).toBeFocused();
  await expect(result).toContainText("After you save: Off (this project)");
  expect((await stored()).project).toBe("inherit");

  await save.click();
  await expect(result).toContainText("Result: Off (this project)");
  await expect.poll(async () => (await stored()).project).toBe("off");
  await page.reload();
  await expect(project(page).getByRole("radio", { name: "Off" })).toBeChecked();
  await expect(row(page, "project", "project")).toContainText("In effect");
  await expect(row(page, "project", "user")).toContainText("Overridden");

  await project(page).getByRole("radio", { name: "On" }).click();
  await save.click();
  await expect(row(page, "project", "project")).toContainText("In effect (requested)");
  await expect.poll(async () => (await stored()).project).toBe("on");

  await project(page).getByRole("radio", { name: "Inherit" }).click();
  await save.click();
  await expect.poll(async () => (await stored()).project).toBe("inherit");
});

test("the project page names the agents that override it, and each link opens that agent", async ({ page }) => {
  await page.goto(`${d.baseURL}/settings`);
  await expect(row(page, "project", "agent")).toContainText("No agent sets its own value");
  await setAgent("Dev", "off");
  await setAgent("Cody", "on");
  await page.reload();
  await expect(row(page, "project", "agent")).toContainText("2 of 3 set their own value");
  await expect(row(page, "project", "agent")).not.toContainText("Ops");
  await expect(page.getByTestId(`remote-control-override-${agentIds.Cody}`)).toHaveText("Cody (On, no effect on Codex)");
  await page.getByTestId(`remote-control-override-${agentIds.Dev}`).click();
  await expect(page.getByTestId(`agent-editor-${agentIds.Dev}`)).toBeVisible();
  await expect(agent(page).getByRole("radio", { name: "Off" })).toBeChecked();
});

test("an agent value saves on its own button, survives a reload, and beats the project", async ({ page }) => {
  await setProject("on");
  await openAgent(page, "Ops");
  await expect(row(page, "agent", "project")).toContainText("In effect (requested)");
  await agent(page).getByRole("radio", { name: "Off" }).click();
  await expect(page.getByTestId("remote-control-agent-result")).toContainText("After you save: Off (this agent overrides the project)");
  const save = page.getByTestId(`agent-remote-control-save-${agentIds.Ops}`);
  await save.click();
  await expect(page.getByTestId(`agent-remote-control-saved-${agentIds.Ops}`)).toBeVisible();
  await expect(save).toBeDisabled();
  expect((await stored()).agentOverrides).toMatchObject([{ agentName: "Ops", setting: "off" }]);

  await openAgent(page, "Ops");
  await expect(agent(page).getByRole("radio", { name: "Off" })).toBeChecked();
  await expect(row(page, "agent", "agent")).toContainText("In effect");
  await expect(row(page, "agent", "project")).toContainText("Overridden");

  // An unsaved draft holds the Project Settings link behind the editor's own unsaved bar.
  await agent(page).getByRole("radio", { name: "On" }).click();
  await page.getByTestId("remote-control-project-link").click();
  await expect(page.getByTestId("agent-unsaved-bar")).toContainText("Unsaved Remote Control setting");
  await page.getByTestId("agent-unsaved-save").click();
  await expect.poll(async () => (await stored()).agentOverrides[0]?.setting).toBe("on");
  await expect(save).toBeDisabled();
  await page.getByTestId("remote-control-project-link").click();
  await expect(project(page)).toBeInViewport();
});

test("a Codex agent is told the setting does nothing, and no level reads as in effect", async ({ page }) => {
  await setAgent("Cody", "on");
  await openAgent(page, "Cody");
  await expect(page.getByTestId("remote-control-agent-result")).toContainText("No effect: this agent's profile runs Codex CLI");
  await expect(agent(page).getByText("In effect")).toHaveCount(0);
});

test("a refused agent save is shown beside its button and keeps the draft", async ({ page }) => {
  await openAgent(page, "Dev");
  await page.route(`**/api/agents/${agentIds.Dev}`, (r) => r.fulfill({ status: 400, json: { error: "refused by test" } }));
  await agent(page).getByRole("radio", { name: "On" }).click();
  await page.getByTestId(`agent-remote-control-save-${agentIds.Dev}`).click();
  await expect(page.getByTestId(`agent-remote-control-error-${agentIds.Dev}`)).toContainText("refused by test");
  await expect(agent(page).getByRole("radio", { name: "On" })).toBeChecked();
  await expect(page.getByTestId(`agent-remote-control-save-${agentIds.Dev}`)).toBeEnabled();
});
