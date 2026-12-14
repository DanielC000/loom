// loom:not-a-test — card 8deeba44 investigation harness (NOT part of the suite; never run by the gate).
// Question: does a claude-shaped engine (daemon -> cmd.exe npm shim -> node) outlive a daemon exit on Windows?
//
// EVIDENCE COPY — this file does NOT run from docs/investigations/. It imports `../test/_hermetic-spawn-env.mjs` and
// resolves `../dist/index.js` relative to ITSELF (ESM resolves from the script's own location, ignoring cwd), so copy it
// into a directory ONE level under packages/daemon (e.g. packages/daemon/scratch-8deeba44/), build first
// (`pnpm build`), and run it from packages/daemon. Delete the copy afterwards; never commit it under packages/daemon.
// The exact invocation used for the recorded matrix (cwd = packages/daemon, 6 sessions, maxwait 120 s):
//   node scratch-8deeba44/engine-orphan-repro.mjs --stop graceful --load none --sessions 6 --maxwait 120 --tag m-graceful-none
//   (likewise --stop kill, --load cpu; and for the extra variants: --engine stubborn --sessions 6 --maxwait 90, or --engine plain --sessions 10 --maxwait 90)
//
// Usage: node scratch-8deeba44/engine-orphan-repro.mjs --stop graceful|kill --load none|cpu [--sessions 6] [--maxwait 120] [--tag x]
// Hermetic: own temp LOOM_HOME (short, under os.tmpdir()), own free LOOM_PORT, sandboxed HOME/USERPROFILE,
// LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1, LOOM_CLAUDE_BIN = a stand-in engine behind a REAL npm cmd-shim shape.
// Never launches a real claude. Every kill is scoped to a pid captured here AND verified by creation time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hermeticSpawnEnv } from "../test/_hermetic-spawn-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonDir = path.resolve(here, "..");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const STOP = arg("stop", "graceful"), LOAD = arg("load", "none");
const SESSIONS = Number(arg("sessions", "6")), MAXWAIT = Number(arg("maxwait", "120")) * 1000, TAG = arg("tag", `${STOP}-${LOAD}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...a);

// ---- RAM gate (raw KB FreePhysicalMemory >= 2621440), recorded ----
const freeKb = Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" }).trim());
log(`RAM gate: FreePhysicalMemory=${freeKb} KB (need >= 2621440)`);
if (!(freeKb >= 2621440)) { console.log(JSON.stringify({ tag: TAG, aborted: "ram-gate", freeKb })); process.exit(2); }

// ---- process table via CIM (ParentProcessId survives parent death, so a pre-stop snapshot is the chain) ----
function procTable() {
  const ps = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=$_.Name; created=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); cmd=$_.CommandLine } } | ConvertTo-Json -Compress";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const j = JSON.parse(out); return Array.isArray(j) ? j : [j];
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
function descendants(table, root) {
  const byParent = new Map(); for (const p of table) { (byParent.get(p.ppid) ?? byParent.set(p.ppid, []).get(p.ppid)).push(p); }
  const out = [], q = [root];
  while (q.length) { const c = q.shift(); for (const k of byParent.get(c) ?? []) { if (k.pid !== c) { out.push(k); q.push(k.pid); } } }
  return out;
}

// ---- hermetic fixture dirs ----
const home = fs.mkdtempSync(path.join(os.tmpdir(), "l8d-"));
const marker = `l8d-engine-${path.basename(home)}`;
const installDir = path.join(home, "npm-install");
const entryRel = `node_modules\\${marker}\\bin\\engine.mjs`;
fs.mkdirSync(path.join(installDir, "node_modules", marker, "bin"), { recursive: true });
// Stand-in engine: idle, raw-mode stdin like an ink TUI, keepalive timer, NO signal handlers, never exits on its own.
fs.writeFileSync(path.join(installDir, "node_modules", marker, "bin", "engine.mjs"), [
  "if (process.argv.includes('--version')) { console.log('2.1.287 (stand-in)'); process.exit(0); }",
  "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
  "process.stdin.resume(); process.stdin.on('data', () => {});",
  "setInterval(() => process.stdout.write('ENGINE_ALIVE\\n'), 2000);",
  ...(arg("engine", "plain") === "stubborn" ? ["for (const s of ['SIGHUP','SIGINT','SIGBREAK','SIGTERM']) process.on(s, () => {});"] : []),
].join("\n"));
const shim = path.join(installDir, "claude.cmd");
fs.writeFileSync(shim, [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entryRel}" %*`, "",
].join("\r\n"));
const repo = path.join(home, "repo"); fs.mkdirSync(repo);
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");

