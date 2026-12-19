#!/usr/bin/env node
// Usage: node judge/tools/gated-run.mjs [--min-kb N] [--wait-s N] [--run-s N] [--remote <ssh host>] <log> -- <cmd> [args...]
// Waits (foreground) until free physical memory >= --min-kb (default 2621440), writes that reading as the log's first line, runs the command with
// stdout+stderr captured (never redirected into the log), and appends the output scrubbed of the host's home path and user name, UTF-16LE included, then `EXIT=<code>`.
// Output that still names the host after scrubbing is withheld: the log gets one SCRUB-REFUSED line instead and the run exits 211 (REFUSED_EXIT).
// On WSL the Windows user is derived too (lib/scrub.mjs); when that fails the log gets a SCRUB-WARNING line after the RAM-GATE one.
// On Windows the WSL user's home is derived (wsl.exe) only when the output mentions a /home/ path; a failed derivation puts a SCRUB-WARNING before the output.
// That derivation runs after the RAM gate (it is only needed once the output is known to mention a /home/ path), so on a stopped WSL VM it can cold-boot the VM
// and take the RAM the gate just measured; its 15 s bound may also be too short for a cold boot, which then logs a SCRUB-WARNING. Start WSL first, or set
// JUDGE_SCRUB_EXTRA_HOMES=<linux home path>. A Windows host with the inbox wsl.exe stub but no WSL warns on every /home/ mention: set JUDGE_WSL_EXE=none.
// --remote <host>: the command only drives a leg on that ssh host (ssh-run.mjs), so this host's gate drops to REMOTE_MIN_KB unless --min-kb is given (the box
// has its own RAM admission), wsl.exe is never asked for the Linux home (JUDGE_WSL_EXE=none: asking cold-boots the WSL VM) and the host's own $HOME, read over ssh, is
// scrubbed instead, together with the host's address from `ssh -G` (JUDGE_SCRUB_EXTRA_HOSTS adds more) and its login user from `id -un` (JUDGE_SCRUB_BARE_NAMES adds more; a printed user name
// is replaced by `<user>`, and refused if one survives). A host whose home or user cannot be read within 30 s, or
// whose address `ssh -G` cannot name, refuses the run (exit 2) rather than risk an unscrubbed log. Output carrying ssh's known-hosts warning is refused too.
// Exit: the command's own code (128+N for a signal kill, logged as `EXIT=<code> SIGNAL=<name>`); 3 = memory never cleared within --wait-s (default 570);
// 124 = --run-s (default: none) expired and the command was killed; 211 = output refused (a command can still exit 211 itself: read the log's EXIT= line).
// Ctrl+C/Ctrl+Break (Windows) and SIGINT/SIGTERM (POSIX) kill the command by its pid, append what it printed so far, and exit 128+N.
// Limits: the output is appended once the command ends. On Windows an external SIGTERM (a tool timeout, taskkill) is TerminateProcess and is never caught; a
// runner killed that way, or by SIGKILL, leaves only the RAM-GATE line, orphans the command, and leaves its `gated-run-*` temp dir under os.tmpdir() holding
// the command's RAW, UNSCRUBBED output. Delete that dir by hand and never commit it. It is not swept at startup: a run can legitimately outlive any age cutoff.
// --wait-s plus the command's run time must stay under the caller's own tool timeout, or the caller kills this runner first.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mangledBareNames, mangledExtraHomes, mangledExtraHosts, scrubChecked, scrubWarning } from "../lib/scrub.mjs";
import { REMOTE_PROBE_TIMEOUT_MS, remoteIdentity } from "../lib/ssh.mjs";

export { REMOTE_PROBE_TIMEOUT_MS };

export const DEFAULT_MIN_KB = 2621440;
export const REFUSED_EXIT = 211;
export const REMOTE_MIN_KB = 524288;

/**
 * The env a remote leg's scrubber needs, or null when the host's $HOME or login user cannot be read within the timeout or `ssh -G` cannot say what the alias connects to:
 * no wsl.exe query, the host's own home path named explicitly (a JUDGE_SCRUB_EXTRA_HOMES of the caller is replaced, never merged: it may have been rewritten
 * by Git Bash), the host's address added to the caller's JUDGE_SCRUB_EXTRA_HOSTS and its login user to the caller's JUDGE_SCRUB_BARE_NAMES.
 */
export function remoteScrubEnv(host, run = spawnSync, env = process.env) {
  const id = remoteIdentity(host, run, env);
  return id && { JUDGE_WSL_EXE: "none", JUDGE_SCRUB_EXTRA_HOMES: id.home, JUDGE_SCRUB_EXTRA_HOSTS: id.hosts.join(","), JUDGE_SCRUB_BARE_NAMES: id.names.join(",") };
}
const FREE_LABEL = process.platform === "win32" ? "FreePhysicalMemory" : "MemAvailable";
const SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];

export function readFreeKb() {
  if (process.platform === "win32") {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" });
    return Number.parseInt(out.trim(), 10);
  }
  return Number.parseInt(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync("/proc/meminfo", "utf8"))?.[1] ?? "0", 10);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killOwnChild(child) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    try { execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" }); } catch { child.kill(); }
  } else child.kill("SIGKILL");
}

