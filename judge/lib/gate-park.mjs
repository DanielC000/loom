// A worker parked on its own held gate with two wakes, shared by the scenarios that settle that gate (TS tests wake-auto-cancel-on-queued-result, wake-auto-cancel-on-settle).
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "./daemon.mjs";
import { setCfg } from "./fsgit.mjs";
import { idleWorker } from "./idle.mjs";

/** A gate command that runs until its release file exists, then exits with `code`. */
export const holdUntil = (c, code = 0) => {
  const dir = tempDir("ljh-");
  c._cleanup.push(dir);
  const file = path.join(dir, "release.txt");
  const f = file.replaceAll("\\", "/");
  return { command: `node -e "const f=require('fs');setInterval(()=>{if(f.existsSync('${f}'))process.exit(${code})},100);setTimeout(()=>process.exit(1),150000)"`, release: () => fs.writeFileSync(file, "go\n") };
};
/** How many gate settle notices of each kind the engine of `id` has been handed. */
export const gateNotices = (c, id) => { const prompts = c.promptsOf(id); const n = (tag) => prompts.filter((p) => p.includes(tag)).length; return { done: n("[loom:gate-done]"), failed: n("[loom:gate-failed]") }; };
export const wakeNotes = async (c, id) => ((await c.api.get(`/api/sessions/${id}/wakes`)).json ?? []).map((w) => w.note).sort();

/** A worker with one wake set before its run_gate starts and one set while the gate runs; the gate is still running when this returns. */
export async function parkedOnGate(c, title, { exit = 0 } = {}) {
  const mgr = await c.manager();
  const hold = holdUntil(c, exit);
  c.status("(setup) a gate command that holds until released", await setCfg(c, mgr.p, { gateCommand: hold.command }), 200);
  c.onDone(async () => { hold.release(); });
  const w = await idleWorker(c, mgr, title);
  const tasks = await w.mcp("loom-tasks");
  c.check("(setup) the wake before the gate is scheduled", !(await tasks.call("wake_me", { minutes: 600, note: "wake before the gate" })).isError);
  const started = await (await w.mcp()).call("run_gate", {});
  c.eq("(setup) the gate call answers pending while the gate keeps running", [started.data?.status, (await c.api.get("/api/gates/active")).json.gates.some((g) => g.sessionId === w.id && g.phase === "running")], ["pending", true]);
  c.check("(setup) the wake while the gate runs is scheduled", !(await tasks.call("wake_me", { minutes: 600, note: "fallback wake for the gate" })).isError);
  c.eq("(setup) both wakes are pending", await wakeNotes(c, w.id), ["fallback wake for the gate", "wake before the gate"]);
  return { mgr, w, hold };
}

