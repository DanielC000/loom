// Card 75a5c5ef — writeSessionSettings pins `autoMemoryEnabled:false` for every role-bearing (Loom-spawned)
// session and writes no such key for a plain session. Locks the MECHANICAL wiring only: it cannot show the
// CLI honours the key via `--settings` (that is a manual real-engine check, LOOM_ALLOW_REAL_ENGINE=1).
// Also scans host.ts text so the createPty call site keeps routing the role through pinsAutoMemoryOff.
// RUN: pnpm build, then `node test/settings-auto-memory-pin.mjs` from packages/daemon.
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-amp-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "tmp", "settings"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const fakeHome = path.join(tmpHome, "home");
fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

const { writeSessionSettings, pinsAutoMemoryOff } = await import("../dist/pty/claude-settings.js");
const { SESSION_ROLES } = await import("@loom/shared");

try {
  const perm = { mode: "acceptEdits", allow: [], deny: [] };
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

  check("SESSION_ROLES is non-empty (the loop below is not vacuous)", SESSION_ROLES.length > 0);
  for (const role of SESSION_ROLES) check(`pinsAutoMemoryOff('${role}') is true`, pinsAutoMemoryOff(role) === true);
  for (const role of [undefined, null, ""]) check(`pinsAutoMemoryOff(${JSON.stringify(role)}) is false (plain session)`, pinsAutoMemoryOff(role) === false);

  const on = read(writeSessionSettings("amp-on", perm, "tok", undefined, undefined, undefined, false, false, false, false, true));
  check("flag true => autoMemoryEnabled === false (boolean false, not absent)", on.autoMemoryEnabled === false && "autoMemoryEnabled" in on);
  const off = read(writeSessionSettings("amp-off", perm, "tok", undefined, undefined, undefined, false, false, false, false, false));
  check("flag false => key absent", !("autoMemoryEnabled" in off));
  const omitted = read(writeSessionSettings("amp-omit", perm, "tok"));
  check("param omitted => key absent (byte-identical for every other caller)", !("autoMemoryEnabled" in omitted));
  check("additive: other keys untouched when pinned", on.permissions.defaultMode === "acceptEdits" && on.includeCoAuthoredBy === false && typeof on.hooks === "object");
  check("the sandboxed user settings were never written", !fs.existsSync(path.join(fakeHome, ".claude", "settings.json")));

  // Call-site wiring (source text of the real host.ts): the createPty call passes the role through the helper.
  const host = fs.readFileSync(new URL("../src/pty/host.ts", import.meta.url), "utf8");
  check("host.ts createPty passes pinsAutoMemoryOff(opts.role) into writeSessionSettings",
    /writeSessionSettings\([^;]*pinsAutoMemoryOff\(opts\.role\)(?:,\s*remoteControl === null \? undefined : remoteControl === "on")?\)/.test(host));
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
