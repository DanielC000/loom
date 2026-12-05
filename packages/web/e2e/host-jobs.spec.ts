// Named jobs on a compute host (card 652104d7): Settings → Hosts lets a human add, list, edit and remove a host's jobs, and a
// project can enable a host for the `jobs` role.
//
// Each claim is measured against the daemon's own job table (GET /api/hosts/:id/jobs), never against "a control rendered":
//   1. VALIDATION IS THE SERVER'S. A bad name and a non-integer bound are refused by validateJobInput; the page shows that
//      message verbatim and nothing is written.
//   2. ADD / EDIT round-trip: the stored row equals what was typed (name, description, timeout, integer arg spec, command text).
//   3. REMOVE is confirm-gated: dismissing the dialog keeps the job; accepting deletes it.
//   4. NOTHING RUNS from the editor: the jobs section carries no Run control.
//   5. The per-project `jobs` role is a deliberate, confirm-first checkbox, read back from the daemon.
// ⛔ NO REAL HOST: the host row is registered through REST with a made-up pinned fingerprint; nothing ever connects to it.
import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "./fixtures/daemon";

const uniq = (p: string) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

type Job = { name: string; description: string; command: string; timeoutSec: number; args: { name: string; min: number; max: number; default: number | null }[] };

test("add, list, edit and remove a host's named jobs; enable the jobs role for a project", async ({ page, loomDaemon }) => {
  test.setTimeout(120_000);
  const base = loomDaemon.baseURL;
  const project = await loomDaemon.createProject(uniq("host-jobs-ui"));
  const hostName = uniq("jobs-box");
  const fingerprint = `SHA256:${createHash("sha256").update(randomBytes(32)).digest("base64").replace(/=+$/, "")}`;
  const { host } = await apiJson<{ host: { id: string } }>(`${base}/api/hosts`, {
    method: "POST", body: JSON.stringify({ name: hostName, address: "127.0.0.1", port: 22, user: "loomrun", hostKeyFingerprint: fingerprint }),
  });
  const jobsUrl = `${base}/api/hosts/${host.id}/jobs`;
  const dialogs: string[] = [];
  let acceptDialogs = true;
  page.on("dialog", (d) => { dialogs.push(d.message()); void (acceptDialogs ? d.accept() : d.dismiss()); });
  try {
    await page.goto(`${base}/workspace-settings`);
    const section = page.getByTestId(`host-jobs-${hostName}`);
    await expect(section).toBeVisible();
    await expect(section.getByTestId("host-jobs-empty")).toContainText("A named job is a command you write");

    // 1. A bad name: the server's validateJobInput message, verbatim, and nothing stored.
    await section.getByRole("button", { name: "New job" }).click();
    const form = section.getByTestId("host-job-form");
    await form.getByLabel("Job name").fill("Bad Name");
    await form.getByLabel("Job command").fill("echo hi");
    await form.getByRole("button", { name: "Add job" }).click();
    await expect(form.getByTestId("host-job-error")).toHaveText("job name must match [a-z][a-z0-9_-]{0,47}");
    expect(await apiJson<Job[]>(jobsUrl), "a refused definition writes nothing").toEqual([]);

    // 2a. Add: a valid job with one integer arg and a multi-line command.
    const command = 'cd "$HOME/loom-judge"\npnpm test -- --shard="$LOOM_ARG_SHARD/4"';
    await form.getByLabel("Job name").fill("linux-tests");
    await form.getByLabel("Job description").fill("Run one shard of the Linux tests");
    await form.getByLabel("Job timeout").fill("600");
    await form.getByRole("button", { name: "Add arg" }).click();
    await form.getByLabel("Arg 1 name").fill("shard");
    await form.getByLabel("Arg 1 min").fill("1");
    await form.getByLabel("Arg 1 max").fill("4");
    await expect(form, "the form names the env var the command reads").toContainText("$LOOM_ARG_SHARD");
    await form.getByLabel("Job command").fill(command);
    await form.getByRole("button", { name: "Add job" }).click();
    await expect(form).toHaveCount(0);

    // List: the row and the stored definition agree with what was typed.
    const row = section.getByTestId("host-job-linux-tests");
    await expect(row).toContainText("timeout 10 min");
    await expect(row).toContainText("1..4, required");
    await expect(row.getByTestId("host-job-command-linux-tests")).toHaveText(command);
    expect(await apiJson<Job[]>(jobsUrl)).toEqual([expect.objectContaining({
      name: "linux-tests", description: "Run one shard of the Linux tests", timeoutSec: 600, command,
      args: [{ name: "shard", min: 1, max: 4, default: null }],
    })]);

    // 4. Nothing on the editor runs a job.
    await expect(section.getByRole("button", { name: /run/i })).toHaveCount(0);

    // 2b. Edit: the name is fixed; a non-integer bound reaches the server as typed and its message comes back verbatim.
    await row.getByRole("button", { name: "Edit" }).click();
    const edit = section.getByTestId("host-job-form");
    await expect(edit.getByLabel("Job name")).toHaveAttribute("readonly", "");
    await edit.getByLabel("Arg 1 max").fill("four");
    await edit.getByRole("button", { name: "Save job" }).click();
    await expect(edit.getByTestId("host-job-error")).toHaveText('arg "shard": min and max must be integers (|n| <= 2147483647) with min <= max');
    expect((await apiJson<Job[]>(jobsUrl))[0]?.args[0]?.max,"a refused edit leaves the stored row alone").toBe(4);
    await edit.getByLabel("Arg 1 max").fill("8");
    await edit.getByLabel("Arg 1 default").fill("2");
    await edit.getByLabel("Job timeout").fill("7200");
    const command2 = `${command}\necho done`;
    await edit.getByLabel("Job command").fill(command2);
    await edit.getByRole("button", { name: "Save job" }).click();
    await expect(edit).toHaveCount(0);
    await expect(row).toContainText("timeout 2 h");
    await expect(row).toContainText("1..8, default 2");
    await expect(row.getByTestId("host-job-command-linux-tests")).toHaveText(command2);
    expect(await apiJson<Job[]>(jobsUrl)).toEqual([expect.objectContaining({
      name: "linux-tests", timeoutSec: 7200, command: command2, args: [{ name: "shard", min: 1, max: 8, default: 2 }],
    })]);

    // 3. Remove is confirm-gated: dismiss keeps it, accept deletes it.
    acceptDialogs = false;
    await row.getByRole("button", { name: "Remove" }).click();
    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0]).toContain('Remove job "linux-tests" from this host?');
    expect(await apiJson<Job[]>(jobsUrl), "a dismissed confirm removes nothing").toHaveLength(1);
    acceptDialogs = true;
    await row.getByRole("button", { name: "Remove" }).click();
    await expect(row).toHaveCount(0);
    expect(await apiJson<Job[]>(jobsUrl)).toEqual([]);
    await expect(section.getByTestId("host-jobs-empty")).toBeVisible();

    // 5. The per-project jobs role: off by default, confirm-first, read back from the daemon.
    expect(await apiJson<unknown[]>(`${base}/api/projects/${project.id}/hosts`)).toEqual([]);
    await page.addInitScript((id) => localStorage.setItem("loom.projectId", id), project.id);
    await page.goto(`${base}/settings`);
    const ph = page.getByTestId(`project-host-${hostName}`);
    const jobsBox = ph.getByLabel(`${hostName} jobs`);
    await expect(jobsBox).not.toBeChecked();
    dialogs.length = 0;
    await jobsBox.click();
    await expect(jobsBox).toBeChecked();
    expect(dialogs.join("\n"), "enabling asks first and says what it does").toContain("run the host's named jobs");
    await expect.poll(async () => apiJson<{ hostId: string; role: string }[]>(`${base}/api/projects/${project.id}/hosts`))
      .toEqual([expect.objectContaining({ hostId: host.id, role: "jobs" })]);
    await jobsBox.click();
    await expect.poll(async () => (await apiJson<unknown[]>(`${base}/api/projects/${project.id}/hosts`)).length).toBe(0);
  } finally {
    await fetch(`${base}/api/hosts/${host.id}`, { method: "DELETE" });
  }
});
