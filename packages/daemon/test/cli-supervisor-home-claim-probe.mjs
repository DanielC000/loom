import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1); this test touches no Db.
// Card f11e8cfe: a REFUSED second start (CLI foreground, CLI --detach on another port, the supervisor) must
// write NOTHING into a LOOM_HOME a live daemon owns — not its daemon.pid, crash.log, or daemon-output.log.
//
// The launchers PROBE the daemon's home claim (home-lock.ts probeHomeOwner) before their own home writes; the
// daemon's own acquireHomeLock stays the authority (the stub daemon below calls the REAL compiled one).
// Layout: a throwaway packaged-shaped tree (CLI) and repo-shaped tree (supervisor) under temp dirs, each with
// the real launcher files, the real compiled home-lock.js and a STUB dist/index.js that claims the home
// exactly like the daemon's main() does, then serves /api/version + /internal/shutdown. No real daemon, no
// claude, no turbo (a fake `pnpm` on PATH). HOME/USERPROFILE are sandboxed.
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
const REAL_HOME_LOCK = path.join(__dirname, "..", "dist", "home-lock.js");
const HARD_BOUND_MS = 90_000;

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

if (!fs.existsSync(REAL_HOME_LOCK)) { console.error("FAIL  packages/daemon/dist/home-lock.js missing — run `pnpm --filter @loom/daemon build` first"); await finishAndExit(1); }

const STUB = `
import { acquireHomeLock } from "./home-lock.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const home = process.env.LOOM_HOME;
let lock;
try { lock = await acquireHomeLock(home); } catch (e) { console.error(e.message); process.exit(1); }
fs.appendFileSync(path.join(home, "stub-boots.log"), process.pid + "\\n");
if (process.env.LOOM_STUB_MODE === "restart-once") {
  const marker = path.join(home, "stub-restarted");
  if (!fs.existsSync(marker)) { fs.writeFileSync(marker, "1"); lock.release(); process.exit(75); }
  lock.release(); process.exit(0);
}
const server = http.createServer((req, res) => {
  if (req.url === "/api/version") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"version":"0.0.0-stub"}'); return; }
  if (req.url === "/internal/shutdown" && req.method === "POST") { res.writeHead(202); res.end(); setTimeout(() => { lock.release(); process.exit(0); }, 50); return; }
  res.writeHead(404); res.end();
});
server.listen(Number(process.env.LOOM_PORT), "127.0.0.1");
`;

