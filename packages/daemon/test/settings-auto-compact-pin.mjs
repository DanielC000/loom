// Card 1e4f6dba — writeSessionSettings pins `autoCompactEnabled:false` for the roles Loom recycles
// (manager, worker) and writes no such key otherwise. Locks the MECHANICAL wiring only: it cannot show the
// CLI honours the key via `--settings` (that is a manual real-engine check, LOOM_ALLOW_REAL_ENGINE=1).
// Also scans host.ts text so the createPty call site keeps routing the role through pinsAutoCompactOff.
// RUN: pnpm build, then `node test/settings-auto-compact-pin.mjs` from packages/daemon.
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-acp-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "tmp", "settings"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const fakeHome = path.join(tmpHome, "home");
fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const { writeSessionSettings, pinsAutoCompactOff } = await import("../dist/pty/claude-settings.js");

try {
  const perm = { mode: "acceptEdits", allow: [], deny: [] };
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

  for (const role of ["manager", "worker"]) check(`pinsAutoCompactOff('${role}') is true`, pinsAutoCompactOff(role) === true);
  for (const role of ["platform", "assistant", "setup", "auditor", "workspace-auditor", "run", undefined]) {
    check(`pinsAutoCompactOff(${role}) is false`, pinsAutoCompactOff(role) === false);
  }

  const on = read(writeSessionSettings("acp-on", perm, "tok", undefined, undefined, undefined, false, false, false, true));
  check("flag true => autoCompactEnabled === false (boolean false, not absent)", on.autoCompactEnabled === false && "autoCompactEnabled" in on);
  const off = read(writeSessionSettings("acp-off", perm, "tok", undefined, undefined, undefined, false, false, false, false));
  check("flag false => key absent", !("autoCompactEnabled" in off));
  const omitted = read(writeSessionSettings("acp-omit", perm, "tok"));
  check("param omitted => key absent (byte-identical for every other caller)", !("autoCompactEnabled" in omitted));
  check("additive: other keys untouched when pinned", on.permissions.defaultMode === "acceptEdits" && on.includeCoAuthoredBy === false && typeof on.hooks === "object");
  check("the sandboxed user settings were never written", !fs.existsSync(path.join(fakeHome, ".claude", "settings.json")));

  // Call-site wiring (source text of the real host.ts): the createPty call passes the role through the helper.
  const host = fs.readFileSync(new URL("../src/pty/host.ts", import.meta.url), "utf8");
  check("host.ts createPty passes pinsAutoCompactOff(opts.role) into writeSessionSettings",
    /writeSessionSettings\([^;]*pinsAutoCompactOff\(opts\.role\)(?:,\s*pinsAutoMemoryOff\(opts\.role\)(?:,\s*remoteControl === null \? undefined : remoteControl === "on")?)?\)/.test(host));
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
