import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { scrubHome } from "./scrub.mjs";

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** Engine pids the fake claude booted since `fromEvent` (its own boot records; never a name or port match). */
export function bootedPids(events, fromEvent = 0) {
  return [...new Set(events.slice(fromEvent).filter((e) => e.ev === "boot").map((e) => e.pid))];
}

/** When (ms) each engine pid logged its boot since `fromEvent`. */
export function bootTimes(events, fromEvent = 0) {
  return new Map(events.slice(fromEvent).filter((e) => e.ev === "boot").map((e) => [e.pid, e.t]));
}

/**
 * node-pty's Windows kill() forks `conpty_console_list_agent`, waits for its process list (5 s timeout, then the shell pid alone) and only then
 * kills each listed pid, so a hard stop's kill can land seconds late on a pid the OS has since given to a new engine. The agent is the observable
 * signal that such a kill is still pending: the number of node processes running it, or null when the table could not be read.
 * `token` narrows the match to command lines carrying it (a selftest counts only its own control, never other processes on the host).
 */
export const KILL_AGENT = "conpty_console_list_agent";
export function killAgentsRunning(token = KILL_AGENT) {
  if (process.platform !== "win32") return Promise.resolve(0);
  const filter = `Name='node.exe' AND CommandLine LIKE '%${token}%'`; // the querying powershell names the agent too, but is not node.exe
  return new Promise((resolve) => execFile("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "${filter}" | Measure-Object).Count`], { encoding: "utf8", windowsHide: true, timeout: COMMAND_LINE_TIMEOUT_MS }, (err, out) => resolve(err || !/^\d+$/.test(out.trim()) ? null : Number(out.trim()))));
}

// Any judge process that sees a daemon log a pty reap/exit stamps this file; a kill agent lives at most its own 5 s timeout, so a start made when the
// stamp is older than KILL_QUIET_MS cannot meet a pending kill and skips the (0.4 s) process-table query. Shared by both shard processes on purpose.
const KILL_MARKER = path.join(os.tmpdir(), "judge-kill-activity");
export const KILL_QUIET_MS = 8000;
let lastStamp = 0;
export function noteKillActivity(now = Date.now()) {
  if (now - lastStamp < 250) return;
  lastStamp = now;
  try { fs.writeFileSync(KILL_MARKER, String(now)); } catch { /* the marker only skips work; without it every start queries */ }
}
export function killsQuiet({ now = Date.now(), read = () => fs.readFileSync(KILL_MARKER, "utf8") } = {}) {
  try {
    const stamp = Number(read());
    return Number.isFinite(stamp) && stamp > 0 && now - stamp > KILL_QUIET_MS;
  } catch { return false; }
}

let warnedUnreadable = false;
const warnUnreadableOnce = (msg) => { if (!warnedUnreadable) { warnedUnreadable = true; console.error(msg); } };

/**
 * Waits (system-wide: another daemon's late kill hits our pids too) until no kill agent runs, bounded by the agent's own 5 s timeout plus slack.
 * Skips the query when no daemon has logged kill activity for KILL_QUIET_MS, unless `force` (a teardown that just stopped sessions). Returns whether it settled.
 * A table that stays unreadable (count null) is logged (once per process by default) and given up on after `unreadableMs`, since waiting the full bound would cost every start.
 */
export async function settleKills({ count = killAgentsRunning, quiet = killsQuiet, force = false, boundMs = 15000, unreadableMs = 2000, pollMs = 150, afterMs = 300, log = warnUnreadableOnce } = {}) {
  if (!force && quiet()) return true;
  const t0 = Date.now();
  let saw = false;
  let unreadableSince = 0;
  for (;;) {
    const n = await count();
    if (n === 0) break;
    saw = true;
    if (n === null) {
      if (!unreadableSince) { unreadableSince = Date.now(); log("settleKills: the process table could not be read; cannot tell whether a kill is pending"); }
      if (Date.now() - unreadableSince > unreadableMs) return false;
    } else unreadableSince = 0;
    if (Date.now() - t0 > boundMs) return false;
    await sleep(pollMs);
  }
  if (saw) await sleep(afterMs); // the daemon handles the agent's reply a tick after the agent exits
  return true;
}

/**
 * Hard-stop every session on the daemon that was not there before the scenario, so a shared daemon does not accumulate live engines,
 * and wait until the daemon no longer reports them live: a singleton start (setup) reuses a session it still counts as live, so the next
 * scenario would be handed a dead engine and a revoked token.
 */
export const LATE_SPAWN_WINDOW_MS = 2000;

const SLOW_STOP_LOG_MS = 2000;

/** Log-only (card d5dcca75): per session, ms from the last stop POST until the daemon stopped reporting it live ("still live" when it never did). */
function logSlowStop(ids, settledAt, mode, elapsedMs) {
  console.error(`[teardown] slow ${mode} stop: ${elapsedMs}ms for ${ids.length} session(s): ${ids.map((id) => `${id.slice(0, 8)}=${settledAt.has(id) ? `${settledAt.get(id)}ms` : "still live"}`).join(" ")}`);
}

/**
 * A manager stopped mid `worker_spawn` still finishes the spawn after the stop (measured: the worker's engine booted 0.6 s after the teardown's stop).
 * Left alone, that engine lands in the next scenario's "before" set and is never stopped, so after a teardown that stopped anything the daemon is
 * watched for LATE_SPAWN_WINDOW_MS and every session that appears in it is stopped too.
 */
export async function stopNewSessions(api, before, timeoutMs = 20000, mode = "hard") {
  const newLive = async () => ((await api.get("/api/sessions")).json ?? []).filter((s) => !before.has(s.id) && s.processState === "live").map((s) => s.id);
  let stoppedAny = false;
  let ids = await newLive();
  for (let quietSince = Date.now(); ; ids = await newLive()) {
    if (ids.length) {
      stoppedAny = true;
      for (const id of ids) await api.post(`/api/sessions/${id}/stop`, { mode });
      const t0 = Date.now();
      const settledAt = new Map();
      for (;;) {
        const live = new Set(((await api.get("/api/sessions")).json ?? []).filter((s) => s.processState === "live").map((s) => s.id));
        const left = ids.filter((id) => live.has(id));
        for (const id of ids) if (!live.has(id) && !settledAt.has(id)) settledAt.set(id, Date.now() - t0);
        if (!left.length) break;
        if (Date.now() - t0 > timeoutMs) { logSlowStop(ids, settledAt, mode, Date.now() - t0); throw new Error(`daemon still reports ${left.length} stopped session(s) after ${timeoutMs}ms`); }
        await sleep(200);
      }
      if (Date.now() - t0 > SLOW_STOP_LOG_MS) logSlowStop(ids, settledAt, mode, Date.now() - t0);
      quietSince = Date.now();
    } else if (!stoppedAny || Date.now() - quietSince >= LATE_SPAWN_WINDOW_MS) break;
    else await sleep(250);
  }
  if (stoppedAny && mode === "hard") await settleKills({ force: true });
}

/** Session ids of the companion configs the daemon holds; none when it answers anything but a 2xx list (the Rust daemon has no such route). */
export async function companionIds(api) {
  const r = await api.get("/api/companion/config");
  return r.status >= 200 && r.status < 300 && Array.isArray(r.json) ? r.json.map((x) => x.sessionId) : [];
}

/**
 * Deletes every companion config that was not there before the scenario. The daemon revives each enabled companion's session on EVERY boot, so one left on a
 * shared daemon is resumed by every later restart in the shard: its engine lands in that scenario's new live set, is stopped and revived again, and fails the teardown.
 */
export async function dropNewCompanions(api, before) {
  for (const id of await companionIds(api)) {
    if (before.has(id)) continue;
    const r = await api.del(`/api/companion/config/${id}`);
    if (r.status < 200 || r.status >= 300) throw new Error(`companion ${id} could not be dropped (status ${r.status})`);
  }
}

/**
 * Companion configs that would make the daemon dial out: enabled WITH a bot token starts a Telegram long-poll gateway. The in-app channel
 * (provisioned, tokenless) is enabled by default and is fine. Pure on the config and status lists so it can be proven against a known-bad list.
 */
export function companionLeaks(configs, statuses) {
  const enabled = new Set((Array.isArray(statuses) ? statuses : []).filter((s) => s?.enabled === true).map((s) => s.sessionId));
  return (Array.isArray(configs) ? configs : []).filter((x) => x?.tokenConfigured === true && enabled.has(x.sessionId)).map((x) => x.sessionId);
}

/** Wait until every pid is gone or `timeoutMs` passes; the pids still alive. */
async function waitGone(pids, timeoutMs) {
  const t0 = Date.now();
  let left = pids.filter(alive);
  while (left.length && Date.now() - t0 < timeoutMs) { await sleep(200); left = left.filter(alive); }
  return left;
}

const COMMAND_LINE_TIMEOUT_MS = 5000;

const COMMAND_LINE_ATTEMPTS = 3;

/**
 * What an `execFile` result says about a pid: `{ cmd, why }`. `why` is null on success, "timed out" (PowerShell start-up outran the bound under load) or
 * "query failed" (the tool could not start, or on win32 ran and exited non-zero: a CIM/WMI error or a DLL-init failure under memory pressure) for a read
 * that says nothing about the pid, and "gone or empty" when the OS answered with no command line. win32 answers "no such process" with exit 0 and empty
 * output; `ps` answers it with a non-zero exit and empty output.
 */
export function classifyCommandLineRead(err, out, platform = process.platform) {
  if (err?.killed) return { cmd: null, why: "timed out" };
  if (err && (typeof err.code !== "number" || platform === "win32")) return { cmd: null, why: "query failed" };
  return err || !out.trim() ? { cmd: null, why: "gone or empty" } : { cmd: out.trim(), why: null };
}

/** One read of a pid's command line, classified by `classifyCommandLineRead`. */
export function readCommandLineOnce(pid, timeoutMs = COMMAND_LINE_TIMEOUT_MS) {
  const [bin, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]]
    : ["ps", ["-ww", "-o", "args=", "-p", String(pid)]];
  return new Promise((resolve) => execFile(bin, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs }, (err, out) => resolve(classifyCommandLineRead(err, out))));
}

