// Compute hosts in Settings (card 0e742b2a): add a host, test the connection, run the doctor, enable it for a project.
//
// Each claim is measured against real daemon state, never against "a control rendered":
//   1. NO SILENT TOFU. "Test connection" only DISPLAYS the host's key fingerprint (compared to one computed independently from the
//      throwaway server's own host key); Register stays disabled until the human ticks "matches my machine".
//   2. THE KEY NEVER LEAVES. The daemon generates the keypair; the page shows ONLY a public ssh-ed25519 line. Neither the page nor
//      the API (GET /api/hosts, the connection metadata) carries a private-key marker.
//   3. DOCTOR is honest: against a server that accepts no key it prints a FAIL with its fix, never a green.
//   4. ENABLING is deliberate: a project's extra-leg checkbox asks for confirmation, and the stored setting is read back from the
//      daemon (default off, advisory unless "required" is ticked).
//   5. "REQUIRED" NEEDS A GATE COMMAND: the daemon refuses it for a project with no gateCommand (the page shows that refusal
//      verbatim and stores nothing); once the project has one, it checks and persists.
// ⛔ NO REAL HOST: a throwaway ssh2.Server on 127.0.0.1 inside this test process; nothing is ever executed over ssh.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/daemon";
import { generateParseableEd25519 } from "./fixtures/ssh-keys";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ssh2: any = createRequire(path.resolve(__dirname, "..", "..", "daemon", "package.json"))("ssh2");
const uniq = (p: string) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function startHostKeyServer(): Promise<{ port: number; fingerprint: string; close: () => Promise<void> }> {
  const hostKey = generateParseableEd25519(ssh2.utils);
  const raw: Buffer = ssh2.utils.parseKey(hostKey.public).getPublicSSH();
  const fingerprint = `SHA256:${createHash("sha256").update(raw).digest("base64").replace(/=+$/, "")}`;
  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (conn: { on: (e: string, f: (...a: unknown[]) => void) => void }) => {
    conn.on("error", () => {});
    conn.on("authentication", (ctx: unknown) => (ctx as { reject: () => void }).reject());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: server.address().port, fingerprint, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

test("register a compute host, run the doctor, enable it for a project", async ({ page, loomDaemon }) => {
  test.setTimeout(120_000);
  const base = loomDaemon.baseURL;
  const server = await startHostKeyServer();
  const project = await loomDaemon.createProject(uniq("hosts-ui"));
  const name = uniq("linux-box");
  try {
    await page.goto(`${base}/workspace-settings`);
    const panel = page.getByTestId("hosts-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("hosts-empty"), "teaches the feature when no host exists").toContainText("Add a machine to run tests on");

    await panel.getByRole("button", { name: "Add host" }).click();
    await page.getByLabel("Host name").fill(name);
    await page.getByLabel("Host address").fill("127.0.0.1");
    await page.getByLabel("Host port").fill(String(server.port));
    await page.getByLabel("Host user").fill("loomrun");

    // 1. No silent TOFU: Register is disabled until the fingerprint is fetched AND confirmed.
    const register = page.getByRole("button", { name: "Register host" });
    await expect(register).toBeDisabled();
    await page.getByRole("button", { name: "Test connection / fetch host key" }).click();
    await expect(page.getByTestId("host-fingerprint")).toContainText(server.fingerprint);
    await expect(register, "fetched but not yet confirmed").toBeDisabled();
    await page.getByLabel("Confirm host key").check();
    await expect(register).toBeEnabled();
    await register.click();

    // 2. Only a PUBLIC key is shown.
    const pub = page.getByTestId("host-public-key");
    await expect(pub).toBeVisible();
    const shown = await pub.inputValue();
    expect(shown).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ /);
    expect(await page.locator("body").innerText()).not.toMatch(/PRIVATE KEY|openssh-key-v1/);
    const listed = await fetch(`${base}/api/hosts`).then((r) => r.text());
    expect(listed).toContain(name);
    expect(listed, "the API never returns key material").not.toMatch(/PRIVATE KEY|openssh-key-v1|secretBlob/);
    await page.getByRole("button", { name: "Done", exact: true }).click();

    // 3. Doctor against a server that accepts no key: an honest FAIL with its fix.
    const row = page.getByTestId(`host-row-${name}`);
    await expect(row).toContainText(`loomrun@127.0.0.1:${server.port}`);
    await row.getByRole("button", { name: "Doctor" }).click();
    const report = row.getByTestId("host-doctor-report");
    await expect(report).toContainText("FAIL");
    await expect(report).toContainText("authorized_keys");
    await expect(report).toContainText("A FAIL blocks this host from running.");

    // 4. Per-project enablement is deliberate, default off, and read back from the daemon.
    const hostId = (await apiJson<{ id: string; name: string }[]>(`${base}/api/hosts`)).find((h) => h.name === name)!.id;
    expect(await apiJson<unknown[]>(`${base}/api/projects/${project.id}/hosts`), "default: no host enabled for any project").toEqual([]);
    await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), project.id);
    await page.goto(`${base}/settings`);
    const ph = page.getByTestId(`project-host-${name}`);
    await expect(ph).toBeVisible();
    const dialogs: string[] = [];
    page.on("dialog", (d) => { dialogs.push(d.message()); void d.accept(); });
    await ph.getByLabel(`${name} extra leg`).click();
    await expect(ph.getByLabel(`${name} extra leg`)).toBeChecked();
    await expect(ph.getByLabel(`${name} required`)).toBeVisible();
    expect(dialogs.join("\n"), "enabling asks first and says what it does").toContain("sends the project's tracked source");
    let s = await apiJson<{ hostId: string; role: string; required: boolean }[]>(`${base}/api/projects/${project.id}/hosts`);
    expect(s).toEqual([expect.objectContaining({ hostId, role: "extra-leg", required: false })]);
    // 5a. A required leg runs the project's gateCommand, so the daemon REFUSES "required" while the project has none
    //     (setProjectHost, card 58ecf47c). The page shows that refusal verbatim, the box stays unticked, and nothing is stored.
    const required = ph.getByLabel(`${name} required`);
    const refusal = "a required leg runs the target repo's gateCommand, and this repo has none configured: primary. Set a gateCommand on it first";
    await required.click();
    await expect(page.getByTestId("project-hosts").getByText(refusal, { exact: true })).toBeVisible();
    await expect(required, "a refused setting never shows as on").not.toBeChecked();
    s = await apiJson(`${base}/api/projects/${project.id}/hosts`);
    expect(s, "a refused setting writes nothing").toEqual([expect.objectContaining({ hostId, role: "extra-leg", required: false })]);

    // 5b. Once the project has a gateCommand, "required" checks and persists, and the refusal clears.
    await apiJson(`${base}/api/projects/${project.id}/config`, { method: "PATCH", body: JSON.stringify({ config: { orchestration: { gateCommand: "pnpm build" } } }) });
    await required.click();
    await expect(required).toBeChecked();
    await expect.poll(async () => (await apiJson<{ required: boolean }[]>(`${base}/api/projects/${project.id}/hosts`))[0]?.required).toBe(true);
    await expect(page.getByTestId("project-hosts").getByText(refusal, { exact: true })).toHaveCount(0);
    await ph.getByLabel(`${name} extra leg`).click();
    await expect.poll(async () => (await apiJson<unknown[]>(`${base}/api/projects/${project.id}/hosts`)).length).toBe(0);
    s = await apiJson(`${base}/api/projects/${project.id}/hosts`);
    expect(s).toEqual([]);

    // Remove the host from the UI.
    await page.goto(`${base}/workspace-settings`);
    await page.getByTestId(`host-row-${name}`).getByRole("button", { name: "Remove" }).click();
    await expect.poll(async () => (await apiJson<{ name: string }[]>(`${base}/api/hosts`)).some((h) => h.name === name)).toBe(false);
  } finally {
    await server.close();
  }
});
