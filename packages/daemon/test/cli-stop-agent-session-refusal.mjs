import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1); this test touches no Db.
// Card 86ee51fd: the STOP/RESTART management commands (`loom stop|restart|update`, `pnpm daemon:stable:stop`)
// must refuse from an AGENT session against a real Loom home — an agent shell stopping the live daemon takes
// every other session down. Same predicate as the boot refusal (bin/lib/agent-session-home.mjs).
//
// Layout: a throwaway packaged-shaped tree (the real bin/) and repo-shaped tree (the real
// scripts/daemon-supervisor-stop.mjs) around a STUB daemon that serves /api/version + POST /internal/shutdown.
// "Real home" is simulated through the LOOM_DAEMON_HOME stamp (== LOOM_HOME, a sandbox dir): the predicate's
// default real base is the OS account's home, which a sandboxed HOME cannot move, so the real ~/.loom is never touched.
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { reserveHermeticPort } from "./_hermetic-port.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, "..", "..", "..");
const HARD_BOUND_MS = 60_000;

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const STUB = `
import http from "node:http";
const server = http.createServer((req, res) => {
  if (req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"version":"0.0.0-stub"}'); return; }
  if (req.url === "/internal/shutdown" && req.method === "POST") { res.writeHead(202); res.end(); setTimeout(() => process.exit(0), 50); return; }
  res.writeHead(404); res.end();
});
server.listen(Number(process.env.LOOM_PORT), "127.0.0.1");
`;

const sandboxHome = mkdtempManaged("as-home-");
const hermeticRoot = mkdtempManaged("as-hroot-");
const realLikeHome = path.join(mkdtempManaged("as-real-"), ".loom");
fs.mkdirSync(realLikeHome, { recursive: true });
const pkg = mkdtempManaged("as-pkg-");
const repo = mkdtempManaged("as-repo-");

fs.cpSync(path.join(REPO, "bin"), path.join(pkg, "bin"), { recursive: true });
fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "loomctl", version: "0.0.0-stub" }));
fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
const stubEntry = path.join(pkg, "dist", "index.js");
fs.writeFileSync(stubEntry, STUB);
const CLI = path.join(pkg, "bin", "loom.mjs");

fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
fs.copyFileSync(path.join(REPO, "scripts", "daemon-supervisor-stop.mjs"), path.join(repo, "scripts", "daemon-supervisor-stop.mjs"));
fs.cpSync(path.join(REPO, "bin", "lib"), path.join(repo, "bin", "lib"), { recursive: true });
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ type: "module" }));
const SUP_STOP = path.join(repo, "scripts", "daemon-supervisor-stop.mjs");

