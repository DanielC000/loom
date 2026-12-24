import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 5257a140 — a stored engine session id failing `isValidEngineSessionId` (planted before the
// capture-time validation of card 165c2ee4) is NOT resumable in ANY resumability predicate, even when a
// transcript file for that exact id exists on disk: `isDurablyResumable`, the crash-orphan derive's
// dead-stamp self-heal (+ its non-dead path), and `sweepDeadSessions` (which proactively stamps it dead).
// A valid-id control row with the same planted transcript stays resumable in every predicate.
// Also pins the codex give-up diagnostic's `metaCwd` as a length+hash signature, never the raw value.
//
// HOME/USERPROFILE are sandboxed BEFORE any dist import (no static dist import in this file).
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

const sandboxHome = mkdtempManaged("loom-inv-eng-home-");
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_HOME = mkdtempManaged("loom-inv-eng-lh-");
process.env.CODEX_HOME = mkdtempManaged("loom-inv-eng-codex-");

const { Db } = await import("../dist/db.js");
const { isDurablyResumable } = await import("../dist/sessions/recycle-settle-reconcile.js");
const { deriveCrashOrphanedWorkers } = await import("../dist/orchestration/crash-orphaned-workers.js");
const { sweepDeadSessions } = await import("../dist/sessions/liveness.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { describeRolloutCandidatesForDiagnostic } = await import("../dist/pty/codex-transcript.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const db = new Db(path.join(mkdtempManaged("loom-inv-eng-db-"), "t.db"));
const projId = "p-inv";
const agentId = "a-inv";
const now = new Date().toISOString();
db.insertProject({ id: projId, name: "INV", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "m", position: 0 });

const BAD_ID = "--bad id;rm"; // leading '-', space, ';' — all outside the allowed shape
const GOOD_ID = "good-engine-id-1";

function realCwd(tag) {
  const d = path.join(mkdtempManaged(`loom-inv-eng-${tag}-`), "repo");
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function plantTranscript(cwd, id) {
  const dir = path.join(sandboxHome, ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), "");
}
function seed(id, { role = "worker", engineSessionId, cwd, resumability = "resumable", parentSessionId = null, taskId = null, processState = "exited" }) {
  db.insertSession({
    id, projectId: projId, agentId, engineSessionId, title: null, cwd, processState, resumability, busy: false,
    createdAt: now, lastActivity: now, lastError: null, role, parentSessionId, taskId,
    ctxInputTokens: null, ctxTurns: null, model: null, gen: 1, recycledFrom: null, harness: "claude",
  });
}

const badCwd = realCwd("bad");
const goodCwd = realCwd("good");
plantTranscript(badCwd, BAD_ID);
plantTranscript(goodCwd, GOOD_ID);

// ---- (1) isDurablyResumable ----
seed("w-bad", { engineSessionId: BAD_ID, cwd: badCwd });
seed("w-good", { engineSessionId: GOOD_ID, cwd: goodCwd });
check("(1) setup: the BAD id's transcript file really exists on disk", fs.readdirSync(path.join(sandboxHome, ".claude", "projects", encodeProjectDir(path.resolve(badCwd)))).includes(`${BAD_ID}.jsonl`));
check("(1) isDurablyResumable: invalid id + planted transcript → false", isDurablyResumable(db.getSession("w-bad")) === false);
check("(1) isDurablyResumable: valid id control + planted transcript → true", isDurablyResumable(db.getSession("w-good")) === true);

// ---- (2) crash-orphan derive ----
seed("m-1", { role: "manager", engineSessionId: GOOD_ID, cwd: goodCwd });
// derive needs a live task row per worker (db.getTask).
const mkTask = (id) => { db.insertTask({ id, projectId: projId, title: id, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now }); return id; };
const tBad = mkTask("t-bad"); const tBadDead = mkTask("t-bad-dead"); const tGood = mkTask("t-good"); const tGoodDead = mkTask("t-good-dead");
const idOf = (t) => t;
seed("cw-bad", { engineSessionId: BAD_ID, cwd: badCwd, parentSessionId: "m-1", taskId: idOf(tBad) });
seed("cw-bad-dead", { engineSessionId: BAD_ID, cwd: badCwd, parentSessionId: "m-1", taskId: idOf(tBadDead), resumability: "dead" });
seed("cw-good", { engineSessionId: GOOD_ID, cwd: goodCwd, parentSessionId: "m-1", taskId: idOf(tGood) });
seed("cw-good-dead", { engineSessionId: GOOD_ID, cwd: goodCwd, parentSessionId: "m-1", taskId: idOf(tGoodDead), resumability: "dead" });
const recovered = ["cw-bad", "cw-bad-dead", "cw-good", "cw-good-dead"].map((i) => db.getSession(i));
const out = deriveCrashOrphanedWorkers(db, recovered).map((c) => c.workerSessionId);
check("(2) derive: invalid id (non-dead stamp) is NOT a recovery candidate", !out.includes("cw-bad"));
check("(2) derive: invalid id carrying a 'dead' stamp is NOT recovered", !out.includes("cw-bad-dead"));
check("(2) derive: the dead stamp is NOT flipped back to 'resumable' on transcript existence alone", db.getSession("cw-bad-dead").resumability === "dead");
check("(2) derive: valid-id control IS recovered", out.includes("cw-good"));
check("(2) derive: valid-id control with a stale 'dead' stamp IS recovered and healed", out.includes("cw-good-dead") && db.getSession("cw-good-dead").resumability === "resumable");

// ---- (3) sweepDeadSessions ----
seed("sw-bad", { engineSessionId: BAD_ID, cwd: badCwd });
seed("sw-good", { engineSessionId: GOOD_ID, cwd: goodCwd });
await sweepDeadSessions(db);
check("(3) sweepDeadSessions: invalid id (transcript present) is stamped dead", db.getSession("sw-bad").resumability === "dead");
check("(3) sweepDeadSessions: valid-id control stays resumable", db.getSession("sw-good").resumability === "resumable");

// ---- (4) codex give-up diagnostic never logs metaCwd raw ----
{
  const codexHome = process.env.CODEX_HOME;
  const spawnCwd = realCwd("cx-spawn");
  const planted = "C:/Users/victim/SECRET-PLANTED-CWD";
  const dayDir = path.join(codexHome, "sessions", ...new Date().toISOString().slice(0, 10).split("-"));
  fs.mkdirSync(dayDir, { recursive: true });
  const uuid = "019e0000-0000-7000-8000-000000000001";
  fs.writeFileSync(path.join(dayDir, `rollout-2026-09-23T00-00-00-${uuid}.jsonl`), JSON.stringify({ type: "session_meta", payload: { session_id: uuid, cwd: planted } }) + "\n");
  const line = describeRolloutCandidatesForDiagnostic(spawnCwd, Date.now() - 1000);
  check("(4) diagnostic names the cwd-mismatch candidate (control: the verdict path ran)", line.includes("verdict=cwd-mismatch"));
  check("(4) diagnostic carries metaCwd as length+hash", /metaCwd=<refused len=\d+ hash=[0-9a-f]{8}>/.test(line));
  check("(4) diagnostic does NOT contain the raw planted cwd", !line.includes("SECRET-PLANTED-CWD"));
}

db.close();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