// Built via hermeticSpawnEnv (the launcher-env guard): `home` is the child's LOOM_HOME (loomHomeEnv); the helper's own
// CODEX_HOME sandbox lives under a separate root so nothing extra lands inside `home`; HOME/USERPROFILE stay this test's
// own `sandboxHome` (the "real home" simulation below depends on it).
let hermeticRoot = null;
function sandboxEnv(home, sandboxHome, extra = {}) {
  hermeticRoot ??= mkdtempManaged("hc-hroot-");
  return hermeticSpawnEnv({ loomHome: hermeticRoot, loomHomeEnv: home, extra: { LOOM_PORT: undefined, HOME: sandboxHome, USERPROFILE: sandboxHome, LOOM_TEST: "1", LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", ...extra } });
}

function runBounded(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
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
const readBytes = (p) => (fs.existsSync(p) ? fs.readFileSync(p) : null);
const sameBytes = (a, b) => a !== null && b !== null && Buffer.compare(a, b) === 0;

// ---- fixtures ------------------------------------------------------------------------------------------
const sandboxHome = mkdtempManaged("hc-home-");
const home = mkdtempManaged("hc-loom-");
const pkg = mkdtempManaged("hc-pkg-");
const repo = mkdtempManaged("hc-repo-");

// packaged-shaped tree for the CLI
fs.cpSync(path.join(REPO, "bin"), path.join(pkg, "bin"), { recursive: true });
fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "loomctl", version: "0.0.0-stub" }));
fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
fs.copyFileSync(REAL_HOME_LOCK, path.join(pkg, "dist", "home-lock.js"));
fs.writeFileSync(path.join(pkg, "dist", "index.js"), STUB);
const stubEntry = path.join(pkg, "dist", "index.js");
const CLI = path.join(pkg, "bin", "loom.mjs");

// repo-shaped tree for the supervisor
fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
fs.copyFileSync(path.join(REPO, "scripts", "daemon-supervisor.mjs"), path.join(repo, "scripts", "daemon-supervisor.mjs"));
fs.cpSync(path.join(REPO, "scripts", "lib"), path.join(repo, "scripts", "lib"), { recursive: true });
fs.cpSync(path.join(REPO, "bin", "lib"), path.join(repo, "bin", "lib"), { recursive: true });
fs.mkdirSync(path.join(repo, "packages", "daemon", "dist"), { recursive: true });
fs.copyFileSync(REAL_HOME_LOCK, path.join(repo, "packages", "daemon", "dist", "home-lock.js"));
fs.writeFileSync(path.join(repo, "packages", "daemon", "dist", "index.js"), STUB);
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ type: "module" }));
const fakeBin = path.join(repo, "fakebin");
fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, "pnpm.cmd"), "@echo off\r\nexit /b 0\r\n");
fs.writeFileSync(path.join(fakeBin, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const SUP = path.join(repo, "scripts", "daemon-supervisor.mjs");
function supervisorEnv(h, extra) {
  const env = sandboxEnv(h, sandboxHome, extra);
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = fakeBin + path.delimiter + (env[pathKey] ?? "");
  return env;
}

const livePort = await reserveHermeticPort();
const otherPort = await reserveHermeticPort();
const cleanupPids = [];
let live = null;

try {
  // ---- a LIVE daemon (stub) owns `home` ----------------------------------------------------------------
  live = spawn(process.execPath, [stubEntry], { env: sandboxEnv(home, sandboxHome, { LOOM_PORT: String(livePort) }), stdio: "ignore" });
  cleanupPids.push(live.pid);
  const liveExited = new Promise((r) => live.on("exit", r));
  check("[live] the stub daemon claimed the home and answers /api/version", await waitUntil(() => httpOk(livePort), 20_000));
  const pidFile = path.join(home, "daemon.pid");
  fs.writeFileSync(pidFile, JSON.stringify({ pid: live.pid, port: livePort, url: `http://127.0.0.1:${livePort}`, entry: stubEntry, version: "0.0.0-stub", startedAt: new Date().toISOString() }, null, 2) + "\n");
  const crashLog = path.join(home, "crash.log");
  const outLog = path.join(home, "logs", "daemon-output.log");
  fs.mkdirSync(path.dirname(outLog), { recursive: true });
  fs.writeFileSync(crashLog, "CRASH-SENTINEL\n");
  fs.writeFileSync(outLog, "OUTPUT-SENTINEL\n");
  const before = { pid: readBytes(pidFile), crash: readBytes(crashLog), out: readBytes(outLog), boots: readBytes(path.join(home, "stub-boots.log")) };

  // ---- 1. CLI foreground, refused ----------------------------------------------------------------------
  const fg = await runBounded([CLI, "start", "--no-open", "--port", String(otherPort)], sandboxEnv(home, sandboxHome), pkg);
  check(`[cli fg] refused with a non-zero exit (code=${fg.code})`, fg.code !== 0 && fg.code !== null);
  check("[cli fg] says another daemon owns the home", /another Loom daemon .*owns/i.test(fg.stderr + fg.stdout));
  check("[cli fg] the live daemon's daemon.pid is byte-identical", sameBytes(readBytes(pidFile), before.pid));

  // ---- 2. CLI detached on ANOTHER port, refused --------------------------------------------------------
  const dt = await runBounded([CLI, "start", "--detach", "--no-open", "--port", String(otherPort)], sandboxEnv(home, sandboxHome), pkg);
  check(`[cli detach] refused with a non-zero exit (code=${dt.code})`, dt.code !== 0 && dt.code !== null);
  check("[cli detach] says another daemon owns the home", /another Loom daemon .*owns/i.test(dt.stderr + dt.stdout));
  check("[cli detach] the live daemon's daemon.pid is byte-identical", sameBytes(readBytes(pidFile), before.pid));
  check("[cli detach] no detached child was launched (stub-boots.log unchanged)", sameBytes(readBytes(path.join(home, "stub-boots.log")), before.boots));

  // ---- 3. supervisor, refused --------------------------------------------------------------------------
  const sup = await runBounded([SUP], supervisorEnv(home, { LOOM_PORT: String(otherPort) }), repo);
  check(`[supervisor] refused with a non-zero exit (code=${sup.code})`, sup.code !== 0 && sup.code !== null);
  check("[supervisor] says another daemon owns the home", /another Loom daemon .*owns/i.test(sup.stderr + sup.stdout));
  check("[supervisor] crash.log is untouched (not rotated)", sameBytes(readBytes(crashLog), before.crash) && !fs.existsSync(`${crashLog}.1`));
  check("[supervisor] nothing appended to the live daemon-output.log", sameBytes(readBytes(outLog), before.out));
  check("[supervisor] no daemon child was launched (stub-boots.log unchanged)", sameBytes(readBytes(path.join(home, "stub-boots.log")), before.boots));

  // ---- 4. `loom stop` still stops the live daemon -------------------------------------------------------
  const stop = await runBounded([CLI, "stop"], sandboxEnv(home, sandboxHome), pkg);
  check(`[stop] exits 0 (code=${stop.code})`, stop.code === 0);
  check("[stop] does not claim 'no PID file'", !/no PID file/i.test(stop.stdout + stop.stderr));
  const exited = await Promise.race([liveExited.then(() => true), new Promise((r) => setTimeout(() => r(false), 20_000))]);
  check("[stop] the live daemon actually exited", exited);

  // ---- 5. a LEGIT start is not refused by its own probe -------------------------------------------------
  const legit = await runBounded([CLI, "start", "--detach", "--no-open", "--port", String(livePort)], sandboxEnv(home, sandboxHome), pkg);
  check(`[legit cli detach] first start on a free home succeeds (code=${legit.code})`, legit.code === 0);
  const rec = (() => { try { return JSON.parse(fs.readFileSync(pidFile, "utf8")); } catch { return null; } })();
  if (rec?.pid) cleanupPids.push(rec.pid);
  const stop2 = await runBounded([CLI, "stop"], sandboxEnv(home, sandboxHome), pkg);
  check(`[legit cli detach] loom stop stops it (code=${stop2.code})`, stop2.code === 0 && await waitUntil(async () => !(await httpOk(livePort)), 15_000));

  // ---- 6. supervisor exit-75 relaunch still works (probe passes once the child's claim is released) ------
  const home2 = mkdtempManaged("hc-loom2-");
  const rel = await runBounded([SUP], supervisorEnv(home2, { LOOM_PORT: String(otherPort), LOOM_STUB_MODE: "restart-once" }), repo);
  const boots2 = (readBytes(path.join(home2, "stub-boots.log"))?.toString("utf8") ?? "").split("\n").filter(Boolean).length;
  check(`[supervisor relaunch] exits 0 after one exit-75 restart (code=${rel.code})`, rel.code === 0);
  check(`[supervisor relaunch] the daemon booted twice (boots=${boots2})`, boots2 === 2);
  check("[supervisor relaunch] iteration 2 was reached", /supervisor iteration 2/.test(rel.stdout));

  // ---- 7. an AGENT session on the REAL home refuses before writing anything ---------------------------------
  // The "real home" is simulated through the daemon-home STAMP (LOOM_DAEMON_HOME == LOOM_HOME == a sandbox dir):
  // the predicate's default real-home base is the OS ACCOUNT's home (os.userInfo()), which a sandboxed
  // HOME/USERPROFILE deliberately cannot move, so no test ever touches the real ~/.loom. No
  // LOOM_ALLOW_REAL_HOME_IN_SESSION opt-in is set.
  const { agentSessionOnRealHomeRefusal } = await import(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url).href);
  const realLikeHome = path.join(sandboxHome, ".loom");
  const agentEnv = (extra = {}) => {
    return supervisorEnv(realLikeHome, { LOOM_WORKTREE: "x", LOOM_SCRATCH_DIR: "y", LOOM_PROJECT_WORK_DIR: "z", LOOM_DAEMON_HOME: realLikeHome, LOOM_ALLOW_REAL_HOME_IN_SESSION: undefined, ...extra });
  };
  const agentFg = await runBounded([CLI, "start", "--no-open", "--port", String(otherPort)], agentEnv(), pkg);
  check(`[agent fg] loom start on the real home refuses (code=${agentFg.code})`, agentFg.code !== 0 && /agent session/i.test(agentFg.stderr));
  const agentDt = await runBounded([CLI, "start", "--detach", "--no-open", "--port", String(otherPort)], agentEnv(), pkg);
  check(`[agent detach] loom start --detach on the real home refuses (code=${agentDt.code})`, agentDt.code !== 0 && /agent session/i.test(agentDt.stderr));
  // pre-seed a crash.log in the simulated real home: it must survive the supervisor's refusal un-rotated
  fs.mkdirSync(realLikeHome, { recursive: true });
  fs.writeFileSync(path.join(realLikeHome, "crash.log"), "REAL-CRASH-SENTINEL\n");
  const agentSup = await runBounded([SUP], agentEnv(), repo);
  check(`[agent supervisor] refuses (code=${agentSup.code})`, agentSup.code !== 0 && /agent session/i.test(agentSup.stderr));
  const realFiles = fs.readdirSync(realLikeHome).sort().join(",");
  check(`[agent] nothing was written into the simulated real home (files=${realFiles})`, realFiles === "crash.log" && readBytes(path.join(realLikeHome, "crash.log")).toString() === "REAL-CRASH-SENTINEL\n");
  // negative controls on the predicate itself: no marker, a different home, or the human opt-in each proceed
  const m = { LOOM_WORKTREE: "x" };
  check("[predicate] marker + real home → refuses", agentSessionOnRealHomeRefusal({ env: { ...m, LOOM_DAEMON_HOME: realLikeHome }, homeDir: sandboxHome, loomHome: realLikeHome }) !== null);
  check("[predicate] marker + a DEFAULT-home LOOM_HOME under the given homeDir → refuses (account-home base)", agentSessionOnRealHomeRefusal({ env: m, homeDir: sandboxHome, loomHome: path.join(sandboxHome, ".loom") }) !== null);
  check("[predicate] marker + LOOM_HOME == the daemon-home stamp → refuses; different stamp → proceeds", agentSessionOnRealHomeRefusal({ env: { ...m, LOOM_DAEMON_HOME: home2 }, homeDir: sandboxHome, loomHome: home2 }) !== null && agentSessionOnRealHomeRefusal({ env: { ...m, LOOM_DAEMON_HOME: realLikeHome }, homeDir: sandboxHome, loomHome: home2 }) === null);
  check("[predicate] no marker → proceeds", agentSessionOnRealHomeRefusal({ env: { LOOM_DAEMON_HOME: realLikeHome }, homeDir: sandboxHome, loomHome: realLikeHome }) === null);
  check("[predicate] marker + temp home → proceeds", agentSessionOnRealHomeRefusal({ env: m, homeDir: sandboxHome, loomHome: home2 }) === null);
  check("[predicate] human opt-in env → proceeds", agentSessionOnRealHomeRefusal({ env: { ...m, LOOM_DAEMON_HOME: realLikeHome, LOOM_ALLOW_REAL_HOME_IN_SESSION: "1" }, homeDir: sandboxHome, loomHome: realLikeHome }) === null);
} finally {
  for (const pid of cleanupPids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
await finishAndExit(failures === 0 ? 0 : 1);
