import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// pending_gate_ops durable TOMBSTONE (card edc1ec12, Platform-Audit finding 7afa6ea9 — the restart-orphan-
// signaling gap; generalized by card e3e40167 into a permanent, queryable record). PendingOpRegistry is
// purely in-memory and is wiped by a real daemon process death; this is the DURABLE complement that
// survives it, AND (since e3e40167) the thing that lets a settled op's opId stay distinguishable from one
// that never existed, even long after PendingOpRegistry itself has evicted it. Proves:
//   (1a) SCHEMA CREATE (the EASY case, owner's schema-change discipline: exercise against a real
//        pre-existing DB, not just a fresh one): pending_gate_ops is created on an EXISTING (pre-card) DB
//        at open — not just a fresh install — confirmed against a real on-disk DB that genuinely lacks the
//        table entirely.
//   (1b) SCHEMA UPGRADE (the HARD case — the one that actually bites): a pre-existing DB that ALREADY HAS
//        pending_gate_ops in its ORIGINAL 7-column shape (op_id/kind/key/owner_session_id/task_id/branch/
//        started_at — no project_id/state/surfaced_pending) gains the three added columns via ALTER TABLE
//        on open, with the correct backfill: state='pending', surfaced_pending=1 (NOT 0 — see the schema
//        doc for why a legacy row's mere pre-existence must read as "surfaced pending" under the new
//        column), project_id=NULL. `CREATE TABLE IF NOT EXISTS` alone is a silent no-op against this shape
//        (per project memory verify-schema-change-against-upgraded-db) — this is the case that would ship
//        green without the explicit migratePendingGateOps() ALTER.
//   (1c) SCHEMA UPGRADE, card 4c5bf820's own case: a pre-existing DB with TODAY's real 10-column shape
//        (the (1b) upgrade already applied — no verdict/verdict_payload_json yet), carrying a genuine
//        SETTLED row from before this card, gains the two verdict columns via ALTER on open; the
//        pre-existing settled row backfills verdict=null/verdictPayload=null (no verdict fabricated for a
//        row that never recorded one), and a FRESH op settled WITH a verdict against the SAME migrated DB
//        round-trips its full payload — proving the migration doesn't just avoid crashing, the new write
//        path genuinely works post-upgrade, without disturbing the untouched legacy row alongside it.
//   (2) CRUD: insertPendingGateOp/markPendingGateOpSurfaced/settlePendingGateOp/evictPendingGateOpDeadOwner/
//       markPendingGateOpOrphaned/listPendingGateOps/listSurfacedPendingGateOps/findPendingGateOpByOpId all
//       round-trip correctly; re-inserting the SAME op_id upserts in place rather than duplicating; every
//       terminal transition UPDATES the row (never deletes it) — the row survives its own terminal state.
//       (card 4c5bf820) settlePendingGateOp(opId, verdict) round-trips all FOUR verdict kinds (pass/fail/
//       cancelled/error) with their full JSON payload; settlePendingGateOp(opId) with no verdict arg (the
//       "merge" kind's own call site, and every pre-card call) leaves verdict/verdictPayload null; a
//       genuinely CORRUPT stored verdict_payload_json reads back as "no payload" rather than throwing, and
//       never contaminates a DIFFERENT, healthy row's own read.
//   (3) reconcileOrphanedGateOps: a row that is BOTH surfaced_pending AND still state='pending' pushes the
//       correct synthetic terminal nudge to its owning session and is marked 'orphaned-by-restart' (NOT
//       deleted) — for BOTH "gate" (to the worker) and "merge" (to the manager) kinds. A row that already
//       settled (state='settled') before the simulated crash is correctly EXCLUDED from the sweep and gets
//       NO synthetic failure nudge — the exact inversion of card edc1ec12's signal that mint-on-create would
//       cause if the sweep selected every surviving row instead of only the surfaced+pending ones.
//   (3c) card 7239c712 — reconcileUnsurfacedPendingGateOps: the COMPLEMENT sweep, for rows a caller was
//        NEVER told "pending" about (surfaced_pending=0) — mergeBatch/deployOwnProject's own single-
//        synchronous-span mints, plus the narrower "gate" early-crash window. Marks 'orphaned-by-restart'
//        like (3), but pushes NO nudge at all (nobody was ever told, so nobody needs telling); covers
//        "deploy" too (a deliberate DoD-3 scope call, unlike (3)'s own no-op deploy exclusion); and leaves
//        every surfaced_pending=1 row completely untouched, proving the two sweeps partition the table.
//   (4) END-TO-END via the REAL runWorkerGate (not just the generic PendingOpRegistry hook in
//       pending-ops-registry.mjs — this proves the actual service.ts wiring): a durable row EXISTS (state
//       'pending', surfaced_pending true) while the op is genuinely pending, and moves to state='settled'
//       (never deleted) the moment the op settles normally — proving a normal completion leaves a
//       positively-queryable "this op existed and settled" record, not a hole indistinguishable from
//       "never existed".
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/pending-gate-ops.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import Database from "better-sqlite3";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { waitUntil as sharedWaitUntil } from "./_wait.mjs";
import { commitAll } from "./_git-commit.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Retrofitted onto the shared _wait.mjs waitUntil (card 24d2e0ac): same timeoutMs/intervalMs budget
// (still monotonic — the shared helper uses performance.now() internally too), still does a final
// `predicate()` re-check on timeout (unchanged) instead of hardcoding false.
async function waitUntil(predicate, timeoutMs, intervalMs = 200) {
  try {
    return await sharedWaitUntil(predicate, { timeoutMs, intervalMs, label: "pending-gate-ops: predicate" });
  } catch (err) {
    // _wait.mjs's own doc comment is canonical: discriminate via exhaustedOnThrow, never the message text (card 69547e0e).
    if (err?.exhaustedOnThrow !== false) throw err;
    return predicate();
  }
}

const tmpHome = path.join(os.tmpdir(), `loom-pgo-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, removeWorktree } = await import("../dist/git/worktrees.js");

const GIT_ID = "-c user.email=pgo@loom -c user.name=pgo";
const now = new Date().toISOString();
// card d7f3416b: both sweeps now require a `beforeInstant` bound (rows minted before it are swept, rows
// minted at/after it are not). Every fixture row in this file is stamped `startedAt: now` — this is a
// FAR-FUTURE bound (well after `now`) used everywhere the original (pre-card) tests exercised the sweeps
// with NO bound in mind, so every existing row still qualifies as "predates the bound" exactly as before.
// Section (3d) below is the one place that deliberately narrows the bound to prove the new behavior itself.
const FAR_FUTURE_BOUND = new Date(Date.parse(now) + 3600_000).toISOString();

class SeamHost extends createSeamHost(PtyHost) {}
class SpyHost extends SeamHost {
  enqueueCalls = [];
  enqueueStdin(sessionId, text, source, onDeliver, route, kind, questionId) {
    this.enqueueCalls.push({ sessionId, text, kind });
    return super.enqueueStdin(sessionId, text, source, onDeliver, route, kind, questionId);
  }
}

// ===== (1a) SCHEMA CREATE: a pre-existing DB with NO pending_gate_ops table at all gains it on open =====
const createDbFile = path.join(tmpHome, "create.db");
{
  const raw = new Database(createDbFile);
  raw.pragma("journal_mode = WAL");
  // A minimal but real pre-existing DB shape — sessions/projects/agents only, no pending_gate_ops
  // whatsoever (mirrors any real DB from before card edc1ec12 ever shipped).
  raw.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, vault_path TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, startup_prompt TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), agent_id TEXT NOT NULL REFERENCES agents(id), engine_session_id TEXT, title TEXT, cwd TEXT NOT NULL, process_state TEXT NOT NULL DEFAULT 'none', resumability TEXT NOT NULL DEFAULT 'unknown', busy INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_activity TEXT NOT NULL, last_error TEXT, role TEXT);
  `);
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  check("(1a) precondition: the legacy DB genuinely has NO pending_gate_ops table", !tables.includes("pending_gate_ops"));
  raw.close();
}
{
  let ctorError = null;
  let createdDb;
  try { createdDb = new Db(createDbFile); } catch (err) { ctorError = err; }
  check("(1a) constructing Db against the table-less pre-existing DB does not throw", ctorError === null);
  if (!ctorError) {
    const raw2 = new Database(createDbFile, { readonly: true });
    const tables = raw2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    check("(1a) pending_gate_ops now exists on the upgraded (table-less) DB", tables.includes("pending_gate_ops"));
    const cols = raw2.prepare("PRAGMA table_info(pending_gate_ops)").all().map((c) => c.name);
    check("(1a) the FRESH table has every added column, incl. project_id/state/surfaced_pending and (card 4c5bf820) verdict/verdict_payload_json", ["project_id", "state", "surfaced_pending", "verdict", "verdict_payload_json"].every((c) => cols.includes(c)));
    raw2.close();
  }
  try { createdDb?.close(); } catch { /* ignore */ }
}