/** Retries only a read that said nothing about the pid; each failed attempt is logged with its reason. Never throws. */
export async function readCommandLineDetailed(pid, { once = readCommandLineOnce, attempts = COMMAND_LINE_ATTEMPTS, log = (m) => console.error(m) } = {}) {
  let last = { cmd: null, why: "no attempt" };
  for (let i = 1; i <= attempts; i++) {
    last = await once(pid);
    if (last.cmd || last.why === "gone or empty") break;
    log(`[teardown] command-line read of pid ${pid} ${last.why} (attempt ${i}/${attempts})`);
  }
  return last;
}

/** The command line of a live pid, or null when it cannot be read (gone, refused, timed out on every attempt or empty). */
export const readCommandLine = async (pid, opts) => (await readCommandLineDetailed(pid, opts)).cmd;

let clockTicks;
const clockTicksPerSecond = () => (clockTicks ??= new Promise((resolve) => execFile("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: COMMAND_LINE_TIMEOUT_MS }, (err, out) => resolve(err ? null : Number(out.trim()) || null))));

/**
 * Linux start time of a pid in ms: its /proc start tick (10 ms resolution) over the tick rate, from the boot time in /proc/stat (whole
 * seconds, so the result reads up to ~1 s EARLY). That error fits `createdAfterBoot`'s margin but not a kill proof, so `killProof` never uses it. Null when any piece is unreadable.
 */
async function procStartMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTicks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]); // field 22; the fields before it are counted after the parenthesised command
    const btime = Number(/^btime (\d+)/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1]);
    const hz = await clockTicksPerSecond();
    return Number.isFinite(startTicks) && Number.isFinite(btime) && hz ? btime * 1000 + (startTicks / hz) * 1000 : null;
  } catch { return null; }
}