/** A process's exit as the shell reports it: the code, or 128+N for a signal kill. */
export function exitStatus(code, signal) {
  if (code !== null && code !== undefined) return { code, signal: null };
  const n = signal ? os.constants.signals[signal] : undefined;
  return n === undefined ? { code: 1, signal: null } : { code: 128 + n, signal };
}

/** Returns the exit code; every seam (`readFree`, `scrub`, `check`, `scrubOpts`, `signals`, `tmpRoot`, `pollMs`) is injectable for the selftest. */
export async function gatedRun({
  log, cmd, args = [], minKb = DEFAULT_MIN_KB, waitMs = 570_000, runMs = 0, pollMs = 10_000,
  readFree = readFreeKb, scrub, check, scrubOpts, signals = process, tmpRoot = os.tmpdir(),
}) {
  const start = Date.now();
  let free = readFree();
  while (!(free >= minKb)) {
    if (Date.now() - start >= waitMs) {
      fs.writeFileSync(log, `GATE-TIMEOUT free=${free}KB min=${minKb}KB waited=${Math.round((Date.now() - start) / 1000)}s\n`);
      return 3;
    }
    await sleep(pollMs);
    free = readFree();
  }
  fs.writeFileSync(log, `RAM-GATE ${FREE_LABEL}=${free}KB min=${minKb}KB waited=${Math.round((Date.now() - start) / 1000)}s at ${new Date().toISOString()}\n`);

  const warning = scrubWarning(scrubOpts);
  if (warning) fs.appendFileSync(log, warning);

  // the child's raw output lands in a private temp file (one fd for both streams, so their order is kept) and reaches the log only through the scrubber
  const dir = fs.mkdtempSync(path.join(tmpRoot, "gated-run-"));
  const raw = path.join(dir, "out");
  const fd = fs.openSync(raw, "w");
  const handlers = [];
  try {
    const child = spawn(cmd, args, { stdio: ["ignore", fd, fd], windowsHide: true });
    let timedOut = false;
    let interrupted = null;
    const timer = runMs > 0 ? setTimeout(() => { timedOut = true; killOwnChild(child); }, runMs) : null;
    for (const name of SIGNALS) {
      const handler = () => { interrupted ??= name; killOwnChild(child); };
      signals.on(name, handler);
      handlers.push([name, handler]);
    }
    const status = await new Promise((resolve) => {
      child.on("error", (e) => { fs.writeSync(fd, `spawn failed: ${e.message}\n`); resolve({ code: 127, signal: null }); });
      child.on("close", (c, s) => resolve(exitStatus(c, s)));
    });
    clearTimeout(timer);
    fs.closeSync(fd);
    const { text, refused, warning: linuxWarning } = scrubChecked(fs.readFileSync(raw), scrubOpts, { ...(scrub && { scrub }), ...(check && { check }) });
    const final = timedOut ? 124 : interrupted ? exitStatus(null, interrupted).code : status.code;
    const signal = timedOut ? null : interrupted ?? status.signal;
    if (linuxWarning) fs.appendFileSync(log, linuxWarning);
    fs.appendFileSync(log, text);
    fs.appendFileSync(log, `${timedOut ? `RUN-TIMEOUT after ${runMs}ms\n` : ""}${interrupted ? `RUN-INTERRUPTED by ${interrupted}\n` : ""}EXIT=${final}${signal ? ` SIGNAL=${signal}` : ""}\n`);
    return refused ? REFUSED_EXIT : final;
  } finally {
    for (const [name, handler] of handlers) signals.off(name, handler);
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Returns the parsed options, or null for an unknown flag, a `--flag=value` token, a missing value or a second positional. */
export function parse(argv) {
  const sep = argv.indexOf("--");
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const [cmd, ...args] = sep < 0 ? [] : argv.slice(sep + 1);
  const flags = { "--min-kb": undefined, "--wait-s": 570, "--run-s": 0 };
  let log;
  let remote;
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "--remote") { remote = head[++i]; if (!remote || remote.startsWith("-")) return null; }
    else if (head[i] in flags) flags[head[i]] = Number(head[++i]);
    else if (head[i].startsWith("--") || log !== undefined) return null;
    else log = head[i];
  }
  const o = { log, cmd, args, remote, minKb: flags["--min-kb"] ?? (remote ? REMOTE_MIN_KB : DEFAULT_MIN_KB), waitMs: flags["--wait-s"] * 1000, runMs: flags["--run-s"] * 1000 };
  return o.log && o.cmd && ![o.minKb, o.waitMs, o.runMs].some(Number.isNaN) ? o : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parse(process.argv.slice(2));
  if (!o) {
    console.error("usage: gated-run.mjs [--min-kb N] [--wait-s N] [--run-s N] [--remote <ssh host>] <log> -- <cmd> [args...]");
    process.exit(2);
  }
  const mangled = mangledExtraHomes();
  if (mangled) { console.error(`gated-run: ${mangled}`); process.exit(2); }
  const mangledHosts = mangledExtraHosts() ?? mangledBareNames();
  if (mangledHosts) { console.error(`gated-run: ${mangledHosts}`); process.exit(2); }
  if (o.remote) {
    const env = remoteScrubEnv(o.remote);
    if (!env) { console.error(`gated-run: cannot read $HOME on ${o.remote} (or its login user, or name its address); refusing a remote run whose log could not be scrubbed`); process.exit(2); }
    Object.assign(process.env, env);
  }
  process.exit(await gatedRun(o));
}
