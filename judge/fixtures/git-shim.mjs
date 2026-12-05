// A `git` stand-in for the judge daemon's PATH only. Passes every call to the real git, except a call an armed rule names:
//   mode "sleep": the shim itself hangs, so the daemon's kill reaches it and is confirmed (a hung git that dies on kill);
//   mode "hold": the shim hands its stdout/stderr pipes to a detached holder process and exits at once, so the daemon's kill
//     of the git child cannot reach the holder and the call never closes (an unconfirmed kill, as an escaped hook child leaves).
//   mode "log" (sub "*" matches every subcommand): logs the call with the GIT_TERMINAL_PROMPT it was started under, then runs the real git.
//   mode "release": the shim logs the call to calls.log, waits until the file `releaseFile` exists (bounded by `holdMs`), then runs the real git unchanged (the calls.log record `released` says by "file" or by "expiry"): a git call held in flight, then let through.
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
  const i = rules.findIndex((r) => (r.sub === "*" || subcommand() === r.sub) && (r.has ?? []).every((a) => argv.includes(a)));
  if (i >= 0 && rules[i].mode === "log") {
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: subcommand(), mode: "log", cwd: process.cwd(), argv, prompt: process.env.GIT_TERMINAL_PROMPT ?? null }) + "\n");
    const r = spawnSync(realGit, argv, { stdio: "inherit" });
    process.exit(r.status ?? 1);
  } else if (i >= 0 && rules[i].mode === "release") {
    const rule = rules[i];
    consumeOnce(rule);
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: "release", argv, holder: null }) + "\n");
    const t0 = Date.now();
    const holdMs = rule.holdMs ?? 120000;
    const tick = setInterval(() => {
      const expired = Date.now() - t0 >= holdMs;
      if (!fs.existsSync(rule.releaseFile) && !expired) return;
      clearInterval(tick);
      fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: "released", by: expired ? "expiry" : "file", argv, holder: null }) + "\n");
      const r = spawnSync(realGit, argv, { stdio: "inherit" });
      process.exit(r.status ?? 1);
    }, 50);
  } else if (i >= 0) {
    const rule = rules[i];
    consumeOnce(rule);
    const holders = fs.readdirSync(dir).filter((f) => f.startsWith("holder-")).length;
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ sub: rule.sub, mode: rule.mode, argv, holder: rule.mode === "hold" ? holders : null }) + "\n");
    if (rule.leakLock) fs.writeFileSync(rule.leakLock, "");
    const ms = rule.holdMs ?? 120000;
    if (rule.mode === "sleep") setTimeout(() => process.exit(0), ms);
    else {
      spawn(process.execPath, [fileURLToPath(import.meta.url), "--hold", path.join(dir, `holder-${holders}.json`), String(ms)], { detached: true, stdio: ["ignore", 1, 2], windowsHide: true, cwd: os.tmpdir() }).unref();
      process.exit(0);
    }
  } else {
    const r = spawnSync(realGit, argv, { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
}
