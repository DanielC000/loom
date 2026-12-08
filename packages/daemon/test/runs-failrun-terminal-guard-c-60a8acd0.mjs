import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// db.failRun is documented "idempotent for already-terminal" — it must NOT overwrite a run that already
// reached a terminal status. DB-level only: HERMETIC + CLAUDE-FREE (a bare Db on a temp file).
// Run: 1) build, 2) node test/runs-failrun-terminal-guard-c-60a8acd0.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-frt-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const { Db } = await import("../dist/db.js");

const now = new Date().toISOString();
const later = "2099-01-01T00:00:00.000Z";
const db = new Db(path.join(tmpHome, "frt.db"));
db.insertProject({ id: "pMain", name: "Main", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "aEndpoint", projectId: "pMain", name: "Analyst", startupPrompt: "doctrine", position: 0, profileId: null, endpoint: true, ioSchema: null });

let n = 0;
const mkRun = (status) => {
  const id = `run-${++n}`;
  db.insertRun({
    id, projectId: "pMain", agentId: "aEndpoint", sessionId: `sess-${n}`, keyId: null,
    status, input: {}, schema: null, result: null, usage: null,
    transcriptRef: null, error: null, webhookUrl: null, idempotencyKey: null,
    createdAt: now, startedAt: now, endedAt: null,
  });
  return id;
};

try {
  // --- completed run: failRun (any terminal flavour) must leave status/result/usage/error/endedAt untouched.
  for (const flavour of ["failed", "timed_out", "cancelled"]) {
    const id = mkRun("running");
    db.recordRunResult(id, { answer: 42 }, now);
    db.setRunTeardown(id, { usage: { inputTokens: 7, turns: 2 } });
    const before = db.getRun(id);
    db.failRun(id, "late teardown error", flavour, later);
    const after = db.getRun(id);
    check(`completed run + failRun(${flavour}): status stays 'completed'`, after.status === "completed");
    check(`completed run + failRun(${flavour}): result untouched`, JSON.stringify(after.result) === JSON.stringify({ answer: 42 }));
    check(`completed run + failRun(${flavour}): usage untouched`, JSON.stringify(after.usage) === JSON.stringify(before.usage) && after.usage?.inputTokens === 7);
    check(`completed run + failRun(${flavour}): error stays null`, after.error == null);
    check(`completed run + failRun(${flavour}): endedAt not re-stamped`, after.endedAt === before.endedAt);
  }

  // --- the other terminal statuses are equally sticky (a second failRun must not flip cancelled -> failed etc).
  for (const first of ["timed_out", "cancelled"]) {
    const id = mkRun("running");
    db.failRun(id, `first ${first}`, first, now);
    db.failRun(id, "second", "failed", later);
    const after = db.getRun(id);
    check(`${first} run + failRun(failed): status stays '${first}'`, after.status === first);
    check(`${first} run + failRun(failed): error/endedAt untouched`, after.error === `first ${first}` && after.endedAt === now);
  }

  // --- return value: false + nothing changed on a sticky status, true when a row changed.
  {
    const id = mkRun("running");
    db.recordRunResult(id, { ok: 1 }, now);
    check("failRun on a completed run returns false", db.failRun(id, "x", "failed", later) === false);
    const id2 = mkRun("running");
    check("failRun on a running run returns true", db.failRun(id2, "x", "failed", later) === true);
  }

  // --- the OTHER side: `failed` stays overwritable ON PURPOSE. startRun replaces onRunSessionExit's generic
  // failure with the precise spawn error when the exit wins the race — making `failed` sticky would lose it.
  {
    const id = mkRun("starting");
    db.failRun(id, "run session exited before submit_result", "failed", now); // the exit's generic failure
    const changed = db.failRun(id, "run spawn failed before it could start: boom", "failed", later); // startRun's precise one
    const after = db.getRun(id);
    check("failed run + failRun(failed): precise error OVERWRITES the generic one", after.error === "run spawn failed before it could start: boom");
    check("failed run + failRun(failed): returns true and status stays 'failed'", changed === true && after.status === "failed");
  }

  // --- positive control: a NON-terminal run is still failed normally (the guard must not over-block).
  for (const live of ["queued", "starting", "running"]) {
    const id = mkRun(live);
    db.failRun(id, "boom", "failed", later);
    const after = db.getRun(id);
    check(`${live} run + failRun: becomes 'failed' with error+endedAt`, after.status === "failed" && after.error === "boom" && after.endedAt === later);
  }
} finally {
  try { db.close?.(); } catch { /* best-effort */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