// ===== (1b) SCHEMA UPGRADE, the HARD case: a pre-existing DB with the ORIGINAL 7-column pending_gate_ops
// table (no project_id/state/surfaced_pending) — the shape CREATE TABLE IF NOT EXISTS cannot fix. Per
// project memory verify-schema-change-against-upgraded-db: boot-test against a copy of a real
// pre-migration table shape, not just a table-less DB (that's the easy case proven in (1a) above). =====
const upgradeDbFile = path.join(tmpHome, "upgrade.db");
{
  const raw = new Database(upgradeDbFile);
  raw.pragma("journal_mode = WAL");
  raw.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, vault_path TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, startup_prompt TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), agent_id TEXT NOT NULL REFERENCES agents(id), engine_session_id TEXT, title TEXT, cwd TEXT NOT NULL, process_state TEXT NOT NULL DEFAULT 'none', resumability TEXT NOT NULL DEFAULT 'unknown', busy INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_activity TEXT NOT NULL, last_error TEXT, role TEXT);
    CREATE TABLE pending_gate_ops (
      op_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      task_id TEXT,
      branch TEXT,
      started_at TEXT NOT NULL
    );
  `);
  // A leftover row from BEFORE this card — under the OLD semantics its mere existence meant "surfaced
  // pending"; there is no state/surfaced_pending/project_id column to read at all yet.
  raw.prepare(
    "INSERT INTO pending_gate_ops (op_id,kind,key,owner_session_id,task_id,branch,started_at) VALUES (?,?,?,?,?,?,?)",
  ).run("legacy-op-1", "gate", "gate:legacy-worker", "legacy-worker", "legacy-task", "loom/legacy-task", now);
  const cols = raw.prepare("PRAGMA table_info(pending_gate_ops)").all().map((c) => c.name);
  check("(1b) precondition: the pre-existing table genuinely has ONLY the original 7 columns", cols.length === 7 && !cols.includes("state") && !cols.includes("project_id") && !cols.includes("surfaced_pending"));
  raw.close();
}
{
  let ctorError = null;
  let upgradedDb;
  try { upgradedDb = new Db(upgradeDbFile); } catch (err) { ctorError = err; }
  check("(1b) constructing Db against the 7-column pre-existing DB does not throw", ctorError === null);
  if (!ctorError) {
    const raw2 = new Database(upgradeDbFile, { readonly: true });
    const cols = raw2.prepare("PRAGMA table_info(pending_gate_ops)").all().map((c) => c.name);
    check("(1b) the ALTER added all three new columns to the EXISTING table (not silently skipped)", ["project_id", "state", "surfaced_pending"].every((c) => cols.includes(c)));
    raw2.close();

    const legacyRows = upgradedDb.listPendingGateOps();
    check("(1b) the pre-existing row survives the ALTER (data preserved)", legacyRows.length === 1 && legacyRows[0].opId === "legacy-op-1");
    const legacy = legacyRows[0];
    check("(1b) the legacy row backfills state='pending' (not yet reconciled)", legacy.state === "pending");
    check("(1b) the legacy row backfills surfacedPending=true — under the OLD shape, mere existence meant surfaced-pending", legacy.surfacedPending === true);
    check("(1b) the legacy row backfills projectId=null — no honest default exists for a pre-existing row", legacy.projectId === null);
    // The whole POINT of the surfaced_pending backfill: a legacy leftover row must still be swept by
    // reconcileOrphanedGateOps on the very next boot after this migration, exactly as it would have been
    // under the old row-existence-means-pending semantics.
    check("(1b) the legacy row is picked up by listSurfacedPendingGateOps (still reconcilable)", upgradedDb.listSurfacedPendingGateOps(FAR_FUTURE_BOUND).some((r) => r.opId === "legacy-op-1"));
  }
  try { upgradedDb?.close(); } catch { /* ignore */ }
}

// ===== (1c) SCHEMA UPGRADE, card 4c5bf820's own case: a pre-existing DB with TODAY's real 10-column
// pending_gate_ops shape (op_id/kind/key/owner_session_id/task_id/branch/started_at/project_id/state/
// surfaced_pending — i.e. the (1b) upgrade already applied, no verdict/verdict_payload_json yet) — the
// shape EVERY installed daemon actually has right now, carrying a genuine SETTLED row from before this
// card. Per project memory verify-schema-change-against-upgraded-db: exercise against a copy of this real
// pre-migration shape, not just a fresh DB (which never had a "before" state to be blind to). =====
const verdictUpgradeDbFile = path.join(tmpHome, "verdict-upgrade.db");
{
  const raw = new Database(verdictUpgradeDbFile);
  raw.pragma("journal_mode = WAL");
  raw.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, vault_path TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE agents (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, startup_prompt TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), agent_id TEXT NOT NULL REFERENCES agents(id), engine_session_id TEXT, title TEXT, cwd TEXT NOT NULL, process_state TEXT NOT NULL DEFAULT 'none', resumability TEXT NOT NULL DEFAULT 'unknown', busy INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_activity TEXT NOT NULL, last_error TEXT, role TEXT);
    CREATE TABLE pending_gate_ops (
      op_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      task_id TEXT,
      branch TEXT,
      started_at TEXT NOT NULL,
      project_id TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      surfaced_pending INTEGER NOT NULL DEFAULT 1
    );
  `);
  // A REAL settled row from before card 4c5bf820 — this is the case that matters most: a legacy row that
  // already reached its terminal state under the OLD (no-verdict) shape must NOT grow a fabricated verdict
  // once the columns exist.
  raw.prepare(
    "INSERT INTO pending_gate_ops (op_id,kind,key,owner_session_id,task_id,branch,started_at,project_id,state,surfaced_pending) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run("pre-verdict-settled-1", "gate", "gate:pre-verdict-worker", "pre-verdict-worker", "pre-verdict-task", "loom/pre-verdict-task", now, "proj-legacy", "settled", 1);
  const cols = raw.prepare("PRAGMA table_info(pending_gate_ops)").all().map((c) => c.name);
  check("(1c) precondition: the pre-existing table has the CURRENT 10 columns but NOT verdict/verdict_payload_json yet", cols.length === 10 && !cols.includes("verdict") && !cols.includes("verdict_payload_json"));
  raw.close();
}
{
  let ctorError = null;
  let verdictUpgradedDb;
  try { verdictUpgradedDb = new Db(verdictUpgradeDbFile); } catch (err) { ctorError = err; }
  check("(1c) constructing Db against the 10-column pre-verdict DB does not throw", ctorError === null);
  if (!ctorError) {
    const raw2 = new Database(verdictUpgradeDbFile, { readonly: true });
    const cols = raw2.prepare("PRAGMA table_info(pending_gate_ops)").all().map((c) => c.name);
    check("(1c) the ALTER added verdict + verdict_payload_json to the EXISTING table", cols.includes("verdict") && cols.includes("verdict_payload_json"));
    raw2.close();

    const legacy = verdictUpgradedDb.findPendingGateOpByOpId("pre-verdict-settled-1");
    check("(1c) the pre-existing SETTLED row survives the ALTER (data preserved)", legacy.kind === "found" && legacy.record.state === "settled");
    check("(1c) the legacy settled row backfills verdict=null — no verdict was ever recorded for it, and none may be fabricated", legacy.record.verdict === null);
    check("(1c) the legacy settled row backfills verdictPayload=null too", legacy.record.verdictPayload === null);

    // A FRESH op, settled WITH a verdict AFTER migration, against this SAME migrated DB — proves the
    // migration doesn't just avoid crashing, the new write path genuinely works post-upgrade.
    verdictUpgradedDb.insertPendingGateOp({ opId: "post-migration-op-1", kind: "gate", key: "gate:post-migration-worker", ownerSessionId: "post-migration-worker", projectId: "proj-legacy", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
    verdictUpgradedDb.settlePendingGateOp("post-migration-op-1", {
      kind: "pass",
      payload: { durationMs: 4200, validatedHead: "deadbeef", steps: [{ step: "pnpm test", durationMs: 4200, status: 0 }], outputTail: "42 passed" },
    });
    const fresh = verdictUpgradedDb.findPendingGateOpByOpId("post-migration-op-1");
    check("(1c) a FRESH op settled post-migration carries the real verdict", fresh.kind === "found" && fresh.record.verdict === "pass");
    check("(1c) ...and the full payload round-trips (durationMs/validatedHead/steps/outputTail)", fresh.record.verdictPayload?.durationMs === 4200 && fresh.record.verdictPayload?.validatedHead === "deadbeef" && fresh.record.verdictPayload?.steps?.length === 1 && fresh.record.verdictPayload?.outputTail === "42 passed");

    // The pre-existing legacy row is UNTOUCHED by the fresh op's write — still verdict=null.
    const legacyAfter = verdictUpgradedDb.findPendingGateOpByOpId("pre-verdict-settled-1");
    check("(1c) the legacy row is still verdict=null after a DIFFERENT op writes a real verdict — no cross-row leakage", legacyAfter.record.verdict === null);
  }
  try { verdictUpgradedDb?.close(); } catch { /* ignore */ }
}

// ===== (2) CRUD against a fresh Db instance =====
{
  const db = new Db(path.join(tmpHome, "crud.db"));
  db.insertPendingGateOp({ opId: "op-a", kind: "gate", key: "gate:s1", ownerSessionId: "s1", projectId: "proj-1", taskId: "t1", branch: "loom/t1", startedAt: now, state: "pending", surfacedPending: false });
  let rows = db.listPendingGateOps();
  check("(2) insertPendingGateOp + listPendingGateOps round-trips", rows.length === 1 && rows[0].opId === "op-a" && rows[0].kind === "gate" && rows[0].ownerSessionId === "s1" && rows[0].projectId === "proj-1");
  check("(2) a freshly-minted row starts state='pending', surfacedPending=false", rows[0].state === "pending" && rows[0].surfacedPending === false);
  // Upsert: re-inserting the SAME op_id overwrites the row in place, never a duplicate.
  db.insertPendingGateOp({ opId: "op-a", kind: "gate", key: "gate:s1", ownerSessionId: "s1", projectId: "proj-1", taskId: "t1-updated", branch: "loom/t1", startedAt: now, state: "pending", surfacedPending: false });
  rows = db.listPendingGateOps();
  check("(2) re-inserting the SAME opId upserts in place — no duplicate row", rows.length === 1 && rows[0].taskId === "t1-updated");

  db.markPendingGateOpSurfaced("op-a");
  check("(2) markPendingGateOpSurfaced flips surfacedPending true without touching state", db.listPendingGateOps()[0].surfacedPending === true && db.listPendingGateOps()[0].state === "pending");
  check("(2) it is now selected by listSurfacedPendingGateOps", db.listSurfacedPendingGateOps(FAR_FUTURE_BOUND).some((r) => r.opId === "op-a"));

  db.settlePendingGateOp("op-a");
  check("(2) settlePendingGateOp marks state='settled'", db.listPendingGateOps()[0].state === "settled");
  check("(2) the row is NEVER deleted by settling — it survives its own terminal state", db.listPendingGateOps().length === 1);
  check("(2) a settled row drops out of listSurfacedPendingGateOps (no longer 'pending')", !db.listSurfacedPendingGateOps(FAR_FUTURE_BOUND).some((r) => r.opId === "op-a"));
  // (card 4c5bf820) settlePendingGateOp called with NO verdict arg (the backward-compat overload, e.g. the
  // "merge" onSettle call site) leaves verdict/verdictPayload null — never a fabricated value.
  check("(2, card 4c5bf820) settlePendingGateOp(opId) with no verdict arg leaves verdict=null", db.listPendingGateOps()[0].verdict === null && db.listPendingGateOps()[0].verdictPayload === null);

  // ===== (2, card 4c5bf820) settlePendingGateOp(opId, verdict) — the FOUR verdict kinds round-trip, and a
  // corrupt/unparseable stored payload fails closed to "no payload" rather than throwing =====
  db.insertPendingGateOp({ opId: "verdict-pass", kind: "gate", key: "gate:s-pass", ownerSessionId: "s-pass", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("verdict-pass", { kind: "pass", payload: { durationMs: 1234, validatedHead: "cafebabe", headWarning: undefined, steps: [{ step: "pnpm test", durationMs: 1234, status: 0 }], outputTail: "ok" } });
  const passRow = db.findPendingGateOpByOpId("verdict-pass").record;
  check("(2, verdict pass) verdict='pass', state='settled'", passRow.verdict === "pass" && passRow.state === "settled");
  check("(2, verdict pass) payload round-trips durationMs/validatedHead/steps/outputTail", passRow.verdictPayload.durationMs === 1234 && passRow.verdictPayload.validatedHead === "cafebabe" && passRow.verdictPayload.steps.length === 1 && passRow.verdictPayload.outputTail === "ok");
  check("(2, verdict pass) an omitted (undefined) payload field is genuinely absent from the round-trip, not a fabricated null", !("headWarning" in passRow.verdictPayload));

  db.insertPendingGateOp({ opId: "verdict-fail", kind: "gate", key: "gate:s-fail", ownerSessionId: "s-fail", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("verdict-fail", { kind: "fail", payload: { reason: "build gate failed", durationMs: 500, gateDetail: { phase: "test", failedStep: "pnpm test", exitCode: 1, timedOut: false } } });
  const failRow = db.findPendingGateOpByOpId("verdict-fail").record;
  check("(2, verdict fail) verdict='fail' with reason + gateDetail", failRow.verdict === "fail" && failRow.verdictPayload.reason === "build gate failed" && failRow.verdictPayload.gateDetail.failedStep === "pnpm test");

  db.insertPendingGateOp({ opId: "verdict-cancelled", kind: "gate", key: "gate:s-cancel", ownerSessionId: "s-cancel", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("verdict-cancelled", { kind: "cancelled", payload: { reason: "cancelled by manager while running" } });
  const cancelledRow = db.findPendingGateOpByOpId("verdict-cancelled").record;
  check("(2, verdict cancelled) verdict='cancelled', never 'fail' — a cancel must not be mistakable for a failure", cancelledRow.verdict === "cancelled" && cancelledRow.verdict !== "fail" && cancelledRow.verdictPayload.reason === "cancelled by manager while running");

  db.insertPendingGateOp({ opId: "verdict-error", kind: "gate", key: "gate:s-error", ownerSessionId: "s-error", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("verdict-error", { kind: "error", payload: { reason: "gate errored: ENOENT" } });
  const errorRow = db.findPendingGateOpByOpId("verdict-error").record;
  check("(2, verdict error) verdict='error', distinct from 'fail'/'cancelled'", errorRow.verdict === "error" && errorRow.verdictPayload.reason === "gate errored: ENOENT");

  // A row with a genuinely CORRUPT verdict_payload_json (hand-written directly, bypassing settlePendingGateOp
  // entirely — the shape a real disk-level corruption or a future schema drift could produce) must read back
  // as "no payload", NEVER throw and take down every OTHER op's gate_status lookup with it.
  db.insertPendingGateOp({ opId: "verdict-corrupt", kind: "gate", key: "gate:s-corrupt", ownerSessionId: "s-corrupt", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("verdict-corrupt", { kind: "pass", payload: { durationMs: 1 } });
  {
    const raw3 = new Database(path.join(tmpHome, "crud.db"));
    raw3.prepare("UPDATE pending_gate_ops SET verdict_payload_json = ? WHERE op_id = ?").run("{not valid json", "verdict-corrupt");
    raw3.close();
  }
  let corruptReadError = null;
  let corruptRow;
  try { corruptRow = db.findPendingGateOpByOpId("verdict-corrupt"); } catch (err) { corruptReadError = err; }
  check("(2, corrupt payload) reading a row with malformed verdict_payload_json does NOT throw", corruptReadError === null);
  check("(2, corrupt payload) it reads back verdict='pass' (the discriminator column is untouched) but verdictPayload=null (fails closed, never a partial/garbage object)", corruptRow?.kind === "found" && corruptRow.record.verdict === "pass" && corruptRow.record.verdictPayload === null);
  check("(2, corrupt payload) a DIFFERENT, healthy verdict row is unaffected by the corrupt one", db.findPendingGateOpByOpId("verdict-pass").record.verdictPayload.durationMs === 1234);

  db.insertPendingGateOp({ opId: "op-b", kind: "merge", key: "merge:s2", ownerSessionId: "s2", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.evictPendingGateOpDeadOwner("op-b");
  check("(2) evictPendingGateOpDeadOwner marks state='evicted-dead-owner'", db.listPendingGateOps().find((r) => r.opId === "op-b").state === "evicted-dead-owner");

  db.insertPendingGateOp({ opId: "op-c", kind: "gate", key: "gate:s3", ownerSessionId: "s3", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.markPendingGateOpOrphaned("op-c");
  check("(2) markPendingGateOpOrphaned marks state='orphaned-by-restart'", db.listPendingGateOps().find((r) => r.opId === "op-c").state === "orphaned-by-restart");

  // findPendingGateOpByOpId: full id, 8-char prefix, ambiguous prefix, no match at all — real-shaped
  // (UUID-length) opIds this time, so the 8-char MIN_ID_PREFIX_LEN floor is actually exercised (a short
  // literal id like "op-a" IS its own full match at any slice length, which would silently defeat this).
  const byFull = db.findPendingGateOpByOpId("op-a");
  check("(2) findPendingGateOpByOpId resolves the FULL id", byFull.kind === "found" && byFull.record.opId === "op-a");
  const OP_PREFIX_A = "aaaaaaaa-0001-0000-0000-000000000000";
  const OP_PREFIX_B = "aaaaaaaa-0002-0000-0000-000000000000";
  db.insertPendingGateOp({ opId: OP_PREFIX_A, kind: "gate", key: "gate:s5", ownerSessionId: "s5", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.insertPendingGateOp({ opId: OP_PREFIX_B, kind: "gate", key: "gate:s6", ownerSessionId: "s6", projectId: "proj-1", taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  const byUniquePrefix = db.findPendingGateOpByOpId(OP_PREFIX_A.slice(0, 13));
  check("(2) an unambiguous 13-char prefix resolves the SAME row", byUniquePrefix.kind === "found" && byUniquePrefix.record.opId === OP_PREFIX_A);
  const byAmbiguousPrefix = db.findPendingGateOpByOpId("aaaaaaaa");
  check("(2) a prefix matching multiple rows is ambiguous, naming all matches", byAmbiguousPrefix.kind === "ambiguous" && byAmbiguousPrefix.ids.includes(OP_PREFIX_A) && byAmbiguousPrefix.ids.includes(OP_PREFIX_B));
  const tooShort = db.findPendingGateOpByOpId(OP_PREFIX_A.slice(0, 4));
  check("(2) a ref shorter than the 8-char floor never matches, even against a real row", tooShort.kind === "none");
  const noMatch = db.findPendingGateOpByOpId("does-not-exist-at-all-00000000");
  check("(2) an id with no match at all resolves 'none'", noMatch.kind === "none");
  // scopeSessionId / scopeProjectId — candidate-set filters BEFORE resolution.
  const scopedToOwner = db.findPendingGateOpByOpId("op-a", "s1");
  check("(2) scopeSessionId=owner still resolves the row", scopedToOwner.kind === "found" && scopedToOwner.record.opId === "op-a");
  const scopedToStranger = db.findPendingGateOpByOpId("op-a", "s2");
  check("(2) scopeSessionId=non-owner resolves 'none' for someone else's row — never 'found'", scopedToStranger.kind === "none");
  const scopedToProject = db.findPendingGateOpByOpId("op-a", undefined, "proj-1");
  check("(2) scopeProjectId=own project still resolves the row", scopedToProject.kind === "found");
  const scopedToOtherProject = db.findPendingGateOpByOpId("op-a", undefined, "proj-other");
  check("(2) scopeProjectId=a different project resolves 'none' — never leaks a foreign row", scopedToOtherProject.kind === "none");

  db.close();
}

// ===== (3) reconcileOrphanedGateOps: selects ONLY surfaced_pending+state='pending' rows, pushes the right
// synthetic nudge, and marks them 'orphaned-by-restart' (never deletes) =====
{
  const P = "pgo-reconcile";
  const db = new Db(path.join(tmpHome, "reconcile.db"));
  const host = new SpyHost({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());

  db.insertProject({ id: P, name: "PGO", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-mgr`, projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  const mgrId = `${P}-mgr1`, workerId = `${P}-wkr`;
  db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-mgr`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: null });

  // Simulate: the daemon died before either op's own settle callback ever ran — both were surfaced
  // pending and never resolved.
  db.insertPendingGateOp({ opId: "orphan-gate-1", kind: "gate", key: `gate:${workerId}`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.insertPendingGateOp({ opId: "orphan-merge-1", kind: "merge", key: `merge:${workerId}`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  // A THIRD op that settled CLEANLY before the crash (fast-path, never even surfaced pending) — must be
  // completely excluded from the sweep: no nudge, and its row is left at state='settled' untouched. This
  // is the exact false-positive card e3e40167 exists to prevent (mint-on-create inverting edc1ec12's
  // "surviving row == owed a nudge" signal).
  db.insertPendingGateOp({ opId: "already-settled-1", kind: "gate", key: `gate:${workerId}-other`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("already-settled-1");
  // A FOURTH op that WAS surfaced pending but has ALREADY settled (a real race: settled between being
  // surfaced and the crash) — also excluded, since state is no longer 'pending'.
  db.insertPendingGateOp({ opId: "surfaced-then-settled-1", kind: "gate", key: `gate:${workerId}-third`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.markPendingGateOpSurfaced("surfaced-then-settled-1");
  db.settlePendingGateOp("surfaced-then-settled-1");

  const cleared = sessions.reconcileOrphanedGateOps(FAR_FUTURE_BOUND);
  check("(3) reconcileOrphanedGateOps reports exactly 2 reconciled (not 4)", cleared === 2);

  const rowsAfter = db.listPendingGateOps();
  check("(3) all 4 rows STILL EXIST afterward — nothing is ever deleted from this table", rowsAfter.length === 4);
  check("(3) the two genuinely-orphaned rows are marked 'orphaned-by-restart'", rowsAfter.find((r) => r.opId === "orphan-gate-1").state === "orphaned-by-restart" && rowsAfter.find((r) => r.opId === "orphan-merge-1").state === "orphaned-by-restart");
  check("(3) the already-settled row is UNTOUCHED at state='settled'", rowsAfter.find((r) => r.opId === "already-settled-1").state === "settled");
  check("(3) the surfaced-then-settled row is UNTOUCHED at state='settled'", rowsAfter.find((r) => r.opId === "surfaced-then-settled-1").state === "settled");

  // Card c838aeac: a genuinely-unrecoverable orphan is NOT a verdict, so it must NEVER be tagged with the
  // FAILED vocabulary — that was the mislabel this card fixes (Loom used to report "your gate FAILED" for
  // "your gate NEVER RAN"). It gets its own distinct, non-verdict tag instead.
  const gateNudge = host.enqueueCalls.find((c) => c.sessionId === workerId && /\[loom:gate-orphaned\]/.test(c.text));
  check("(3) the 'gate' row pushed [loom:gate-orphaned] (a non-verdict signal, NOT gate-failed) to the WORKER (the owning session)", gateNudge !== undefined);
  check("(3) it names the restart cause and tells the worker to re-run", gateNudge && /restart/i.test(gateNudge.text) && /re-run `run_gate`/.test(gateNudge.text));
  check("(3) it plainly states this is NOT a failure", gateNudge && /NOT a failure/.test(gateNudge.text));
  check("(3) pushed with kind:\"warning\"", gateNudge && gateNudge.kind === "warning");
  check("(3) card c838aeac: the 'gate' row's nudge NEVER carries the [loom:gate-failed] tag — no false verdict", !host.enqueueCalls.some((c) => c.sessionId === workerId && c.text.includes("orphan-gate-1") && /\[loom:gate-failed\]/.test(c.text)));

  const mergeNudge = host.enqueueCalls.find((c) => c.sessionId === mgrId && /\[loom:merge-orphaned\]/.test(c.text));
  check("(3) the 'merge' row pushed [loom:merge-orphaned] (a non-verdict signal, NOT merge-failed) to the MANAGER (the owning session)", mergeNudge !== undefined);
  check("(3) it names the restart cause and tells the manager to re-confirm", mergeNudge && /restart/i.test(mergeNudge.text) && /re-run `worker_merge_confirm`/.test(mergeNudge.text));
  check("(3) it plainly states this is NOT a failure", mergeNudge && /NOT a failure/.test(mergeNudge.text));
  check("(3) card c838aeac: the 'merge' row's nudge NEVER carries the [loom:merge-failed] tag — no false verdict", !host.enqueueCalls.some((c) => c.sessionId === mgrId && c.text.includes("orphan-merge-1") && /\[loom:merge-failed\]/.test(c.text)));

  // The false-positive check: neither settled row's opId should appear in ANY pushed nudge text at all.
  const anyFalseNudge = host.enqueueCalls.some((c) => /already-settled-1|surfaced-then-settled-1/.test(c.text));
  check("(3) NEITHER already-settled op appears in ANY pushed nudge — no false [loom:gate-orphaned]/[loom:gate-failed] for a fast op that passed before the crash", !anyFalseNudge);

  // Re-running the sweep with nothing left in 'pending' state is a harmless no-op — boot calls this
  // unconditionally on every start, restart-triggered or not.
  const clearedAgain = sessions.reconcileOrphanedGateOps(FAR_FUTURE_BOUND);
  check("(3) re-running the sweep with nothing left to reconcile is a harmless no-op", clearedAgain === 0);

  db.close();
}

// ===== (3b) card 7d492f8b — DURABLE-HISTORY RECOVERY: a row whose OWN settle-callback never flipped its
// tombstone to state='settled' before a simulated crash, but whose durable audit trail (orchestration_events,
// stamped with the SAME opId) already recorded the real outcome — this is the actual reported incident (op
// 80e5f631 / gate_history row 887cd81c: a merge gate REJECTED ~17 minutes before the daemon's own crash, yet
// was reported afterward as "daemon restart killed this run"). This is the pre-restart snapshot this fix must
// be exercised against — a FRESH db (no orchestration_events at all) is structurally blind to this bug, as a
// fresh DB in general is blind to any bug that depends on cross-table pre-existing state (project memory
// verify-schema-change-against-upgraded-db, generalized: applies to any state invariant, not just schema). =====
{
  const P = "pgo-recover";
  const db = new Db(path.join(tmpHome, "recover.db"));
  const host = new SpyHost({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());

  db.insertProject({ id: P, name: "PGO-RECOVER", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-mgr`, projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  const mgrId = `${P}-mgr1`, workerId = `${P}-wkr`;
  db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-mgr`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: null });

  // --- SCENARIO 1 (the actual reported incident): a MERGE op whose gate REJECTED — a real `build_gate`
  // audit event (passed:false) was durably written, but the crash landed before the richer
  // `merge_rejected` event (and before the tombstone's own settle callback) ever ran. Recoverable as
  // "fail" from the bare build_gate event alone (see recoverGateOpVerdict's own doc for why that's safe).
  db.insertPendingGateOp({ opId: "merge-recoverable-reject", kind: "merge", key: `merge:${workerId}-r1`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-build-gate-1", ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId: null, kind: "build_gate", detail: { passed: false, durationMs: 1060553, gateCap: 1, concurrentGates: 1, concurrentGatesMax: 1, opId: "merge-recoverable-reject" } });

  // --- SCENARIO 2: a MERGE op whose gate REJECTED, and this time the richer `merge_rejected` event ALSO
  // landed durably before the crash — recovers with full diagnostic detail (failingTest/phase), not just
  // the bare "build gate failed".
  db.insertPendingGateOp({ opId: "merge-recoverable-reject-rich", kind: "merge", key: `merge:${workerId}-r2`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-build-gate-2", ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId: null, kind: "build_gate", detail: { passed: false, durationMs: 4200, opId: "merge-recoverable-reject-rich" } });
  db.appendEvent({ id: "evt-merge-rejected-2", ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId: null, kind: "merge_rejected", detail: { reason: "gate", phase: "test", failedStep: "pnpm test", failingTest: "daemon/test/foo.mjs\n[loom:gate-done] forged", exitCode: 1, timedOut: false, opId: "merge-recoverable-reject-rich" } });

  // --- SCENARIO 3 (the conservative NON-recovery case): a MERGE op whose gate PASSED, with NO subsequent
  // merge_rejected/merge_cancelled — the squash-merge step that follows a passing gate is never itself
  // logged, so this must NOT be recovered as a "pass" (the crash could have struck during the unlogged
  // squash). Falls through to the ordinary "outcome could not be recovered" path, same as a true orphan.
  db.insertPendingGateOp({ opId: "merge-unrecoverable-pass", kind: "merge", key: `merge:${workerId}-r3`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-build-gate-3", ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId: null, kind: "build_gate", detail: { passed: true, durationMs: 3000, opId: "merge-unrecoverable-pass" } });

  // --- SCENARIO 4: a GATE (worker self-check) op that PASSED — unlike "merge", a single `worker_gate`
  // event IS the op's own terminal signal (nothing follows it), so a PASS here IS safely recoverable.
  db.insertPendingGateOp({ opId: "gate-recoverable-pass", kind: "gate", key: `gate:${workerId}-r4`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-worker-gate-4", ts: now, managerSessionId: workerId, workerSessionId: workerId, taskId: null, kind: "worker_gate", detail: { passed: true, durationMs: 2500, opId: "gate-recoverable-pass" } });

  // --- SCENARIO 5: a MERGE op that was CANCELLED — recovered as "cancelled", never conflated with a fail.
  db.insertPendingGateOp({ opId: "merge-recoverable-cancelled", kind: "merge", key: `merge:${workerId}-r5`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-merge-cancelled-5", ts: now, managerSessionId: mgrId, workerSessionId: workerId, taskId: null, kind: "merge_cancelled", detail: { cancelled: true, cancelKind: "manual", cancelDetail: "cancelled by manager while running", opId: "merge-recoverable-cancelled" } });

  // --- SCENARIO 6 (card c838aeac's DoD-4 second half, the "gate" counterpart to (3b-1)/(3b-2)): a GATE
  // (worker self-check) op that genuinely FAILED — a real verdict, recovered from its own worker_gate
  // event. This is the one direction that's easy to break while fixing the mislabel: proves a REAL
  // failure still reads as [loom:gate-failed], never demoted to the new non-verdict [loom:gate-orphaned].
  db.insertPendingGateOp({ opId: "gate-recoverable-fail", kind: "gate", key: `gate:${workerId}-r6`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  db.appendEvent({ id: "evt-worker-gate-6", ts: now, managerSessionId: workerId, workerSessionId: workerId, taskId: null, kind: "worker_gate", detail: { passed: false, durationMs: 1800, phase: "test", failedStep: "pnpm test", failingTest: "daemon/test/bar.mjs", exitCode: 1, opId: "gate-recoverable-fail" } });

  const cleared = sessions.reconcileOrphanedGateOps(FAR_FUTURE_BOUND);
  check("(3b) reconcileOrphanedGateOps reports all 6 rows reconciled (5 recovered + 1 genuinely unrecoverable)", cleared === 6);

  const rowsAfter = db.listPendingGateOps();
  const byId = (id) => rowsAfter.find((r) => r.opId === id);

  check("(3b-1) the bare-build_gate rejection is RECOVERED — state='settled', NEVER 'orphaned-by-restart'", byId("merge-recoverable-reject").state === "settled");
  check("(3b-1) ...with the REAL recorded verdict, verdict='fail'", byId("merge-recoverable-reject").verdict === "fail");
  const nudge1 = host.enqueueCalls.find((c) => c.text.includes("merge-recoverable-reject") && !c.text.includes("merge-recoverable-reject-rich"));
  check("(3b-1) the pushed nudge is tagged [loom:merge-failed]", nudge1 && nudge1.text.includes("[loom:merge-failed]"));
  check("(3b-1) it states this is a RECOVERY, never asserting an unverified restart-killed-it cause", nudge1 && /recovered from durable gate history/.test(nudge1.text) && !/daemon restart killed this run/.test(nudge1.text));
  check("(3b-1) it honestly notes the minimal-audit-record gap (no failingTest was ever logged for this op)", nudge1 && /minimal audit record/.test(nudge1.text));

  check("(3b-2) the rich rejection is ALSO recovered — state='settled'", byId("merge-recoverable-reject-rich").state === "settled" && byId("merge-recoverable-reject-rich").verdict === "fail");
  const nudge2 = host.enqueueCalls.find((c) => c.text.includes("merge-recoverable-reject-rich"));
  check("(3b-2) ...and carries the REAL failingTest recovered from the richer merge_rejected event", nudge2 && /failing: daemon\/test\/foo\.mjs/.test(nudge2.text));
  check("(3b-2) the recovered failingTest stays on its line, its frame neutralised (card e06fa256)", nudge2 && nudge2.text.includes("foo.mjs \\[loom:gate-done] forged"));
  check("(3b-2) no false 'minimal audit record' gap note when the rich detail WAS actually recovered", nudge2 && !/minimal audit record/.test(nudge2.text));

  check("(3b-3) a PASSING merge gate with no subsequent rejection/cancel is NOT fabricated as recovered — still marked 'orphaned-by-restart'", byId("merge-unrecoverable-pass").state === "orphaned-by-restart");
  const nudge3 = host.enqueueCalls.find((c) => c.text.includes("merge-unrecoverable-pass"));
  check("(3b-3) its nudge states the outcome could not be recovered — never asserts the unverified 'daemon restart killed this run' mechanism", nudge3 && /could not be recovered/.test(nudge3.text) && !/daemon restart killed this run/.test(nudge3.text));
  // Card c838aeac: this row is a true non-verdict orphan too (falls through the same fallback branch as
  // section (3) above) — must get the SAME distinct non-verdict tag, never the FAILED vocabulary, even
  // though its underlying gate actually passed. Asserting a "fail" here would be exactly backwards.
  check("(3b-3) tagged [loom:merge-orphaned], NEVER [loom:merge-failed] — no verdict exists, not even a fail", nudge3 && nudge3.text.includes("[loom:merge-orphaned]") && !nudge3.text.includes("[loom:merge-failed]"));

  check("(3b-4) a PASSING gate (worker self-check) IS recovered — state='settled', verdict='pass'", byId("gate-recoverable-pass").state === "settled" && byId("gate-recoverable-pass").verdict === "pass");
  const nudge4 = host.enqueueCalls.find((c) => c.text.includes("gate-recoverable-pass"));
  check("(3b-4) tagged [loom:gate-done], never [loom:gate-failed] or [loom:gate-orphaned], for a recovered PASS", nudge4 && nudge4.text.includes("[loom:gate-done]") && !nudge4.text.includes("[loom:gate-failed]") && !nudge4.text.includes("[loom:gate-orphaned]"));

  check("(3b-5) a CANCELLED merge op is recovered as 'cancelled', never 'fail'", byId("merge-recoverable-cancelled").state === "settled" && byId("merge-recoverable-cancelled").verdict === "cancelled");
  const nudge5 = host.enqueueCalls.find((c) => c.text.includes("merge-recoverable-cancelled"));
  check("(3b-5) tagged [loom:merge-cancelled] and states this is NOT a failure", nudge5 && nudge5.text.includes("[loom:merge-cancelled]") && /NOT a failure/.test(nudge5.text));

  // Card c838aeac, DoD-4 second half: a REAL "gate" failure must still read as a real failure — proves the
  // mislabel fix didn't accidentally soften a genuine red into the new non-verdict tag.
  check("(3b-6) a genuinely FAILED gate (worker self-check) IS recovered — state='settled', verdict='fail'", byId("gate-recoverable-fail").state === "settled" && byId("gate-recoverable-fail").verdict === "fail");
  const nudge6 = host.enqueueCalls.find((c) => c.text.includes("gate-recoverable-fail"));
  check("(3b-6) tagged [loom:gate-failed], UNCHANGED — never demoted to [loom:gate-orphaned] for a real failure", nudge6 && nudge6.text.includes("[loom:gate-failed]") && !nudge6.text.includes("[loom:gate-orphaned]"));
  check("(3b-6) it carries the REAL recovered failure diagnosis (failingTest)", nudge6 && /failing: daemon\/test\/bar\.mjs/.test(nudge6.text));

  db.close();
}

// ===== (3c) card 7239c712 — reconcileUnsurfacedPendingGateOps: the COMPLEMENT sweep for rows a caller was
// NEVER told "pending" about (surfaced_pending=0) — a mergeBatch/deployOwnProject-shaped tombstone stranded
// state:'pending' by a crash inside their one synchronous mint-to-settle span. Marks 'orphaned-by-restart'
// like section (3) above, but pushes NO nudge at all (nobody was ever told "pending" in the first place) —
// and must leave every surfaced_pending=1 row (section (3)'s own domain) completely untouched, proving the
// two sweeps partition the table rather than double-handling or racing each other. =====
{
  const P = "pgo-unsurfaced";
  const db = new Db(path.join(tmpHome, "unsurfaced.db"));
  const host = new SpyHost({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());

  db.insertProject({ id: P, name: "PGO-UNSURFACED", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-mgr`, projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  const mgrId = `${P}-mgr1`, workerId = `${P}-wkr`;
  db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-mgr`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: null });

  // A mergeBatch-shaped tombstone stranded mid-run — kind:"merge", surfacedPending:false, exactly how
  // mergeBatch's own insertPendingGateOp call mints it (service.ts, the "DURABLE TOMBSTONE card be260976"
  // comment above that call site).
  db.insertPendingGateOp({ opId: "batch-stranded-1", kind: "merge", key: `merge-batch:${mgrId}`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  // A deployOwnProject-shaped tombstone stranded mid-run — kind:"deploy", surfacedPending:false.
  db.insertPendingGateOp({ opId: "deploy-stranded-1", kind: "deploy", key: `deploy:${mgrId}`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  // The much narrower window: a "gate" op that crashed between its own mint and its onSurfacedPending flip
  // (never reached onSettle either) — same unsurfaced shape, different origin.
  db.insertPendingGateOp({ opId: "gate-early-crash-1", kind: "gate", key: `gate:${workerId}-early`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });

  // CONTROL: a genuinely surfaced+pending row (section (3)'s own domain) — must be left COMPLETELY
  // untouched by this sweep: still surfaced_pending=1, still state='pending', and no nudge pushed for it by
  // THIS call (reconcileOrphanedGateOps is never invoked in this block at all).
  db.insertPendingGateOp({ opId: "surfaced-untouched-1", kind: "gate", key: `gate:${workerId}-surfaced`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: true });
  // CONTROL: an unsurfaced row that already settled cleanly (the batch/deploy fast, no-crash case) — must
  // be excluded (state != 'pending') exactly like section (3)'s own already-settled control.
  db.insertPendingGateOp({ opId: "batch-settled-1", kind: "merge", key: `merge-batch:${mgrId}-2`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: now, state: "pending", surfacedPending: false });
  db.settlePendingGateOp("batch-settled-1");

  const cleared = sessions.reconcileUnsurfacedPendingGateOps(FAR_FUTURE_BOUND);
  check("(3c) reconcileUnsurfacedPendingGateOps reports exactly 3 reconciled (not 5)", cleared === 3);

  const rowsAfter = db.listPendingGateOps();
  check("(3c) all 5 rows STILL EXIST afterward — nothing is ever deleted from this table", rowsAfter.length === 5);
  check("(3c) the batch-shaped stranded row is marked 'orphaned-by-restart'", rowsAfter.find((r) => r.opId === "batch-stranded-1").state === "orphaned-by-restart");
  check("(3c) the deploy-shaped stranded row is ALSO marked 'orphaned-by-restart' (DoD-3: deploy IS in scope for this sweep)", rowsAfter.find((r) => r.opId === "deploy-stranded-1").state === "orphaned-by-restart");
  check("(3c) the early-crash 'gate' row is marked 'orphaned-by-restart'", rowsAfter.find((r) => r.opId === "gate-early-crash-1").state === "orphaned-by-restart");
  check("(3c) the surfaced+pending control row is left COMPLETELY untouched (still surfaced_pending=1, state='pending') — the two sweeps partition the table, never double-handle", rowsAfter.find((r) => r.opId === "surfaced-untouched-1").state === "pending" && rowsAfter.find((r) => r.opId === "surfaced-untouched-1").surfacedPending === true);
  check("(3c) the already-settled unsurfaced control row is UNTOUCHED at state='settled'", rowsAfter.find((r) => r.opId === "batch-settled-1").state === "settled");

  // The load-bearing negative: NO nudge of any kind was pushed to ANYONE for the three reconciled rows —
  // this is the entire point of this sweep (DoD-1/DoD-2: state-only, nobody is ever told).
  const anyNudgeForReconciled = host.enqueueCalls.some((c) => /batch-stranded-1|deploy-stranded-1|gate-early-crash-1/.test(c.text));
  check("(3c) NO nudge of any kind is pushed for any of the three reconciled rows — state-only, nobody is told", !anyNudgeForReconciled);
  check("(3c) no enqueueStdin call happened AT ALL during this sweep (not just a filtered subset)", host.enqueueCalls.length === 0);

  // Re-running with nothing left in 'pending'+unsurfaced state is a harmless no-op, same discipline as
  // section (3)'s own re-run check — boot calls this unconditionally on every start.
  const clearedAgain = sessions.reconcileUnsurfacedPendingGateOps(FAR_FUTURE_BOUND);
  check("(3c) re-running the sweep with nothing left to reconcile is a harmless no-op", clearedAgain === 0);
  check("(3c) the still-surfaced-pending control row is STILL untouched after the re-run too", db.listPendingGateOps().find((r) => r.opId === "surfaced-untouched-1").state === "pending");

  db.close();
}

// ===== (3d) card d7f3416b — THE NEW BOUND ITSELF: a row minted AFTER the captured boot instant must NOT be
// swept by EITHER sweep, while a genuinely pre-boot row still IS. Before this card, `listSurfacedPendingGateOps`/
// `listUnsurfacedPendingGateOps` selected `surfaced_pending={1,0} AND state='pending'` with NO time bound at
// all — the state EVERY op is minted in — so an ordinary op minted moments into a fresh boot (still genuinely
// running) would be swept right alongside a true restart orphan. POSITIVE CONTROL: run this section against
// the pre-fix build (no `beforeInstant` bound applied inside listSurfacedPendingGateOps/
// listUnsurfacedPendingGateOps) and the two "LEFT UNTOUCHED" assertions below FAIL — the post-boot row gets
// swept too, exactly the defect this card fixes. =====
{
  const P = "pgo-boundary";
  const db = new Db(path.join(tmpHome, "boundary.db"));
  const host = new SpyHost({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());

  db.insertProject({ id: P, name: "PGO-BOUNDARY", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-mgr`, projectId: P, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
  const mgrId = `${P}-mgr1`, workerId = `${P}-wkr`;
  db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-mgr`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: tmpHome, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: null });

  const bootInstant = new Date(Date.parse(now) + 10_000).toISOString(); // the boot this sweep is bounded to
  const preBootAt = new Date(Date.parse(now) + 5_000).toISOString();    // minted BEFORE this boot — a genuine restart orphan
  const postBootAt = new Date(Date.parse(now) + 15_000).toISOString(); // minted AFTER this boot — still genuinely running, must be spared

  // (3d-1) the SURFACED sweep (section (3)'s own domain): one pre-boot row, one post-boot row, both
  // surfaced+pending.
  db.insertPendingGateOp({ opId: "surfaced-pre-boot", kind: "gate", key: `gate:${workerId}-pre`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: preBootAt, state: "pending", surfacedPending: true });
  db.insertPendingGateOp({ opId: "surfaced-post-boot", kind: "gate", key: `gate:${workerId}-post`, ownerSessionId: workerId, projectId: P, taskId: null, branch: null, startedAt: postBootAt, state: "pending", surfacedPending: true });

  const clearedSurfaced = sessions.reconcileOrphanedGateOps(bootInstant);
  check("(3d-1) reconcileOrphanedGateOps(bootInstant) sweeps ONLY the pre-boot row, not the post-boot one", clearedSurfaced === 1);
  const rowsAfterSurfaced = db.listPendingGateOps();
  check("(3d-1) the pre-boot row IS marked 'orphaned-by-restart'", rowsAfterSurfaced.find((r) => r.opId === "surfaced-pre-boot").state === "orphaned-by-restart");
  check("(3d-1) the post-boot row is LEFT UNTOUCHED — still state='pending' — a genuinely-running op minted THIS boot must never be mistaken for a restart orphan", rowsAfterSurfaced.find((r) => r.opId === "surfaced-post-boot").state === "pending");
  check("(3d-1) no nudge was pushed for the post-boot (still-running) row", !host.enqueueCalls.some((c) => c.text.includes("surfaced-post-boot")));
  check("(3d-1) a nudge WAS pushed for the genuinely pre-boot orphan", host.enqueueCalls.some((c) => c.text.includes("surfaced-pre-boot")));

  // (3d-2) the UNSURFACED sweep (section (3c)'s own domain): same shape, one pre-boot + one post-boot row,
  // both surfaced_pending=0 (the mergeBatch/deploy/early-crash-gate shape this sweep exists for).
  db.insertPendingGateOp({ opId: "unsurfaced-pre-boot", kind: "merge", key: `merge-batch:${mgrId}-pre`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: preBootAt, state: "pending", surfacedPending: false });
  db.insertPendingGateOp({ opId: "unsurfaced-post-boot", kind: "merge", key: `merge-batch:${mgrId}-post`, ownerSessionId: mgrId, projectId: P, taskId: null, branch: null, startedAt: postBootAt, state: "pending", surfacedPending: false });

  const clearedUnsurfaced = sessions.reconcileUnsurfacedPendingGateOps(bootInstant);
  check("(3d-2) reconcileUnsurfacedPendingGateOps(bootInstant) sweeps ONLY the pre-boot row, not the post-boot one", clearedUnsurfaced === 1);
  const rowsAfterUnsurfaced = db.listPendingGateOps();
  check("(3d-2) the pre-boot unsurfaced row IS marked 'orphaned-by-restart'", rowsAfterUnsurfaced.find((r) => r.opId === "unsurfaced-pre-boot").state === "orphaned-by-restart");
  check("(3d-2) the post-boot unsurfaced row is LEFT UNTOUCHED — still state='pending' — a genuinely-running mergeBatch/deploy op minted THIS boot must never be mistaken for a restart orphan", rowsAfterUnsurfaced.find((r) => r.opId === "unsurfaced-post-boot").state === "pending");

  db.close();
}

// ===== (4) END-TO-END via the REAL runWorkerGate: the row exists (state 'pending') while pending, and
// moves to state='settled' (never deleted) on normal settle =====
const worktrees = [];
try {
  const P = "pgo-e2e";
  const repo = path.join(os.tmpdir(), `loom-pgo-repo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(repo, { recursive: true });
  registerForCleanup(repo); // this file's finally block only rmSync's tmpHome, never this separate repo dir
  fs.writeFileSync(path.join(repo, "README.md"), "# pgo\n");
  execSync(`git init -q && git config user.email pgo@loom && git config user.name pgo`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
  const { worktreePath, branch } = await createWorktree(repo, P, "t1");
  worktrees.push([repo, worktreePath]);

  const db = new Db(path.join(tmpHome, "e2e.db"));
  const host = new SpyHost({
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onBusy(id, busy) { db.setBusy(id, busy); },
    onContextStats() {}, onRateLimited() {},
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); },
  });
  const sessions = new SessionService(db, host, new OrchestrationControl());

  db.insertProject({ id: P, name: "PGO-E2E", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: `node -e "setTimeout(()=>process.exit(0), 13000)"` } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "Dev", startupPrompt: "DEV", position: 0, profileId: null });
  const workerId = `${P}-wkr`;
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", worktreePath, branch });

  const first = await sessions.runWorkerGate(workerId);
  check("(4) degrades to pending past the sync-wait budget", first.settled === false);
  const opId = first.op.opId;

  const rowsWhilePending = db.listPendingGateOps();
  check("(4) a durable row exists WHILE the op is genuinely pending", rowsWhilePending.length === 1 && rowsWhilePending[0].opId === opId && rowsWhilePending[0].kind === "gate" && rowsWhilePending[0].ownerSessionId === workerId);
  check("(4) it carries projectId + surfacedPending=true + state='pending' while genuinely in flight", rowsWhilePending[0].projectId === P && rowsWhilePending[0].surfacedPending === true && rowsWhilePending[0].state === "pending");

  await waitUntil(() => host.enqueueCalls.some((c) => c.sessionId === workerId && /\[loom:gate-(done|failed)\]/.test(c.text)), 20_000);
  const rowsAfterSettle = db.listPendingGateOps();
  check("(4) the durable row STILL EXISTS once the op settles — never deleted", rowsAfterSettle.length === 1 && rowsAfterSettle[0].opId === opId);
  check("(4) it is marked state='settled' — positively distinguishable from a never-minted opId, not a hole", rowsAfterSettle[0].state === "settled");

  db.close();
} finally {
  for (const [repo, wt] of worktrees) { if (wt) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } } }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — pending_gate_ops is created on a table-less pre-existing DB AND correctly ALTERs an existing 7-column pre-e3e40167 table (backfilling state='pending', surfacedPending=true, projectId=null) — not just a fresh install; the full CRUD surface (insert/markSurfaced/settle/evictDeadOwner/markOrphaned/list/listSurfaced/findByOpIdOrPrefix, with session/project scoping) round-trips correctly and NEVER deletes a row on any terminal transition; reconcileOrphanedGateOps selects ONLY surfaced_pending+state='pending' rows (never a row that already settled, fast-path or otherwise) and marks them 'orphaned-by-restart' rather than deleting them; and the REAL runWorkerGate wiring writes a durable 'pending' row exactly while pending and moves it to 'settled' (never deletes it) on a normal settle, so the opId stays positively queryable long after PendingOpRegistry itself has forgotten it."
  + " reconcileUnsurfacedPendingGateOps (card 7239c712) marks a mergeBatch/deployOwnProject/early-crash-'gate'"
  + " row's surfaced_pending=0+state='pending' tombstone 'orphaned-by-restart' too, but pushes NO nudge at all"
  + " and leaves every surfaced_pending=1 row completely untouched — the two sweeps partition the table."
  + " (card d7f3416b) both sweeps now take a `beforeInstant` bound and correctly spare a row minted AFTER"
  + " it (still genuinely running, minted moments into THIS boot) while still sweeping a genuinely pre-boot"
  + " row — proven for both the surfaced and unsurfaced sweep."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
