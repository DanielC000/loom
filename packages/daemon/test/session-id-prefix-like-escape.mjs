import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// db.findSessionsByIdPrefix runs a LIKE prefix scan over CALLER-supplied text. A literal `%`/`_`/`\` in that
// prefix must match NOTHING extra (it used to act as a wildcard: on a one-session DB a ref of `%` resolved
// to that session). Hermetic: a real Db on a temp LOOM_HOME, no daemon, no claude.
// Run: 1) build the daemon, 2) node test/session-id-prefix-like-escape.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireHermeticEnv } from "./_guard.mjs";

const tmpHome = path.join(os.tmpdir(), `loom-sidlike-${Date.now()}-${process.pid}`);
fs.mkdirSync(tmpHome, { recursive: true });
process.env.LOOM_HOME = tmpHome;
requireHermeticEnv();

const { Db } = await import("../dist/db.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const now = new Date().toISOString();
const db = new Db();
try {
  const repo = path.join(tmpHome, "repo");
  fs.mkdirSync(repo, { recursive: true });
  db.insertProject({ id: "p1", name: "P1", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "a1", projectId: "p1", name: "Agent1", startupPrompt: "x", position: 0 });
  const id = "12345678-aaaa-4a1a-8000-000000000001";
  db.insertSession({
    id, projectId: "p1", agentId: "a1", engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: null,
  });

  const ids = (p) => db.findSessionsByIdPrefix(p).map((s) => s.id);
  check("a literal valid prefix still resolves", ids("12345678").length === 1 && ids("12345678")[0] === id);
  check("the full id still resolves", ids(id).length === 1);
  check("'%' matches nothing on a one-session DB", ids("%").length === 0);
  check("'_' matches nothing", ids("_").length === 0);
  check("'1234567_' (single-char wildcard in place of a real char) matches nothing", ids("1234567_").length === 0);
  check("'12345%' matches nothing (embedded wildcard)", ids("12345%").length === 0);
  check("backslash prefix matches nothing and does not throw", ids("\\").length === 0);
  check("a prefix ending in a backslash matches nothing", ids("12345678\\").length === 0);
} finally {
  db.close();
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