const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const env = hermeticSpawnEnv({ loomHome: home, port, extra: {
  LOOM_CLAUDE_BIN: shim, LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1", LOOM_PYTHON_NO_PROVISION: "1", LOOM_DEV: "0",
  TURBO_CONFIG_DIR_PATH: path.join(home, ".userhome-sandbox"),
} });
const dlog = fs.openSync(path.join(home, "daemon.log"), "w");
const daemon = spawn(process.execPath, [path.join(daemonDir, "dist", "index.js")], { env, cwd: daemonDir, stdio: ["ignore", dlog, dlog], windowsHide: true });
const daemonPid = daemon.pid; let daemonExitAt = null, daemonExitCode = null;
daemon.on("exit", (c, s) => { daemonExitAt = performance.now(); daemonExitCode = c ?? s; });
log(`daemon pid=${daemonPid} port=${port} home=${home} stop=${STOP} load=${LOAD} sessions=${SESSIONS}`);

const base = `http://127.0.0.1:${port}`;
let token = null;
const api = async (method, p, body) => {
  const headers = { "content-type": "application/json" }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j };
};
const loads = []; const result = { tag: TAG, stop: STOP, load: LOAD, sessions: SESSIONS, freeKbAtStart: freeKb, daemonPid, port };
async function cleanup(survivors) {
  // kill ONLY captured pids, each verified by creation time against the pre-stop snapshot
  const table = procTable(); const killed = [];
  for (const s of survivors) {
    const cur = table.find((p) => p.pid === s.pid);
    if (cur && cur.created === s.created) { try { process.kill(s.pid); killed.push(s.pid); } catch { /* gone */ } }
  }
  for (const l of loads) { try { if (alive(l.pid)) process.kill(l.pid); } catch { /* */ } }
  if (alive(daemonPid)) { try { process.kill(daemonPid); } catch { /* */ } }
  return killed;
}
try {
  const t0 = Date.now();
  for (;;) { if (daemonExitAt) throw new Error("daemon exited during boot: " + fs.readFileSync(path.join(home, "daemon.log"), "utf8").slice(-1500)); try { const r = await fetch(base + "/api/projects"); if (r.ok) break; } catch { /* */ } if (Date.now() - t0 > 90000) throw new Error("daemon not ready in 90s"); await sleep(500); }
  token = fs.readFileSync(path.join(home, "gateway-loopback.key"), "utf8").trim();
  const proj = await api("POST", "/api/projects", { name: "l8d", repoPath: repo });
  if (proj.status !== 201) throw new Error("project create " + JSON.stringify(proj));
  const pid_ = proj.body.id;
  const ag = await api("POST", `/api/projects/${pid_}/agents`, { name: "l8d-agent", startupPrompt: "idle" });
  if (ag.status !== 201) throw new Error("agent create " + JSON.stringify(ag));
  const agent = ag.body;
  const started = [];
  for (let i = 0; i < SESSIONS; i++) {
    const r = await api("POST", `/api/agents/${agent.id}/sessions`, { role: "plain" });
    started.push({ status: r.status, id: r.body?.id?.slice?.(0, 8), err: r.status >= 300 ? r.body : undefined });
  }
  result.started = started; log("sessions:", JSON.stringify(started));
  // wait for the engine chain to exist: count node procs carrying our marker
  let table = [], engines = [];
  for (let i = 0; i < 60; i++) { await sleep(1000); table = procTable(); engines = table.filter((p) => p.cmd && p.cmd.includes(marker) && p.name.toLowerCase() === "node.exe"); if (engines.length >= SESSIONS) break; }
  log(`engine node procs found: ${engines.length}`);
  await sleep(5000); table = procTable();
  const desc = descendants(table, daemonPid);
  result.preStopChain = desc.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, created: p.created, cmd: (p.cmd ?? "").slice(0, 140).replace(home, "<HOME>") }));
  const watch = desc.map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, created: p.created, isEngineNode: !!(p.cmd && p.cmd.includes(marker) && p.name.toLowerCase() === "node.exe") }));
  result.engineCount = watch.filter((w) => w.isEngineNode).length;
  log(`descendants of daemon: ${watch.length}; engine nodes: ${result.engineCount}`);
  log("chain names:", [...new Set(watch.map((w) => w.name))].join(", "));

  if (LOAD === "cpu") {
    const n = os.cpus().length;
    for (let i = 0; i < n; i++) { const c = spawn(process.execPath, ["-e", "const e=Date.now()+300000;for(;Date.now()<e;){}"], { stdio: "ignore", windowsHide: true }); loads.push({ pid: c.pid }); }
    log(`cpu burst: ${n} busy node procs (captured pids), settling 8s`); await sleep(8000);
  }
  result.freeKbBeforeStop = Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" }).trim());

  const tStop = performance.now();
  if (STOP === "graceful") { const r = await api("POST", "/internal/shutdown", {}); result.shutdownResp = r.status; }
  else { process.kill(daemonPid); /* TerminateProcess on the captured daemon pid only */ }
  while (!daemonExitAt && performance.now() - tStop < 90000) await sleep(50);
  result.daemonExitMs = daemonExitAt ? Math.round(daemonExitAt - tStop) : null; result.daemonExitCode = daemonExitCode;
  log(`daemon exit after ${result.daemonExitMs}ms code=${daemonExitCode}`);
  const tExit = daemonExitAt ?? performance.now();
  const died = new Map(); const deadline = performance.now() + MAXWAIT;
  while (performance.now() < deadline) {
    for (const w of watch) if (!died.has(w.pid) && !alive(w.pid)) died.set(w.pid, Math.round(performance.now() - tExit));
    if (died.size === watch.length) break; await sleep(100);
  }
  const survivors = watch.filter((w) => !died.has(w.pid));
  result.perPid = watch.map((w) => ({ pid: w.pid, name: w.name, engineNode: w.isEngineNode, diedAfterDaemonExitMs: died.get(w.pid) ?? null }));
  const eng = watch.filter((w) => w.isEngineNode).map((w) => died.get(w.pid));
  result.engineDeathMs = { min: Math.min(...eng.filter((x) => x != null)), max: Math.max(...eng.filter((x) => x != null)), survivors: eng.filter((x) => x == null).length };
  if (survivors.length) {
    const t2 = procTable(); result.survivors = survivors.map((s) => {
      const cur = t2.find((p) => p.pid === s.pid); const par = t2.find((p) => p.pid === s.ppid);
      return { pid: s.pid, name: s.name, ppid: s.ppid, parentAlive: !!par && par.created < s.created, parentName: par?.name, created: new Date(s.created).toISOString(), stillAliveSamePid: !!cur && cur.created === s.created, ageAtReportMs: Date.now() - s.created, cmd: (cur?.cmd ?? "").slice(0, 160).replace(home, "<HOME>") };
    });
    result.consoleHosts = t2.filter((p) => /^(OpenConsole|conhost)\.exe$/i.test(p.name) && watch.some((w) => w.pid === p.pid)).map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name }));
    result.cleanupKilled = await cleanup(survivors);
  } else await cleanup([]);
} catch (e) { result.error = String(e.stack ?? e); await cleanup([]); }
console.log("RESULT " + JSON.stringify(result));
fs.mkdirSync(path.join(here, "out"), { recursive: true });
fs.writeFileSync(path.join(here, "out", `${TAG}-${Date.now()}.json`), JSON.stringify(result, null, 1));
await sleep(500);
try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); } catch { /* leave for inspection */ }
process.exit(result.error ? 1 : 0);