const AGENT = { LOOM_WORKTREE: "x", LOOM_SCRATCH_DIR: "y", LOOM_PROJECT_WORK_DIR: "z", LOOM_DAEMON_HOME: realLikeHome, LOOM_ALLOW_REAL_HOME_IN_SESSION: undefined };
// This test itself runs inside an agent session, so the "human" env must delete every marker explicitly.
const HUMAN = { LOOM_WORKTREE: undefined, LOOM_SCRATCH_DIR: undefined, LOOM_PROJECT_WORK_DIR: undefined, LOOM_DAEMON_HOME: undefined, LOOM_ALLOW_REAL_HOME_IN_SESSION: undefined };
const env = (extra) => hermeticSpawnEnv({ loomHome: hermeticRoot, loomHomeEnv: realLikeHome, extra: { LOOM_PORT: undefined, HOME: sandboxHome, USERPROFILE: sandboxHome, LOOM_TEST: "1", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", ...extra } });

function runBounded(args, e, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: e, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false;
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => { try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ } }, HARD_BOUND_MS);
    child.on("exit", (code) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
function httpOk(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/version", timeout: 1000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}
async function waitUntil(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

const cleanupPids = [];
const port = await reserveHermeticPort();
let seq = 0;
// A fresh live stub + the pid records both stop paths read (daemon.pid for the CLI, daemon-supervisor.pid for the script).
async function startLive() {
  const child = spawn(process.execPath, [stubEntry], { env: env({ ...HUMAN, LOOM_PORT: String(port) }), stdio: "ignore" });
  cleanupPids.push(child.pid);
  const exited = new Promise((r) => child.on("exit", r));
  if (!(await waitUntil(() => httpOk(port), 20_000))) throw new Error("stub daemon did not come up");
  const base = { pid: child.pid, port, url: `http://127.0.0.1:${port}`, entry: stubEntry, version: "0.0.0-stub", startedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(realLikeHome, "daemon.pid"), JSON.stringify(base) + "\n");
  fs.writeFileSync(path.join(realLikeHome, "daemon-supervisor.pid"), JSON.stringify(base) + "\n");
  return { child, exited, label: `#${++seq}` };
}
const downWithin = async (exited, ms) => Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

try {
  // ---- AGENT env: every stop-shaped command refuses and the live daemon stays up -------------------------
  const live = await startLive();
  const cases = [
    ["loom stop", () => runBounded([CLI, "stop"], env(AGENT), pkg)],
    ["loom restart", () => runBounded([CLI, "restart", "--detach", "--no-open", "--port", String(port)], env(AGENT), pkg)],
    ["loom update", () => runBounded([CLI, "update", "--port", String(port)], env(AGENT), pkg)],
    ["daemon:stable:stop script", () => runBounded([SUP_STOP], env(AGENT), repo)],
  ];
  for (const [name, run] of cases) {
    const r = await run();
    check(`[agent] ${name} refuses with a non-zero exit (code=${r.code})`, r.code !== 0 && r.code !== null);
    check(`[agent] ${name} names the agent session and the opt-in`, /agent session/i.test(r.stderr) && /LOOM_ALLOW_REAL_HOME_IN_SESSION/.test(r.stderr));
    check(`[agent] ${name}: the live daemon still answers`, await httpOk(port));
  }
  check("[agent] the pid records were left in place", fs.existsSync(path.join(realLikeHome, "daemon.pid")) && fs.existsSync(path.join(realLikeHome, "daemon-supervisor.pid")));

  // ---- agent env on a THROWAWAY home (no stamp match, not <account>/.loom): proceeds and stops ------------
  const tmpHome = mkdtempManaged("as-tmphome-");
  const rec = fs.readFileSync(path.join(realLikeHome, "daemon.pid"), "utf8");
  fs.writeFileSync(path.join(tmpHome, "daemon.pid"), rec);
  const tmpStop = await runBounded([CLI, "stop"], hermeticSpawnEnv({ loomHome: hermeticRoot, loomHomeEnv: tmpHome, extra: { LOOM_PORT: undefined, HOME: sandboxHome, USERPROFILE: sandboxHome, LOOM_TEST: "1", ...AGENT } }), pkg);
  check(`[agent, throwaway home] loom stop is NOT refused and stops the daemon (code=${tmpStop.code})`, tmpStop.code === 0 && await downWithin(live.exited, 20_000));

  // ---- no marker: loom stop stops it ---------------------------------------------------------------------
  const a = await startLive();
  const h1 = await runBounded([CLI, "stop"], env(HUMAN), pkg);
  check(`[human] loom stop exits 0 (code=${h1.code})`, h1.code === 0);
  check("[human] the daemon actually exited", await downWithin(a.exited, 20_000));

  // ---- no marker: the supervisor-stop script stops it ----------------------------------------------------
  const b = await startLive();
  const h2 = await runBounded([SUP_STOP], env(HUMAN), repo);
  check(`[human] daemon:stable:stop script exits 0 (code=${h2.code})`, h2.code === 0);
  check("[human] the daemon actually exited (supervisor-stop)", await downWithin(b.exited, 20_000));

  // ---- human-only opt-in, even with the agent markers: stops ---------------------------------------------
  const c = await startLive();
  const o1 = await runBounded([CLI, "stop"], env({ ...AGENT, LOOM_ALLOW_REAL_HOME_IN_SESSION: "1" }), pkg);
  check(`[opt-in] loom stop proceeds with LOOM_ALLOW_REAL_HOME_IN_SESSION=1 (code=${o1.code})`, o1.code === 0 && await downWithin(c.exited, 20_000));
  const d = await startLive();
  const o2 = await runBounded([SUP_STOP], env({ ...AGENT, LOOM_ALLOW_REAL_HOME_IN_SESSION: "1" }), repo);
  check(`[opt-in] daemon:stable:stop script proceeds with the opt-in (code=${o2.code})`, o2.code === 0 && await downWithin(d.exited, 20_000));
} finally {
  for (const pid of cleanupPids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