/** Image, parent, creation time (ms) and command line of a live pid; each field null when the OS would not give it. Never throws. */
export function inspectPid(pid) {
  const [bin, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-Command", `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { @{ name = $p.Name; ppid = $p.ParentProcessId; created = $p.CreationDate.ToUniversalTime().ToString('o'); cmd = $p.CommandLine } | ConvertTo-Json -Compress }`]]
    : ["ps", ["-ww", "-o", "ppid=,comm=,args=", "-p", String(pid)]];
  return new Promise((resolve) => execFile(bin, args, { encoding: "utf8", windowsHide: true, timeout: COMMAND_LINE_TIMEOUT_MS }, async (err, out) => {
    const none = { name: null, ppid: null, created: null, cmd: null, why: err ? (err.killed ? "timed out" : "query failed") : "no such process in the table" };
    if (err || !out?.trim()) return resolve(none);
    try {
      if (process.platform === "win32") {
        const j = JSON.parse(out);
        return resolve({ name: j.name ?? null, ppid: j.ppid ?? null, created: Date.parse(j.created) || null, cmd: j.cmd?.trim() || null, why: null });
      }
      const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(out.trim());
      resolve(m ? { name: m[2], ppid: Number(m[1]), created: await procStartMs(pid), cmd: m[3].trim() || null, why: null } : { ...none, why: "unparsable" });
    } catch { resolve({ ...none, why: "unparsable" }); }
  }));
}

/** One line naming everything known about a pid that is still alive, including why each missing field is missing. */
export function describePid(pid, info, bootAt) {
  const iso = (t) => (t ? new Date(t).toISOString() : `unreadable (${info.why ?? "not reported"})`);
  const cmd = info.cmd ? scrubHome(info.cmd).slice(0, 200) : `unreadable (${info.why ?? "empty command line"})`;
  return `pid ${pid} image=${info.name ?? "unreadable"} ppid=${info.ppid ?? "unreadable"} created=${iso(info.created)} engineBoot=${bootAt ? new Date(bootAt).toISOString() : "unknown"} cmd=${cmd}`;
}

/**
 * A pid created after the engine logged its boot cannot be that engine: the pid was recycled. A real engine is created before it logs its boot;
 * the margin keeps clock granularity from ever turning a real engine into a recycled one. A creation or boot time that is unknown proves nothing.
 * Only consulted when the command line is unreadable: a readable command line that names this run's engine is ours whatever the clocks say.
 */
export const RECYCLED_MARGIN_MS = 2000;
export function createdAfterBoot(createdMs, bootMs) {
  return Number.isFinite(createdMs) && Number.isFinite(bootMs) && createdMs > bootMs + RECYCLED_MARGIN_MS;
}

/**
 * The second proof a stuck pid is this run's engine when the reap's own command-line read failed, from the one `inspectPid` result: a readable command
 * line must name this run's engine. With none, on win32 only, a creation time at or before the engine's logged boot (STRICT, no margin: inside the
 * margin the pid may be a recycled one) proves it held the pid at boot. Any unknown time proves nothing. POSIX has no time proof: its start time
 * reads up to ~1 s early (`procStartMs`), so a pid recycled within that second would pass; an unproven POSIX pid stays stuck and un-killed.
 * Residual: a backward wall-clock step between the engine's boot record and a recycled pid's creation could satisfy the win32 proof.
 */
export function killProof(info, root, bootMs, platform = process.platform) {
  if (info.cmd) return namesOurEngine(info.cmd, root);
  return platform === "win32" && Number.isFinite(info.created) && Number.isFinite(bootMs) && info.created <= bootMs;
}

/** Images positively known not to be the engine; any other or unparsable image (an unquoted path with spaces) counts as ours, so a miss stays visible. */
const NON_NODE_IMAGES = new Set(["cmd", "powershell", "pwsh", "sh", "bash", "dash", "zsh", "python", "python3", "conhost"]);

const flatten = (s) => s.toLowerCase().replace(/[\\/]+/g, "/");

/**
 * Residual, left open: a dead engine's pid reused by ANOTHER fake engine of the same run reads as ours (the command line names it) and so as
 * live. It fails visible, as a false red. Closing it needs the caller to name which engine's boot a pid belongs to; the boot times here keep
 * only the last boot per pid, and judging a live engine against an earlier boot would let a real engine read "reused", which must never happen.
 *
 * Whether a command line is this run's fake engine ITSELF, not run by a known non-node image: on POSIX the shebang shim `<root>/bin/claude`, on Windows the node entry
 * `<root>\bin\\node_modules\fake-claude\bin\fake-claude.mjs` (separators repeat there). The `claude.cmd` shim and its `cmd.exe /c` wrapper carry
 * the same directory but are the daemon's launcher, not the engine, so a pid that now runs one is another session's wrapper.
 */
export function namesOurEngine(cmd, root) {
  const bin = flatten(path.join(root, "bin"));
  const line = flatten(cmd);
  const image = /^\s*(?:"([^"]*)"|(\S+))/.exec(line);
  const imageName = (image?.[1] ?? image?.[2] ?? "").split("/").pop().replace(/\.exe$/, "");
  if (NON_NODE_IMAGES.has(imageName)) return false;
  if (line.includes(`${bin}/node_modules/fake-claude/bin/fake-claude.mjs`)) return true;
  return process.platform !== "win32" && new RegExp(`(^|[\\s"])${bin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/claude([\\s"]|$)`).test(line);
}

