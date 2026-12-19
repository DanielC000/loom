import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card d3b54893 — SETTINGS_DIR_READ_DENY_RULES decides whether to add the REALPATH rules by comparing the raw
// settings dir with its realpath. That compare used the forward-slashed (folded) forms; on POSIX `/x/we/ird` and
// `/x/we\ird` are DIFFERENT dirs that fold equal, so the real dir's rules were dropped. Under the human-only
// LOOM_ALLOW_UNSAFE_DENY_ROOTS=1 opt-out (the default refuses first, card 04ded6eb) that was a silent fail-open.
// The compare is now on the UNFOLDED paths on POSIX (win32 keeps the slash-fold; comparisonKey case-folds on win32 only).
//
// Each leg runs in a CHILD process (SETTINGS_DIR_REAL is a module-scope constant) with the opt-out set:
//   control : a plain, un-aliased settings dir          -> exactly the raw rule set (N rules)
//   alias   : <home>/tmp/settings is a symlink to a dir whose realpath is the same path with `\` for one `/`
//             (fold-equal, different dir)                 -> raw + real rule sets (2N rules)  [POSIX only]
// The symlink target is built as strings: <d>/we/tmp/settings -> <d>/we\tmp/settings (a dir literally named `we\tmp`).
//
// Run: 1) build, 2) node test/settings-dir-realpath-unfolded-compare.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempManaged, useOwnLoomHome, cleanupPathSync } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

const SELF = fileURLToPath(import.meta.url);

if (process.argv[2] === "--child") {
  requireHermeticEnv();
  delete process.env.CLAUDE_CONFIG_DIR;
  const settings = await import("../dist/pty/claude-settings.js");
  const out = {
    optOut: process.env.LOOM_ALLOW_UNSAFE_DENY_ROOTS,
    rules: settings.SETTINGS_DIR_READ_DENY_RULES.length,
    realUnfolded: settings.SETTINGS_DIR_REAL_UNFOLDED,
  };
  console.log(`RESULT:${JSON.stringify(out)}`);
  process.exit(0);
}

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("sdru-");
requireHermeticEnv();

const base = mkdtempManaged("sdru-");
const links = [];
const runChild = (home) => {
  const env = hermeticSpawnEnv({ loomHome: base, loomHomeEnv: home, extra: { LOOM_ALLOW_UNSAFE_DENY_ROOTS: "1" } });
  const stdout = execFileSync(process.execPath, [SELF, "--child"], { env, encoding: "utf8", timeout: 120_000 });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
  if (!line) throw new Error(`child printed no RESULT line: ${stdout}`);
  return JSON.parse(line.slice("RESULT:".length));
};

try {
  const ctl = runChild(path.join(base, "plainhome"));
  check("[control] the opt-out is on in the child", ctl.optOut === "1");
  check("[control] an un-aliased settings dir emits exactly the raw rule set (N > 0)", ctl.rules > 0);

  if (process.platform === "win32") {
    console.log("SKIP  the POSIX-only alias leg: on win32 a `\\` is a path separator, so no fold-equal different dir can exist");
  } else {
    const d = path.join(base, "t");
    const home = path.join(d, "we");
    fs.mkdirSync(path.join(home, "tmp"), { recursive: true });
    const target = path.join(d, "we\\tmp", "settings");
    fs.mkdirSync(target, { recursive: true });
    const link = path.join(home, "tmp", "settings");
    fs.symlinkSync(target, link); links.push(link);
    const real = fs.realpathSync.native(link);
    check("[setup] the realpath differs from the raw dir but FOLDS equal to it",
      real !== link && real.replace(/\\/g, "/") === link && real.includes("\\"));
    const a = runChild(home);
    check("[alias] SETTINGS_DIR_REAL_UNFOLDED keeps the backslash", a.realUnfolded.includes("\\"));
    check("[alias] BOTH rule sets are emitted (raw + real = 2N)", a.rules === ctl.rules * 2);
  }
} finally {
  for (const l of links) { try { fs.unlinkSync(l); } catch { /* already gone */ } }
  cleanupPathSync(base);
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
