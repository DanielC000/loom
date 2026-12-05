// Helpers shared by the slice tools: a hermetic repo and a live fake-claude session on a running daemon.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";

export function gitRepo() {
  const dir = tempDir("ljr-");
  const g = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", ...a], { cwd: dir, stdio: "ignore" });
  g("init", "-q"); g("commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

export const must = (r, want, what) => { if (r.status !== want) throw new Error(`${what}: HTTP ${r.status} ${r.text}`); return r.json; };

/** Start a plain session for `agentId`, wait until it is ready, and return its id and the fake engine's boot record (MCP urls and token). */
export async function startSession(d, api, agentId) {
  const id = must(await api.post(`/api/agents/${agentId}/sessions`, { role: "plain" }), 200, "session start").id;
  await waitFor(async () => {
    const s = (await api.get("/api/sessions")).json.find((x) => x.id === id);
    return s?.engineSessionId && s.reachedReadyAt ? s : null;
  }, { what: `session ${id} ready` });
  const boot = await waitFor(() => {
    const ev = fs.readFileSync(d.env.JUDGE_FAKE_CLAUDE_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return ev.filter((e) => e.ev === "boot" && Object.values(e.mcpServers ?? {}).some((u) => u.includes(id))).pop();
  }, { what: "engine boot" });
  return { id, boot };
}