const MAX_VERDICTS = 500;
const verdicts = new Map();
/** The latest reuse verdict per distinct pid this process judged (bounded, oldest dropped), each with its scrubbed command line, so a failure can show what a pid was judged against. */
export const reuseVerdicts = () => [...verdicts.values()];

const bootsOf = (bootAt) => (typeof bootAt === "function" ? bootAt() : bootAt);

/**
 * (An engine pid reused by another engine of the same run is a known residual: see `namesOurEngine`.)
 * True when a live pid provably belongs to another process now. The ONE predicate for "is this still our engine", used by the reap and by the
 * sequence scenarios: a readable command line decides (it must name this run's shim directory) and the creation time never overrides it; only
 * an unreadable or empty one falls back to the creation time against the engine's logged boot, and with no proof either way the pid counts as ours.
 */
async function judgeReuse(pid, root, { command = readCommandLine, inspect = inspectPid, bootAt = new Map() } = {}) {
  const cmd = await command(pid);
  const readable = !!cmd?.trim();
  const reused = readable ? !namesOurEngine(cmd, root) : createdAfterBoot((await inspect(pid)).created, bootsOf(bootAt).get(pid));
  verdicts.delete(pid);
  verdicts.set(pid, { pid, reused, via: readable ? "cmdline" : "created", cmd: readable ? scrubHome(cmd).slice(0, 300) : null });
  if (verdicts.size > MAX_VERDICTS) verdicts.delete(verdicts.keys().next().value);
  return { reused, readable };
}

