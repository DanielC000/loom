// A `git` stand-in for the judge daemon's PATH only. Passes every call to the real git, except a call an armed rule names:
//   mode "sleep": the shim itself hangs, so the daemon's kill reaches it and is confirmed (a hung git that dies on kill);
//     A sleeping or dripping shim first moves its own working directory to the temp dir, and on Windows git-shim.exe does the same right after starting this script as its child: a process left in the caller's worktree would keep that directory undeletable.
//   mode "drip": as "sleep", but the shim also writes a byte to stderr every `dripMs` (default 3000), so a client's idle timer never fires and only a total bound ends the call; it exits 0 at `holdMs`.
//   mode "hold": the shim hands its stdout/stderr pipes to a detached holder process and exits at once, so the daemon's kill
//     of the git child cannot reach the holder and the call never closes (an unconfirmed kill, as an escaped hook child leaves).
//   mode "log" (sub "*" matches every subcommand): logs the call with the GIT_TERMINAL_PROMPT it was started under, then runs the real git.
//   mode "release": the shim logs the call to calls.log, waits until the file `releaseFile` exists (bounded by `holdMs`), then runs the real git unchanged (the calls.log record `released` says by "file" or by "expiry"): a git call held in flight, then let through. Both the `release` and the `released` record carry `cwd` and `t` (epoch milliseconds), so a judge reads how long the call was held from the stand-in's own records.
// A rule's optional `cwdHas` narrows it to calls whose working directory (slashes normalized) contains that text; such a rule's calls.log record carries `cwd` and `t` (the epoch milliseconds at which the shim logged the call).
// `leakLock` makes the intercepted call leave that lock file behind, as a git killed mid-write does.
// Every hang is bounded by `holdMs`, and a holder records its pid and expiry so the judge can end it by recorded pid.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

if (argv[0] === "--hold") {
  const [, pidFile, ttlMs] = argv;
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, expiresAt: Date.now() + Number(ttlMs) }));
  setTimeout(() => process.exit(0), Number(ttlMs));
} else {
  const realGit = fs.readFileSync(path.join(dir, "shim.cfg"), "utf8").split(/\r?\n/)[0];
  const triggerFile = path.join(dir, "trigger.json");
  let rules = [];
  try { rules = JSON.parse(fs.readFileSync(triggerFile, "utf8")).rules ?? []; } catch { /* not armed */ }
  const subcommand = () => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "-c" || argv[i] === "-C") { i++; continue; }
      if (!argv[i].startsWith("-")) return argv[i];
    }
    return undefined;
  };
  const consumeOnce = (rule) => {
    if (!rule.once) return;
    rules.splice(rules.indexOf(rule), 1);
    if (rules.length) fs.writeFileSync(triggerFile, JSON.stringify({ rules })); else fs.rmSync(triggerFile, { force: true });
  };
  const cwdNorm = process.cwd().replaceAll("\\", "/");
  const fold = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
  const i = rules.findIndex((r) => (r.sub === "*" || subcommand() === r.sub) && (r.has ?? []).every((a) => argv.includes(a)) && (r.cwdHas === undefined || fold(cwdNorm).includes(fold(r.cwdHas))));
  if (i >= 0 && rules[i].mode === "log") {
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: subcommand(), mode: "log", cwd: process.cwd(), argv, prompt: process.env.GIT_TERMINAL_PROMPT ?? null }) + "\n");
    const r = spawnSync(realGit, argv, { stdio: "inherit" });
    process.exit(r.status ?? 1);
  } else if (i >= 0 && rules[i].mode === "release") {
    const rule = rules[i];
    consumeOnce(rule);
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: "release", cwd: cwdNorm, t: Date.now(), argv, holder: null }) + "\n");
    const t0 = Date.now();
    const holdMs = rule.holdMs ?? 120000;
    const tick = setInterval(() => {
      const expired = Date.now() - t0 >= holdMs;
      if (!fs.existsSync(rule.releaseFile) && !expired) return;
      clearInterval(tick);
      fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: "released", by: expired ? "expiry" : "file", cwd: cwdNorm, t: Date.now(), argv, holder: null }) + "\n");
      const r = spawnSync(realGit, argv, { stdio: "inherit" });
      process.exit(r.status ?? 1);
    }, 50);
  } else if (i >= 0) {
    const rule = rules[i];
    consumeOnce(rule);
    const holders = fs.readdirSync(dir).filter((f) => f.startsWith("holder-")).length;
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: rule.mode, argv, holder: rule.mode === "hold" ? holders : null, ...(rule.cwdHas === undefined ? {} : { cwd: cwdNorm, t: Date.now() }) }) + "\n");
    if (rule.leakLock) fs.writeFileSync(rule.leakLock, "");
    const ms = rule.holdMs ?? 120000;
    if (rule.mode === "sleep" || rule.mode === "drip") {
      process.chdir(os.tmpdir()); // the caller's directory (a worktree the daemon may later delete) must not stay held by this sleeper once its git.exe wrapper is killed
      if (rule.mode === "drip") setInterval(() => process.stderr.write("."), rule.dripMs ?? 3000);
      setTimeout(() => process.exit(0), ms);
    } else {
      spawn(process.execPath, [fileURLToPath(import.meta.url), "--hold", path.join(dir, `holder-${holders}.json`), String(ms)], { detached: true, stdio: ["ignore", 1, 2], windowsHide: true, cwd: os.tmpdir() }).unref();
      process.exit(0);
    }
  } else {
    const r = spawnSync(realGit, argv, { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
}
