// loom:not-a-test: box-side half of scripts/linux-smoke.mjs; runs on the Linux box after box-main.sh installed the packed loomctl.
// Usage: node box-drive.mjs <run-dir> <port>
// Drives the INSTALLED product: pre-stamps the first-run marker, `loom start --detach` on a throwaway LOOM_HOME + port, waits for ready, hits the REST
// API and the web shell, starts a session against fake-claude.mjs (LOOM_CLAUDE_BIN), confirms it reaches live and receives its kickoff, then
// `loom status`, `loom stop`, and proves no process of this run survives. Prints PASS/FAIL per step and a final SMOKE-PASS, or SMOKE-FAIL <reason>.
// Own PIDs only: processes are found by their own LOOM_HOME environment entry or captured pid, never by name or port.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dir, portArg] = process.argv.slice(2);
if (!dir || !/^\d+$/.test(portArg ?? "")) { console.log("SMOKE-FAIL usage: box-drive.mjs <run-dir> <port>"); process.exit(2); }
const PORT = Number(portArg);
const prefix = path.join(dir, "prefix");
const pkg = path.join(prefix, "lib", "node_modules", "loomctl");
const loomBin = path.join(prefix, "bin", "loom");
const LOOM_HOME = path.join(dir, "h");
const fakeLog = path.join(dir, "scripts", "linux-smoke", "fake-claude.jsonl"); // written by fake-claude.mjs beside itself
const repoDir = path.join(dir, "repo");
const base = `http://127.0.0.1:${PORT}`;
const env = {
  ...process.env,
  LOOM_HOME, LOOM_PORT: String(PORT),
  LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1",
  LOOM_CLAUDE_BIN: path.join(dir, "scripts", "linux-smoke", "fake-claude.mjs"),
  LOOM_NO_UPDATE_CHECK: "1",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJsonl = (f) => { try { return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/** Pids whose own environment carries this run's LOOM_HOME (the daemon and everything it spawned). Linux /proc only. */
function runPids() {
  const needle = Buffer.from(`LOOM_HOME=${LOOM_HOME}\0`);
  const out = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try { if (fs.readFileSync(`/proc/${name}/environ`).includes(needle)) out.push(Number(name)); } catch { /* gone, or not ours to read */ }
  }
  return out;
}
let secret = "";
async function api(method, route, body) {
  if (!secret) { try { secret = fs.readFileSync(path.join(LOOM_HOME, "gateway-loopback.key"), "utf8").trim(); } catch { /* not created yet */ } }
  const res = await fetch(base + route, { method, headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, text, json };
}
function loom(args, timeoutMs = 120000) {
  const r = spawnSync(loomBin, args, { env, encoding: "utf8", timeout: timeoutMs });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}
let daemonPid = null;
async function emergencyStop() {
  // Only a pid this run captured itself: the daemon's own pid file in this run's LOOM_HOME, or a pid found by this run's own LOOM_HOME env entry.
  const pids = new Set(runPids());
  if (daemonPid) pids.add(daemonPid);
  for (const p of pids) { try { process.kill(p, "SIGTERM"); } catch { /* already gone */ } }
  await sleep(1500);
  for (const p of pids) { if (alive(p)) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } }
}
async function fail(reason) {
  console.log(`FAIL ${reason}`);
  // Evidence for the report: the tail of every log file the daemon wrote (never the loopback key, which is a separate, non-log file).
  try { console.log(`LOOM_HOME entries: ${fs.readdirSync(LOOM_HOME).join(" ")}`); } catch { /* none */ }
  for (const sub of ["", "logs"]) {
    let names = []; try { names = fs.readdirSync(path.join(LOOM_HOME, sub)).filter((n) => /\.log$/.test(n)); } catch { /* none */ }
    for (const n of names) {
      const f = path.join(LOOM_HOME, sub, n);
      try { const tail = fs.readFileSync(f, "utf8").split("\n").slice(-60).join("\n"); console.log(`--- tail of ${path.join(sub, n)} ---\n${tail}\n--- end ---`); } catch { /* unreadable */ }
    }
  }
  await emergencyStop();
  const left = runPids();
  console.log(`CLEANUP after failure: ${left.length} process(es) of this run remain${left.length ? ` (${left.join(",")})` : ""}`);
  console.log(`SMOKE-FAIL ${reason}`);
  process.exit(1);
}
async function step(name, fn) {
  console.log(`STEP ${name}`);
  try { const detail = await fn(); console.log(`PASS ${name}${detail ? `: ${detail}` : ""}`); }
  catch (e) { await fail(`${name}: ${e?.message ?? e}`); }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

await step("4a throwaway home, pre-stamped first-run marker, fixture repo", async () => {
  fs.mkdirSync(LOOM_HOME, { recursive: true });
  // The marker is stamped through the INSTALLED package's own db module, so the daemon's first boot cannot auto-launch a real claude;
  // LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 in the daemon env is the second, independent barrier.
  const { Db } = await import(pathToFileURL(path.join(pkg, "dist", "db.js")).href);
  const { SETUP_FIRST_RUN_KEY } = await import(pathToFileURL(path.join(pkg, "dist", "setup", "first-run.js")).href);
  const db = new Db(path.join(LOOM_HOME, "loom.db"));
  try { db.setMeta(SETUP_FIRST_RUN_KEY, new Date().toISOString()); must(!!db.getMeta(SETUP_FIRST_RUN_KEY), "marker did not read back"); } finally { db.close(); }
  fs.mkdirSync(repoDir, { recursive: true });
  const g = (...a) => spawnSync("git", ["-c", "user.name=linux-smoke", "-c", "user.email=linux-smoke@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: repoDir, encoding: "utf8" });
  must(g("init", "-q", "-b", "main").status === 0, "git init failed");
  fs.writeFileSync(path.join(repoDir, "README.md"), "linux smoke fixture\n");
  must(g("add", "-A").status === 0 && g("commit", "-q", "-m", "chore(docs): fixture").status === 0, "fixture commit failed");
  return "marker stamped and read back";
});

await step("4b loom --version and `loom start --detach`", async () => {
  const v = loom(["--version"]);
  must(v.code === 0 && /\d+\.\d+\.\d+/.test(v.out), `--version exit ${v.code}: ${v.out.slice(0, 200)}`);
  const s = loom(["start", "--detach", "--no-open", "--port", String(PORT)], 240000);
  console.log(`start exit ${s.code}: ${s.out.split("\n").map((l) => l.replace(/token=[^\s&]+/g, "token=<redacted>")).slice(-6).join(" | ")}`);
  must(s.code === 0, `loom start --detach exit ${s.code}`);
  try { daemonPid = JSON.parse(fs.readFileSync(path.join(LOOM_HOME, "daemon.pid"), "utf8")).pid; } catch { /* checked below */ }
  must(Number.isInteger(daemonPid) && alive(daemonPid), "no live daemon pid in the pid file");
  return `version ${v.out}, daemon pid ${daemonPid}`;
});

await step("5 ready: /api/version, /api/projects, web shell", async () => {
  let ver = null;
  for (let i = 0; i < 120 && !ver; i++) { try { const r = await api("GET", "/api/version"); if (r.status === 200) ver = r.json; } catch { /* not listening yet */ } if (!ver) await sleep(1000); }
  must(ver?.version, "daemon never answered /api/version within 120s");
  const p = await api("GET", "/api/projects");
  must(p.status === 200 && Array.isArray(p.json), `GET /api/projects -> ${p.status} ${p.text.slice(0, 120)}`);
  const shell = await api("GET", "/");
  must(shell.status === 200 && /<div id="root">/.test(shell.text), `GET / -> ${shell.status}, no web shell root element`);
  const asset = shell.text.match(/(?:src|href)="(\/assets\/[^"]+\.js)"/)?.[1];
  must(asset, "web shell names no /assets/*.js bundle");
  const a = await api("GET", asset);
  must(a.status === 200 && a.text.length > 1000, `GET ${asset} -> ${a.status}, ${a.text.length} bytes`);
  return `version ${ver.version}, ${p.json.length} project(s), shell ${shell.text.length} bytes, bundle ${a.text.length} bytes`;
});

let sessionId = null;
await step("6 project + agent + session against the fake engine", async () => {
  const pr = await api("POST", "/api/projects", { name: "linux-smoke", repoPath: repoDir });
  must(pr.status === 201 && pr.json?.id, `POST /api/projects -> ${pr.status} ${pr.text.slice(0, 200)}`);
  const kickoff = "LINUX-SMOKE-KICKOFF please acknowledge";
  const ag = await api("POST", `/api/projects/${pr.json.id}/agents`, { name: "smoke-agent", startupPrompt: kickoff });
  must(ag.status === 201 && ag.json?.id, `POST agents -> ${ag.status} ${ag.text.slice(0, 200)}`);
  const se = await api("POST", `/api/agents/${ag.json.id}/sessions`, {});
  must(se.status >= 200 && se.status < 300 && se.json?.id, `POST sessions -> ${se.status} ${se.text.slice(0, 300)}`);
  sessionId = se.json.id;
  console.log(`session start response: ${se.status} ${se.text.slice(0, 700)}`);
  const one = await api("GET", `/api/sessions/${sessionId}`);
  const all = await api("GET", "/api/sessions");
  console.log(`GET /api/sessions/:id -> ${one.status} ${one.text.slice(0, 200)}; GET /api/sessions -> ${all.status} ${Array.isArray(all.json) ? `${all.json.length} row(s)` : all.text.slice(0, 100)}`);
  let last = null, sawKickoff = false;
  for (let i = 0; i < 90; i++) {
    const list = await api("GET", `/api/agents/${ag.json.id}/sessions`);
    if (i === 0) console.log(`session list: ${list.status} ${Array.isArray(list.json) ? `${list.json.length} row(s)` : list.text.slice(0, 120)}`);
    last = Array.isArray(list.json) ? list.json.find((s) => s.id === sessionId) : null;
    sawKickoff = readJsonl(fakeLog).some((e) => e.ev === "prompt" && String(e.prompt).includes("LINUX-SMOKE-KICKOFF"));
    if (last?.processState === "live" && sawKickoff) break;
    await sleep(1000);
  }
  const events = readJsonl(fakeLog);
  const hooks = events.filter((e) => e.ev === "hook").map((e) => e.event).join(",");
  console.log(`session row: processState=${last?.processState} status=${last?.status ?? "-"} fake-engine events: ${events.map((e) => e.ev).join(",")}`);
  must(events.some((e) => e.ev === "boot"), "the fake engine never booted (LOOM_CLAUDE_BIN not used)");
  must(events.some((e) => e.ev === "hook" && e.event === "SessionStart"), `no SessionStart hook reached the daemon (hooks seen: ${hooks || "none"})`);
  must(last?.processState === "live", `session never reached processState live (last: ${last?.processState})`);
  must(sawKickoff, "the fake engine never received the kickoff prompt on stdin");
  return `session ${sessionId} live, kickoff received, hooks ${hooks}`;
});

const enginePids = [...new Set(readJsonl(fakeLog).map((e) => e.pid))];
await step("7a loom status", async () => {
  const s = loom(["status", "--port", String(PORT)]);
  console.log(`status exit ${s.code}: ${s.out.replace(/token=[^\s&]+/g, "token=<redacted>").split("\n").join(" | ").slice(0, 300)}`);
  must(s.code === 0, `loom status exit ${s.code}`);
  const found = runPids();
  must(found.length >= 1, `positive control failed: the /proc scan found no process carrying this run's LOOM_HOME while the daemon is up`);
  must(enginePids.some((p) => alive(p)), "the fake engine is not alive while its session is live");
  return `process scan sees ${found.length} process(es) of this run while it is up (positive control), engine pids ${enginePids.join(",")}`;
});

await step("7b loom stop", async () => {
  const s = loom(["stop"]);
  console.log(`stop exit ${s.code}: ${s.out.split("\n").join(" | ").slice(0, 300)}`);
  must(s.code === 0, `loom stop exit ${s.code}`);
  return "exit 0";
});

await step("8 no process of this run survives", async () => {
  let left = runPids();
  for (let i = 0; i < 30 && left.length; i++) { await sleep(1000); left = runPids(); }
  const stray = [daemonPid, ...enginePids].filter((p) => p && alive(p));
  must(left.length === 0, `${left.length} process(es) still carry this run's LOOM_HOME: ${left.join(",")}`);
  must(stray.length === 0, `captured pid(s) still alive: ${stray.join(",")}`);
  let up = true; try { await fetch(base + "/api/version", { signal: AbortSignal.timeout(2000) }); } catch { up = false; }
  must(!up, `port ${PORT} still answers after stop`);
  return `0 process(es) by LOOM_HOME scan, captured pids ${[daemonPid, ...enginePids].join(",")} gone, port closed`;
});

console.log("SMOKE-PASS");