export const pidReused = async (pid, root, opts) => (await judgeReuse(pid, root, opts)).reused;

/** An engine that has exited: its pid is dead, or alive but now someone else's. */
export async function engineGone(pid, root, opts) {
  return !pid || !alive(pid) || pidReused(pid, root, opts);
}

/**
 * How long a fake engine may outlive the daemon's stop before the scenario fails. The fake follows the daemon's pid (a file the judge writes),
 * so an engine can only outlive a daemon that exited. Measured on Windows at 8 and 10 parallel judge processes with that in place, polling real
 * liveness (both flaky scenarios plus the hard-stop one, 52 own-daemon runs with 105 engines and 106 shared-daemon runs with 369 engines):
 * every own-daemon engine but one was already gone at the first look and that one died within 2.3 s; shared-daemon hard stops left 4 engines
 * late, the worst within 2.9 s; none was stuck at the bound. 3 x 2.9 s is 8.7 s; the bound is 30 s because the shared path (the daemon stays
 * alive, so the poll cannot touch it) showed an 8.4 s engine in an earlier sample, One bound serves both paths.
 * An engine alive after the bound fails the scenario (reported stuck, so a daemon that never kills its engine can never pass); it is killed as cleanup only if `killProof` or a read command line says it is this run's engine.
 */
export const ENGINE_EXIT_BOUND_MS = 30000;

/**
 * Wait on real liveness for every engine this run booted. Returns `{ late, stuck }`: `late` outlived the stop but died within the bound,
 * `stuck` was still alive at the bound; it is killed afterwards only on that proof, never on an unproven pid. `readCommandLine` and `kill` are seams for the selftest.
 */
export async function reapEngines(pids, root, { boundMs = ENGINE_EXIT_BOUND_MS, killMs = 10000, command = readCommandLine, kill = (pid) => process.kill(pid, "SIGKILL"), inspect = inspectPid, bootAt = new Map(), platform = process.platform } = {}) {
  const judge = (pid) => judgeReuse(pid, root, { command, inspect, bootAt });
  const running = [];
  for (const pid of pids.filter(alive)) if (!(await judge(pid)).reused) running.push(pid); // a reused pid is never waited on
  const left = await waitGone(running, boundMs);
  const stuck = [];
  const detail = [];
  const killed = [];
  for (const pid of left) {
    const { reused, readable } = await judge(pid);
    if (reused) continue;
    const info = await inspect(pid);
    const proven = readable || killProof(info, root, bootsOf(bootAt).get(pid), platform);
    detail.push(describePid(pid, info, bootsOf(bootAt).get(pid)) + (proven ? "" : " NOT KILLED: identity unverified"));
    if (proven) { try { kill(pid); } catch { /* gone */ } killed.push(pid); } // an unproven pid is never grounds to kill: it may be a stranger's
    stuck.push(pid);
  }
  await waitGone(killed, killMs);
  return { late: running.filter((p) => !left.includes(p)), stuck, detail };
}

/**
 * Stop what the scenario started, then reap the engines it booted. The engines and their boot times are read from the fake's log BEFORE
 * `stop` runs: stopping an own daemon deletes the root, log included, and the creation-time fallback needs the boot times.
 */
export async function reapAfterStop(readEvents, fromEvent, stop, root, opts = {}) {
  const events = readEvents();
  const pids = bootedPids(events, fromEvent);
  const snapshot = bootTimes(events, fromEvent);
  await stop();
  return reapEngines(pids, root, { ...opts, bootAt: () => new Map([...snapshot, ...bootTimes(readEvents(), fromEvent)]) }); // later boots win; a deleted log falls back to the snapshot
}
