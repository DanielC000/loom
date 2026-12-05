import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const isWin = process.platform === "win32";
let compiled = null;

function realGit() {
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  for (const d of (process.env[key] ?? "").split(path.delimiter).filter(Boolean)) {
    const f = path.join(d, isWin ? "git.exe" : "git");
    if (fs.existsSync(f)) return f;
  }
  throw new Error("no git on PATH");
}

function compileWinShim() {
  if (compiled) return compiled;
  const csc = process.env.JUDGE_CSC ?? path.join(process.env.windir ?? "C:/Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (!fs.existsSync(csc)) return null;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ljs-")), "git.exe");
  execFileSync(csc, ["/nologo", "/target:exe", `/out:${out}`, path.join(fixtures, "git-shim.cs")], { stdio: "pipe" });
  return (compiled = out);
}

/** True when this host can build the shim (win32 needs the in-box .NET Framework csc.exe). */
export const gitShimAvailable = () => !isWin || compileWinShim() !== null;

/**
 * A git stand-in installed in `dir`, to be put first on ONE daemon's PATH. `arm({ sub, has, mode, once, holdMs, leakLock }, ...)`
 * makes a git call whose subcommand is `sub` and whose args include every entry of `has` hang (`mode` "hold": unkillable, the kill
 * is never confirmed; "sleep": the call itself hangs and a kill is confirmed); `killHolders()` ends the detached holder processes
 * a "hold" left, by recorded pid and only before the expiry the holder wrote. A rule `{ sub: "*", mode: "log" }` matches every git call
 * (`has` still narrows it), records `{ sub, mode: "log", cwd, argv, prompt }` (`prompt` is the call's GIT_TERMINAL_PROMPT, null when unset) and runs
 * the real git unchanged; read the records with `calls()`.
 */
export function installGitShim(dir) {
  if (!gitShimAvailable()) return null;
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, "git-shim.mjs");
  fs.copyFileSync(path.join(fixtures, "git-shim.mjs"), script);
  fs.writeFileSync(path.join(dir, "shim.cfg"), [realGit(), process.execPath, script].join("\n") + "\n");
  if (isWin) fs.copyFileSync(compileWinShim(), path.join(dir, "git.exe"));
  else {
    const f = path.join(dir, "git");
    fs.writeFileSync(f, `#!/bin/sh\nD=$(dirname "$0")\nif [ -e "$D/trigger.json" ]; then exec '${process.execPath}' "$D/git-shim.mjs" "$@"; fi\nexec '${realGit()}' "$@"\n`, { mode: 0o755 });
  }
  const trigger = path.join(dir, "trigger.json");
  const calls = path.join(dir, "calls.log");
  const holderFiles = () => fs.readdirSync(dir).filter((f) => /^holder-\d+\.json$/.test(f)).map((f) => path.join(dir, f));
  return {
    dir,
    arm: (...rules) => fs.writeFileSync(trigger, JSON.stringify({ rules })),
    disarm: () => fs.rmSync(trigger, { force: true }),
    isArmed: () => fs.existsSync(trigger),
    /** Intercepted calls, oldest first. */
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    holders: () => holderFiles().map((f) => JSON.parse(fs.readFileSync(f, "utf8"))),
    async killHolders() {
      const expected = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).filter((l) => JSON.parse(l).mode === "hold").length : 0;
      for (let i = 0; i < 40 && holderFiles().length < expected; i++) await new Promise((r) => setTimeout(r, 100));
      for (const f of holderFiles()) {
        let h; try { h = JSON.parse(fs.readFileSync(f, "utf8")); } catch { continue; }
        if (Date.now() < h.expiresAt) { try { process.kill(h.pid); } catch { /* gone */ } }
        fs.rmSync(f, { force: true });
      }
    },
  };
}

export const withShimOnPath = (env, shimDir) => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  return { ...env, [key]: `${shimDir}${path.delimiter}${env[key] ?? ""}` };
};
