// Card 95a346dd — writeSessionSettings writes the CLI's `attribution` object (commit/pr "" + sessionUrl false)
// so the harness adds no Co-Authored-By / session-URL line, AND keeps the legacy `includeCoAuthoredBy:false`
// (claude 2.1.356 still honours it; probed). Pins the written KEYS only: the CLI-side effect was a manual probe.
// RUN: pnpm build, then `node test/settings-attribution-off.mjs` from packages/daemon.
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-attr-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "tmp", "settings"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { writeSessionSettings } = await import("../dist/pty/claude-settings.js");

try {
  const perm = { mode: "acceptEdits", allow: [], deny: [] };
  const s = JSON.parse(fs.readFileSync(writeSessionSettings("attr-1", perm, "tok"), "utf8"));
  check("attribution is exactly {commit:'', pr:'', sessionUrl:false}",
    JSON.stringify(s.attribution) === JSON.stringify({ commit: "", pr: "", sessionUrl: false }));
  check("legacy includeCoAuthoredBy === false is kept", s.includeCoAuthoredBy === false);
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
