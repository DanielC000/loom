import { requireHermeticEnv } from "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// IdleWatcher test (Asleep-at-the-Wheel idle-manager watchdog, Task 3). NO claude — the watcher takes
// an injected pty-slice, so the tick tests use a RECORDING STUB and drive tick() directly. Hermetic
// like context-watcher.mjs: each env gets its OWN temp .db, imports dist/* + @loom/shared, no daemon.
// Covers the FULL trigger predicate (fires iff every clause holds), every SILENT skip path
// (snoozed / suppressed / live-worker / human-paused / idleNudgeMinutes=0 / competing recycle nudge),
// the Task-4 escalate-once-at-cap path (emits ONE idle_escalated + flips policy suppressed; a second
// tick does not re-emit), recordIdleNudge increment, reset-on-activity → 'watching', AND the carried-
// over zod fix (orchestrationOverride now accepts the three idle keys; strictness otherwise intact).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

// Card 86c9bdbd: idle-watcher.ts now reads the daemon-global usage-limit signal (orchestration/
// usage-awareness.ts), which resolves its state-file path off LOOM_HOME at MODULE LOAD — so LOOM_HOME
// must be an isolated temp dir BEFORE dist is ever imported, or this file would silently read the real
// `~/.loom/tmp/claude-usage.json`. Dynamic imports (after useOwnLoomHome) replace the previous static
// ones for exactly this reason. Code Review f6ef98d2: every (24*) test below now drives the DEDICATED
// `isUsageLimited` seam (mirrors Scheduler/PollService/WakeService/EventTriggerService's own seam) via
// makeEnv's `isUsageLimited` override, so this file never calls recordClaudeRateLimit/clearClaudeRateLimit
// and never touches the real on-disk awareness record — EXCEPT the one deliberate end-to-end test of the
// DEFAULT wiring further down, which is why useOwnLoomHome + requireHermeticEnv() still guard this file.
useOwnLoomHome("idle-watcher-");
requireHermeticEnv(); // card 86c9bdbd: refuse to run if LOOM_HOME isn't isolated — see the (24e) end-to-end test
const { Db } = await import("../dist/db.js");
const { IdleWatcher } = await import("../dist/orchestration/idle-watcher.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { validateProjectConfigOverride, validateAgentProjectConfigOverride } = await import("../dist/mcp/platform.js");
const { recordClaudeRateLimit, clearClaudeRateLimit } = await import("../dist/orchestration/usage-awareness.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const NOW = new Date("2026-06-03T12:00:00.000Z");
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60_000).toISOString();

function makeEnv({ recycleRatio = 0.8, projectConfig = {}, isWorkerStranded = () => true, isUsageLimited = undefined } = {}) {
  const dbFile = path.join(os.tmpdir(), `loom-idle-w-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const db = new Db(dbFile);
  const projId = `ip-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = `it-${Math.random().toString(36).slice(2, 8)}`;
  const now = NOW.toISOString();
  db.insertProject({ id: projId, name: "Idle", repoPath: projId, vaultPath: projId, config: projectConfig, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "orchestrate", position: 0 });
  const alive = new Set();
  const enqueued = [];
  const pty = {
    isAlive: (id) => alive.has(id),
    enqueueStdin: (id, text) => { enqueued.push({ id, text }); return { delivered: true }; },
  };
  const control = new OrchestrationControl();
  // Recording stub for the idle-WORKER coverage (board card b9d479b0) — a unit-level double, NOT the real
  // SessionService.notifyManagerOfIdleWorker reconciliation (that integration is covered end-to-end in
  // idle-worker-watcher.mjs). Here we only assert the WATCHER's own gating (staleness/cadence/disable/pause).
  const idleWorkerNudges = [];
  const notifyIdleWorker = (id) => { idleWorkerNudges.push(id); };
  // CR blocker #2 fold-in: isWorkerStranded single-sources SessionService.isWorkerGenuinelyStranded for the
  // manager-loop message. Defaults to `true` (every live idle worker counts as stranded) so pre-existing
  // tests that don't care about this narrowing are unaffected; per-test overrides exercise the narrowing
  // itself (see (5d)/(5e) below) — the REAL predicate is exercised end-to-end in idle-worker-watcher.mjs.
  // isUsageLimited: card 86c9bdbd's injectable seam — omitted (undefined) ⇒ IdleWatcher falls back to the
  // real isLikelyNearClaudeUsageLimit, which reads this env's isolated LOOM_HOME (see useOwnLoomHome at
  // the top of this file), never the real one. Most tests omit it (same as every pre-existing test before
  // this seam existed); the (24*) usage-limit tests pass an explicit stub instead.
  const watcher = new IdleWatcher({ db, pty, control, recycleRatio, notifyIdleWorker, isWorkerStranded, isUsageLimited });
  return { dbFile, db, projId, agentId, alive, enqueued, control, watcher, idleWorkerNudges };
}

// Seed a manager. Defaults make it eligible to nudge (idle 60m, not busy, no ctx pressure, live).
function seedManager(e, id, { idleMin = 60, busy = false, model = null, ctx = null, live = true } = {}) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-" + id, title: null, cwd: e.projId,
    processState: live ? "live" : "exited", resumability: "resumable", busy,
    createdAt: minutesAgo(idleMin), lastActivity: minutesAgo(idleMin), lastError: null, role: "manager",
    ctxInputTokens: ctx, ctxTurns: ctx == null ? null : 1, model,
  });
  if (live) e.alive.add(id);
}
// Seed a platform (Lead) session — SAME shape as seedManager (card 98b3725c: IdleWatcher covers both
// via listLiveManagers + listLivePlatformSessions), just role:"platform". A Lead is never parented to
// (spawnSessionAsPlatform never sets parentSessionId), so db.listWorkers(id) is always [] for it — no
// seedWorker call ever targets a platform id in these tests, by design.
function seedPlatform(e, id, { idleMin = 60, busy = false, live = true } = {}) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-" + id, title: null, cwd: e.projId,
    processState: live ? "live" : "exited", resumability: "resumable", busy,
    createdAt: minutesAgo(idleMin), lastActivity: minutesAgo(idleMin), lastError: null, role: "platform",
  });
  if (live) e.alive.add(id);
}
function seedWorker(e, id, parentId, { live = true, busy = false, idleMin = 0 } = {}) {
  e.db.insertSession({
    id, projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-" + id, title: null, cwd: e.projId,
    processState: live ? "live" : "exited", resumability: "resumable", busy,
    createdAt: minutesAgo(idleMin), lastActivity: minutesAgo(idleMin), lastError: null, role: "worker", parentSessionId: parentId, taskId: "tk-" + id,
  });
  if (live) e.alive.add(id);
}
// The active-lane task a worker's idle-nudge pre-filter checks (tickIdleWorkers / notifyManagerOfIdleWorker
// both proxy "did it report" off the task's column). columnKey defaults to the board's active lane.
function seedWorkerTask(e, workerId, columnKey = "in_progress") {
  e.db.insertTask({ id: "tk-" + workerId, projectId: e.projId, title: "t-" + workerId, body: "", columnKey, position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
}
function seedTodo(e, n) {
  for (let i = 0; i < n; i++) {
    e.db.insertTask({ id: `tk-todo-${i}-${Math.random().toString(36).slice(2, 6)}`, projectId: e.projId,
      title: `t${i}`, body: "", columnKey: "todo", position: i, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  }
}
// Seed one card in an explicit column key (for the multi-lane actionable-count test).
function seedCard(e, columnKey) {
  e.db.insertTask({ id: `tk-${columnKey}-${Math.random().toString(36).slice(2, 6)}`, projectId: e.projId,
    title: columnKey, body: "", columnKey, position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
}
// Seed one card with an explicit title (for the owner-held/HOLD discount test) and optional `held`/
// `deferred` flags (deferred: card 77d33266 — the manager's own sequencing marker, discounted the
// same way as held).
// deferredReason is stamped whenever deferred:true (mirrors what the real tasks_update guard, card
// c90e9525, now REQUIRES for a manual deferral) — this helper is used throughout the file to test the
// PRE-EXISTING held/deferred discount mechanic, which is orthogonal to whether a reason is recorded; a
// deliberately UNDOCUMENTED (no-reason) deferral is exercised separately via seedDeferred, below, in
// the (1j) section that tests card c90e9525's own new behavior.
function seedTitled(e, columnKey, title, held = false, deferred = false) {
  e.db.insertTask({ id: `tk-${columnKey}-${Math.random().toString(36).slice(2, 6)}`, projectId: e.projId,
    title, body: "", columnKey, held, deferred, deferredReason: deferred ? "test-seeded deferral reason" : null,
    position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
}
// Seed a card with the full MANUAL-deferral field set (card c90e9525) — deferredReason/deferredAt/
// deferredStuck/deferredUntilTaskId all explicitly controllable, unlike seedTitled (which only ever
// carries held/deferred). Returns the inserted task's id.
function seedDeferred(e, columnKey, { title = "deferred card", held = false, deferredReason = null, deferredAt = null, deferredStuck = false, deferredUntilTaskId = null } = {}) {
  const id = `tk-${columnKey}-${Math.random().toString(36).slice(2, 6)}`;
  e.db.insertTask({ id, projectId: e.projId, title, body: "", columnKey, held, deferred: true,
    deferredReason, deferredAt, deferredStuck, deferredUntilTaskId, position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  return id;
}
// Seed a connected owner Request (question) on a task — the same taskId->questions linkage tasks_get's
// connected-requests summary / task_requests_list use. sessionId must be a live row (FK) — pass the
// manager's own id, mirroring how a manager's own question_ask call would be attributed.
function seedQuestion(e, sessionId, taskId, state = "pending") {
  const id = `q-${Math.random().toString(36).slice(2, 8)}`;
  e.db.insertQuestion({
    id, sessionId, projectId: e.projId, type: "decision", title: "a decision", body: "",
    options: null, recommendation: null, taskId,
    permissionAction: null, permissionScopeHint: null, permissionExpiresAt: null, credentialEnvVar: null,
    state, chosenOption: null, note: null, createdAt: NOW.toISOString(),
    answeredAt: state !== "pending" ? NOW.toISOString() : null, consumedAt: null,
  });
  return id;
}
function cleanup(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}

// ============================ (1) FIRES when the full predicate holds ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-idle");
  seedTodo(e, 7);
  e.watcher.tick(NOW);
  check("(1) idle manager (no workers / watching / unpaused / under cap) IS nudged", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-idle");
  check("(1) nudge text asks WHY + steers to idle_report", e.enqueued[0]?.text.includes("idle_report") && /why are you idle/i.test(e.enqueued[0]?.text));
  check("(1) nudge reports the actionable card count", e.enqueued[0]?.text.includes("7 actionable"));
  const s = e.db.getIdleNudgeState("mgr-idle");
  check("(1) recordIdleNudge incremented unanswered 0→1 + stamped last_idle_nudge_at", s?.unanswered === 1 && s?.lastIdleNudgeAt === NOW.toISOString());
  cleanup(e);
}

// ===== (1b) the nudge counts ALL actionable lanes (not just workReady), excluding terminal + review =====
// (Board Hold Model redesign: the `blocked` column / `humanHold` role is retired — there is no longer a
// column-based exclusion for it. A card on ANY non-terminal, non-review lane, including one literally
// keyed "blocked", counts as actionable unless it is explicitly `held` — see (1c) below for the
// held-based exclusion. The REVIEW lane IS a column-based exclusion, role-resolved — see (1f) below.)
{
  const e = makeEnv();
  seedManager(e, "mgr-multilane");
  // Default board: actionable = every lane EXCEPT done (terminal) and review (awaiting merge review).
  seedCard(e, "inbox");        // intake      → actionable
  seedCard(e, "backlog");      // defaultLanding → actionable
  seedCard(e, "todo");         // workReady   → actionable
  seedCard(e, "in_progress");  // active      → actionable
  seedCard(e, "review");       // review      → EXCLUDED (not dispatchable — awaiting merge review)
  seedCard(e, "waiting");      // parked      → actionable
  seedCard(e, "done");         // terminal    → EXCLUDED
  e.watcher.tick(NOW);
  check("(1b) counts actionable lanes (5), excluding the done lane AND the review lane",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("5 actionable"));
  cleanup(e);
}

// ===== (1c) owner-gated cards are DISCOUNTED from the actionable count off the STRUCTURED `held` flag =====
// (card 788274a9 — the discount now keys SOLELY off Task.held, NOT an uppercase HOLD/CONFIRM title regex.)
// A held=true card as the SOLE open card → NO nudge (the manager can't action or clear it; `held` is the
// sole owner brake — Board Hold Model). A genuinely-actionable card still nudges.
{
  const e = makeEnv();
  seedManager(e, "mgr-held-only");
  seedTitled(e, "todo", "big owner decision parked here", true); // held=true
  e.watcher.tick(NOW);
  check("(1c) a held=true card as the sole todo → NO idle nudge (discounted, not a deadlock-nag)", e.enqueued.length === 0);
  cleanup(e);
}
{
  // FALSE-POSITIVE GONE: a real, actionable card whose title merely CONTAINS uppercase HOLD/CONFIRM but is
  // held=false IS counted + nudges (the old OWNER_HELD_TITLE_RE would have wrongly discounted it).
  const e = makeEnv();
  seedManager(e, "mgr-confirm-titled");
  seedTitled(e, "todo", "fix(pty): wire run-role — CONFIRM run-role intent first", false); // held=false
  e.watcher.tick(NOW);
  check("(1c) a CONFIRM/HOLD-TITLED but held=false card IS counted + nudges (title false-positive gone)",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-confirm-titled" && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}
{
  // A genuinely-actionable card alongside a held one → STILL nudges, and the count EXCLUDES the held card.
  const e = makeEnv();
  seedManager(e, "mgr-mixed");
  seedTitled(e, "todo", "big decision", true);              // held=true → discounted
  seedTitled(e, "todo", "fix(web): real actionable task", false); // held=false → counted
  e.watcher.tick(NOW);
  check("(1c) a held + a genuine card → STILL nudged (genuine work exists)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-mixed");
  check("(1c) the reported actionable count EXCLUDES the held card (1, not 2)", e.enqueued[0]?.text.includes("1 actionable"));
  cleanup(e);
}
{
  // A genuine held=false card DOES nudge (the third DoD direction, explicit).
  const e = makeEnv();
  seedManager(e, "mgr-genuine-todo");
  seedTitled(e, "todo", "fix(web): ordinary actionable card", false);
  e.watcher.tick(NOW);
  check("(1c) a genuine held=false card DOES nudge", e.enqueued.length === 1 && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}
{
  // A truly EMPTY board (no held cards either) still nudges — the manager should idle_report 'done'.
  const e = makeEnv();
  seedManager(e, "mgr-empty-board");
  e.watcher.tick(NOW);
  check("(1c) an empty board (0 cards, none held) STILL nudges (report 'done' path unchanged)", e.enqueued.length === 1 && e.enqueued[0].text.includes("0 actionable"));
  cleanup(e);
}

// ===== (1e) manager-set `deferred` cards are DISCOUNTED from the actionable count, same as `held` =====
// (card 77d33266 — deferred is the MANAGER's own sequencing marker, orthogonal to the owner's `held`
// brake: it must never block worker_spawn, but IS excluded from the idle nag count exactly like held.)
{
  // A deferred=true card as the SOLE open card → NO nudge, same treatment as a held-only card.
  const e = makeEnv();
  seedManager(e, "mgr-deferred-only");
  seedTitled(e, "todo", "manager is sequencing this behind other work", false, true); // deferred=true
  e.watcher.tick(NOW);
  check("(1e) a deferred=true card as the sole todo → NO idle nudge (discounted like held)", e.enqueued.length === 0);
  cleanup(e);
}
{
  // A genuinely-actionable card alongside a deferred one → STILL nudges, and the count EXCLUDES the deferred card.
  const e = makeEnv();
  seedManager(e, "mgr-deferred-mixed");
  seedTitled(e, "todo", "sequenced behind other work", false, true);          // deferred=true → discounted
  seedTitled(e, "todo", "fix(web): real actionable task", false, false);      // neither → counted
  e.watcher.tick(NOW);
  check("(1e) a deferred + a genuine card → STILL nudged (genuine work exists)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-deferred-mixed");
  check("(1e) the reported actionable count EXCLUDES the deferred card (1, not 2)", e.enqueued[0]?.text.includes("1 actionable"));
  cleanup(e);
}
{
  // held + deferred are BOTH independently discounted — a card carrying only one of the two flags is
  // still excluded, and a board with one held-only + one deferred-only card (both discounted) nudges 0.
  const e = makeEnv();
  seedManager(e, "mgr-held-and-deferred");
  seedTitled(e, "todo", "owner-held card", true, false);      // held=true, deferred=false → discounted
  seedTitled(e, "todo", "manager-deferred card", false, true); // held=false, deferred=true → discounted
  e.watcher.tick(NOW);
  check("(1e) a held-only card AND a deferred-only card together → NO nudge (both discounted independently)", e.enqueued.length === 0);
  cleanup(e);
}

// ===== (1d) one-time held backfill seeds the flag from legacy HOLD/CONFIRM titles (card 788274a9) =====
// The transitional path: cards intentionally parked by the OLD title heuristic must keep their discount
// once the flag is authoritative. backfillHeldFromTitlesOnce seeds held=true on matching-titled cards,
// leaves non-matching cards held=false, and is one-shot (a second call is a no-op).
{
  const e = makeEnv();
  seedTitled(e, "todo", "[HOLD — owner go required] big decision");          // matches → seeded held
  seedTitled(e, "todo", "fix(pty): … — CONFIRM run-role intent first");      // matches → seeded held
  seedTitled(e, "todo", "fix(web): ordinary actionable card");               // no match → stays held=false
  seedTitled(e, "todo", "lowercase confirm/hold prose should not match");    // lowercase → no match
  const tasks = () => e.db.listTasks(e.projId);
  check("(1d) precondition: all four cards start held=false", tasks().every((t) => t.held === false));
  const n = e.db.backfillHeldFromTitlesOnce();
  check("(1d) backfill flips exactly the 2 uppercase HOLD/CONFIRM-titled cards", n === 2);
  const heldTitles = tasks().filter((t) => t.held).map((t) => t.title);
  check("(1d) the HOLD-titled card is now held", heldTitles.some((t) => t.includes("[HOLD")));
  check("(1d) the CONFIRM-titled card is now held", heldTitles.some((t) => t.includes("CONFIRM")));
  check("(1d) the ordinary + lowercase cards stay held=false", tasks().filter((t) => !t.held).length === 2);
  // One-shot: a second invocation is a clean no-op (returns 0, flips nothing more).
  check("(1d) a second backfill is a no-op (one-shot marker)", e.db.backfillHeldFromTitlesOnce() === 0);
  cleanup(e);
}

// ===== (1f) REVIEW-lane cards are DISCOUNTED from the actionable TALLY (role-resolved), but a review =====
// ===== card still keeps the nudge ALIVE — merging IS manager-actionable work, unlike held/deferred =====
// (idle-watcher overcount fix): a card sitting in the review lane is awaiting the manager's OWN merge
// review, so it's excluded from the dispatch-facing "N actionable" count (it isn't NEW work to spawn a
// worker onto). But unlike held/deferred/pending-request (genuinely nothing the manager itself can do),
// a review-lane card IS the manager's own next step — so its presence must NOT be treated as "nothing to
// action" and silence the nudge entirely (that would regress the existing done-worker → review-lane →
// idle-nudge coverage: a manager that forgot to merge a shipped worker must still get nagged). Identified
// via columnKeyForRole(cols, "review"), never a hardcoded "review" key, so a project with renamed/
// reordered columns still identifies the right lane.
{
  const e = makeEnv();
  seedManager(e, "mgr-review-only");
  seedCard(e, "review"); // sole open card, sitting in review
  e.watcher.tick(NOW);
  check("(1f) a review-lane card as the sole open card → STILL nudged (go merge it)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-review-only");
  check("(1f) the reported actionable count EXCLUDES the review card (0, not 1 — it's not new dispatch work)",
    e.enqueued[0]?.text.includes("0 actionable"));
  cleanup(e);
}
{
  // A genuinely-actionable card alongside a review-lane one → STILL nudges; the count EXCLUDES the review card.
  const e = makeEnv();
  seedManager(e, "mgr-review-mixed");
  seedCard(e, "review");                                           // discounted from the tally
  seedTitled(e, "todo", "fix(web): real actionable task", false);  // counted
  e.watcher.tick(NOW);
  check("(1f) a review + a genuine card → STILL nudged (genuine work exists)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-review-mixed");
  check("(1f) the reported actionable count EXCLUDES the review card (1, not 2)", e.enqueued[0]?.text.includes("1 actionable"));
  cleanup(e);
}
{
  // A project with a CUSTOM review-role column key (not the literal "review" string) is still identified
  // correctly — proves the identification is role-based, not a hardcoded key.
  const e = makeEnv({ projectConfig: { kanbanColumns: [
    { key: "backlog", label: "Backlog", role: "defaultLanding" },
    { key: "doing", label: "Doing", role: "active" },
    { key: "awaiting_merge", label: "Awaiting Merge", role: "review" },
    { key: "shipped", label: "Shipped", role: "terminal" },
  ] } });
  seedManager(e, "mgr-custom-review");
  seedCard(e, "awaiting_merge"); // sole open card, custom-keyed review lane
  e.watcher.tick(NOW);
  check("(1f) a CUSTOM-keyed review-role column is STILL nudged (role-resolved, not hardcoded)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-custom-review");
  check("(1f) and its tally still excludes that custom-keyed review card (0 actionable)", e.enqueued[0]?.text.includes("0 actionable"));
  cleanup(e);
}

// ===== (1g) cards with a PENDING connected owner Request are DISCOUNTED; ANSWERED ones are NOT =====
// (idle-watcher overcount fix): a card gated on an unanswered owner Request is blocked on the owner, not
// dispatchable by the manager. Reuses the same taskId→questions linkage tasks_get's connected-requests
// summary / task_requests_list use (db.listQuestionsForTask) — a card whose request is already
// answered/consumed is NOT discounted (it's actionable again).
{
  const e = makeEnv();
  seedManager(e, "mgr-pending-request");
  seedCard(e, "todo");
  const task = e.db.listTasks(e.projId)[0];
  seedQuestion(e, "mgr-pending-request", task.id, "pending");
  e.watcher.tick(NOW);
  check("(1g) a card with a PENDING connected owner Request as the sole open card → NO idle nudge (blocked on owner)", e.enqueued.length === 0);
  cleanup(e);
}
{
  const e = makeEnv();
  seedManager(e, "mgr-answered-request");
  seedCard(e, "todo");
  const task = e.db.listTasks(e.projId)[0];
  seedQuestion(e, "mgr-answered-request", task.id, "answered");
  e.watcher.tick(NOW);
  check("(1g) a card whose connected Request is ALREADY ANSWERED is NOT discounted (actionable again)",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}
{
  // Mixed: a pending-request card + a genuine card → still nudges, count excludes only the gated one.
  // The Request is filed by a role-LESS session under an UNRELATED agent lineage (not "mgr-pending-mixed"
  // itself, and not a manager `listLiveManagers` would even consider — mirrors the (10)-area "plain-idle"
  // pattern above) so this isolates the per-card discount from BOTH the (a) session-scoping and (c)
  // no-other-actionable-work axes of the session-level own-Request suppression (card cb56cf80, narrowed
  // by card 8e87f3b5) — a role:"manager" asker sharing this test's actionable card would now (correctly,
  // per the 8e87f3b5 fix) itself get idle-nudged too, confounding this test's card-count assertion, which
  // is about the PER-CARD discount alone.
  const e = makeEnv();
  seedManager(e, "mgr-pending-mixed");
  seedCard(e, "todo");
  const pendingTask = e.db.listTasks(e.projId)[0];
  const askerAgentId = `it-${Math.random().toString(36).slice(2, 8)}`;
  e.db.insertAgent({ id: askerAgentId, projectId: e.projId, name: "asker", startupPrompt: "orchestrate", position: 1 });
  e.db.insertSession({
    id: "mgr-pending-mixed-asker", projectId: e.projId, agentId: askerAgentId, engineSessionId: "eng-asker", title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(60), lastActivity: minutesAgo(60), lastError: null, role: null,
    ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add("mgr-pending-mixed-asker");
  seedQuestion(e, "mgr-pending-mixed-asker", pendingTask.id, "pending");
  seedTitled(e, "todo", "fix(web): real actionable task", false);
  e.watcher.tick(NOW);
  check("(1g) a pending-request card + a genuine card → STILL nudged, count excludes only the gated one",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-pending-mixed" && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}

// ===== (1h) a column flagged excludeFromIdleWatchdog (a genuine dead-end/parking lane, e.g. "Dropped") =====
// ===== is DISCOUNTED from the actionable count, same treatment as held/deferred/review (card ab30768a) =====
const DROPPED_BOARD = {
  kanbanColumns: [
    { key: "backlog", label: "Backlog", role: "defaultLanding" },
    { key: "todo", label: "Todo", role: "workReady" },
    { key: "doing", label: "Doing", role: "active" },
    { key: "review", label: "Review", role: "review" },
    { key: "dropped", label: "Dropped", excludeFromIdleWatchdog: true },
    { key: "done", label: "Done", role: "terminal" },
  ],
};
{
  const e = makeEnv({ projectConfig: DROPPED_BOARD });
  seedManager(e, "mgr-dropped-only");
  seedCard(e, "dropped"); // sole open card, sitting in the flagged parking lane
  e.watcher.tick(NOW);
  check("(1h) a card in an excludeFromIdleWatchdog column as the sole open card → NO idle nudge (discounted)", e.enqueued.length === 0);
  cleanup(e);
}
{
  // A genuinely-actionable card alongside a dropped-lane one → STILL nudges; count EXCLUDES the dropped card.
  const e = makeEnv({ projectConfig: DROPPED_BOARD });
  seedManager(e, "mgr-dropped-mixed");
  seedCard(e, "dropped");                                          // discounted (flagged column)
  seedTitled(e, "todo", "fix(web): real actionable task", false);  // counted
  e.watcher.tick(NOW);
  check("(1h) a dropped-lane card + a genuine card → STILL nudged (genuine work exists)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-dropped-mixed");
  check("(1h) the reported actionable count EXCLUDES the dropped-lane card (1, not 2)", e.enqueued[0]?.text.includes("1 actionable"));
  cleanup(e);
}
{
  // Regression pin: the SAME board shape but WITHOUT the flag on that column → the card IS counted
  // (byte-identical to today — absent/false must not change behavior).
  const UNFLAGGED_BOARD = { kanbanColumns: DROPPED_BOARD.kanbanColumns.map((c) => {
    const { excludeFromIdleWatchdog, ...rest } = c;
    return rest;
  }) };
  const e = makeEnv({ projectConfig: UNFLAGGED_BOARD });
  seedManager(e, "mgr-unflagged");
  seedCard(e, "dropped"); // same column key, but NOT flagged this time
  e.watcher.tick(NOW);
  check("(1h) regression: the SAME column WITHOUT the flag → the card IS counted (unchanged)",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-unflagged" && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}

// ===== (1i) the nudge NAMES each actionable card (id + title + held/deferred flags), not just the count =====
// (card 40deea6f — the watcher already computes openCards to COUNT them; surface the same set so a
// manager never has to burn several tasks_get calls hunting which card "N actionable" meant.)
{
  const e = makeEnv();
  seedManager(e, "mgr-named");
  seedTitled(e, "todo", "fix(web): real actionable task", false, false);
  e.watcher.tick(NOW);
  const text = e.enqueued[0]?.text ?? "";
  check("(1i) fires with the one actionable card", e.enqueued.length === 1 && text.includes("1 actionable"));
  check("(1i) the nudge names the card's id (8-char prefix)", text.includes(e.db.listTasks(e.projId)[0].id.slice(0, 8)));
  check("(1i) the nudge names the card's title", text.includes("fix(web): real actionable task"));
  check("(1i) the nudge states its held/deferred flags as false", text.includes("held:false") && text.includes("deferred:false"));
  cleanup(e);
}
{
  // Multiple actionable cards → each is named, not just the last/first one.
  const e = makeEnv();
  seedManager(e, "mgr-named-multi");
  seedTitled(e, "todo", "fix(daemon): alpha task", false, false);
  seedTitled(e, "todo", "fix(web): beta task", false, false);
  e.watcher.tick(NOW);
  const text = e.enqueued[0]?.text ?? "";
  check("(1i) fires with both actionable cards", e.enqueued.length === 1 && text.includes("2 actionable"));
  check("(1i) both titles are named in the nudge", text.includes("fix(daemon): alpha task") && text.includes("fix(web): beta task"));
  cleanup(e);
}
{
  // A held card stays EXCLUDED from the named list too (not just the count) — only genuinely-actionable
  // cards are named alongside a held one.
  const e = makeEnv();
  seedManager(e, "mgr-named-held-mixed");
  seedTitled(e, "todo", "owner-held decision", true, false);          // held → discounted + NOT named
  seedTitled(e, "todo", "fix(web): genuine actionable task", false);  // counted + named
  e.watcher.tick(NOW);
  const text = e.enqueued[0]?.text ?? "";
  check("(1i) the held card's title is NOT named", !text.includes("owner-held decision"));
  check("(1i) the genuine card's title IS named", text.includes("fix(web): genuine actionable task"));
  cleanup(e);
}

// ===== (1j) card c90e9525 — an UNDOCUMENTED manual deferral (deferred:true, no deferredUntilTaskId, no =====
// ===== deferredReason — the legacy/pre-guard shape) is surfaced, low-key, bundled into the SAME nudge; =====
// ===== a DOCUMENTED one (has a reason) stays fully quiet, exactly like today, however old it is. =====
{
  // POSITIVE: an undocumented manual deferral as the SOLE open card breaks the "everything discounted"
  // silent-skip and DOES fire a nudge naming it — proving the quiet-forever defect this card fixes.
  const e = makeEnv();
  seedManager(e, "mgr-undoc-deferred");
  const id = seedDeferred(e, "todo", { title: "an old parked epic", deferredReason: null });
  e.watcher.tick(NOW);
  check("(1j) an undocumented manual deferral as the sole card DOES fire a nudge (not swallowed forever)",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-undoc-deferred");
  const text = e.enqueued[0]?.text ?? "";
  check("(1j) the nudge mentions the undocumented-deferral count", /1 manually-deferred card/.test(text));
  check("(1j) the nudge names the specific card's id", text.includes(id.slice(0, 8)));
  check("(1j) the nudge points at HOW to silence it permanently (tasks_update deferredReason)", text.includes("deferredReason"));
  check("(1j) the nudge does NOT report it as actionable work (0 actionable)", text.includes("0 actionable"));
  cleanup(e);
}
{
  // NEGATIVE CONTROL — a DOCUMENTED manual deferral (a real reason recorded) as the sole open card stays
  // FULLY QUIET — no nudge at all, exactly the pre-existing behavior. Age is irrelevant (deferredAt here
  // is far in the past) — a recorded reason is what silences this, never a date threshold (the card's own
  // §WHAT THE DEFECT ACTUALLY IS: age alone cannot tell a legitimately long-parked epic from a forgotten
  // one).
  const e = makeEnv();
  seedManager(e, "mgr-documented-deferred");
  seedDeferred(e, "todo", { title: "owner-gated, upstream release wait", deferredReason: "waiting on upstream v2 release", deferredAt: minutesAgo(60 * 24 * 400) });
  e.watcher.tick(NOW);
  check("(1j) a DOCUMENTED manual deferral (has a reason), however old, → NO nudge at all", e.enqueued.length === 0);
  cleanup(e);
}
{
  // NEGATIVE CONTROL — held:true wins independently: an undocumented deferral that's ALSO held stays quiet.
  const e = makeEnv();
  seedManager(e, "mgr-undoc-held");
  seedDeferred(e, "todo", { title: "held AND undocumented-deferred", held: true, deferredReason: null });
  e.watcher.tick(NOW);
  check("(1j) held:true silences an undocumented deferral too (held is an independent full discount)", e.enqueued.length === 0);
  cleanup(e);
}
{
  // NEGATIVE CONTROL — a review-column card that's also an undocumented manual deferral: the nudge fires
  // (review-lane cards always keep the nudge alive — see (1f)), but the SUFFIX must not mention it — the
  // review-lane discount applies to this new axis too, independently of why the nudge itself fired.
  const e = makeEnv();
  seedManager(e, "mgr-undoc-review");
  seedDeferred(e, "review", { title: "in review AND undocumented-deferred", deferredReason: null });
  e.watcher.tick(NOW);
  check("(1j) a review-lane card still keeps the nudge alive (go merge it)", e.enqueued.length === 1);
  const text = e.enqueued[0]?.text ?? "";
  check("(1j) but a review-lane undocumented deferral is NOT named in the deferral suffix", !/manually-deferred card/.test(text));
  cleanup(e);
}
{
  // NEGATIVE CONTROL — an excludeFromIdleWatchdog-lane card that's also an undocumented manual deferral,
  // as the sole open card → fully quiet (the lane already fully discounts it; nothing else to nudge for).
  const e = makeEnv({ projectConfig: DROPPED_BOARD });
  seedManager(e, "mgr-undoc-dropped");
  seedDeferred(e, "dropped", { title: "dropped AND undocumented-deferred", deferredReason: null });
  e.watcher.tick(NOW);
  check("(1j) an excludeFromIdleWatchdog-lane undocumented deferral, sole card → NO nudge", e.enqueued.length === 0);
  cleanup(e);
}
{
  // NEGATIVE CONTROL — a card with a PENDING connected owner Request that's also an undocumented manual
  // deferral, as the sole open card → fully quiet (blocked on the owner, same as any other pending-request card).
  const e = makeEnv();
  seedManager(e, "mgr-undoc-pending");
  const id = seedDeferred(e, "todo", { title: "pending-request AND undocumented-deferred", deferredReason: null });
  seedQuestion(e, "mgr-undoc-pending", id, "pending");
  e.watcher.tick(NOW);
  check("(1j) a pending-Request undocumented deferral, sole card → NO nudge", e.enqueued.length === 0);
  cleanup(e);
}
{
  // A route-(a) STUCK deferral (deferredStuck:true, no reason — reason is only meaningful for the manual
  // route) is NOT double-reported through the new "undocumented" suffix — it's already fully actionable
  // (counted + named) through the EXISTING deferredStuck→openCards path (card 93669813), so it must not
  // ALSO appear in the low-key deferral suffix (that would report the same card through two channels).
  const e = makeEnv();
  seedManager(e, "mgr-stuck-not-double-reported");
  const id = seedDeferred(e, "todo", { title: "stuck route-a deferral", deferredUntilTaskId: "00000000-0000-0000-0000-000000000000", deferredStuck: true, deferredReason: null });
  e.watcher.tick(NOW);
  check("(1j) a STUCK deferral is counted as actionable (openCards), not via the undocumented suffix",
    e.enqueued.length === 1 && e.enqueued[0].text.includes("1 actionable") && e.enqueued[0].text.includes(id.slice(0, 8)));
  check("(1j) it is NOT ALSO named in the low-key deferral suffix (no double-report)", !/manually-deferred card/.test(e.enqueued[0].text));
  cleanup(e);
}
{
  // MIXED — a genuine actionable card + an undocumented deferral together: the nudge fires (it would have
  // anyway for the actionable card), and the suffix still correctly names the undocumented deferral.
  const e = makeEnv();
  seedManager(e, "mgr-undoc-mixed");
  seedTitled(e, "todo", "fix(web): real actionable task", false, false);
  const id = seedDeferred(e, "todo", { title: "an old parked epic", deferredReason: null });
  e.watcher.tick(NOW);
  const text = e.enqueued[0]?.text ?? "";
  check("(1j) mixed: nudges for the genuine actionable card", e.enqueued.length === 1 && text.includes("1 actionable"));
  check("(1j) mixed: the undocumented deferral is STILL flagged in the suffix", /1 manually-deferred card/.test(text) && text.includes(id.slice(0, 8)));
  cleanup(e);
}

// ============================ (2) SILENT — not idle long enough ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-fresh", { idleMin: 10 }); // < 45 default
  e.watcher.tick(NOW);
  check("(2) manager idle only 10m (< 45) is NOT nudged", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (3) SILENT — busy ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-busy", { busy: true });
  e.watcher.tick(NOW);
  check("(3) busy (mid-turn) manager is NOT nudged", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (4) SILENT — snoozed / suppressed ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-snoozed");
  seedManager(e, "mgr-suppressed");
  e.db.setIdleNudgePolicy("mgr-snoozed", "snoozed", minutesAgo(-30)); // snooze until 30m in the FUTURE
  e.db.setIdleNudgePolicy("mgr-suppressed", "suppressed");
  e.watcher.tick(NOW);
  check("(4) snoozed manager is NOT nudged", !e.enqueued.some((x) => x.id === "mgr-snoozed"));
  check("(4) suppressed manager is NOT nudged", !e.enqueued.some((x) => x.id === "mgr-suppressed"));
  cleanup(e);
}
// Timed snooze EXPIRY: a 'snoozed' manager whose snooze_until is in the PAST is re-armed and nudged.
{
  const e = makeEnv();
  seedManager(e, "mgr-snooze-elapsed");
  e.db.setIdleNudgePolicy("mgr-snooze-elapsed", "snoozed", minutesAgo(5)); // snooze elapsed 5m ago
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-snooze-elapsed");
  check("(4b) elapsed snooze → re-armed to 'watching' (snooze cleared)", s?.policy === "watching" && s?.snoozeUntil === null);
  check("(4b) elapsed-snooze manager IS nudged this tick", e.enqueued.some((x) => x.id === "mgr-snooze-elapsed"));
  cleanup(e);
}
// 'suppressed' does NOT timed-expire: a past snooze_until must NOT re-arm or nudge it (sticky till Task 4).
{
  const e = makeEnv();
  seedManager(e, "mgr-suppressed-past");
  e.db.setIdleNudgePolicy("mgr-suppressed-past", "suppressed", minutesAgo(5)); // past ts, but suppressed
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-suppressed-past");
  check("(4c) suppressed manager with a PAST snooze_until stays 'suppressed' (never timed-expires)", s?.policy === "suppressed");
  check("(4c) suppressed manager is NOT nudged", !e.enqueued.some((x) => x.id === "mgr-suppressed-past"));
  cleanup(e);
}

// ============================ (5) SILENT — has a live BUSY worker ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-with-worker");
  seedWorker(e, "wkr-live", "mgr-with-worker", { live: true, busy: true });
  e.watcher.tick(NOW);
  check("(5) manager WITH a live BUSY worker is NOT nudged (legitimately waiting)", e.enqueued.length === 0);
  cleanup(e);
}
// ...but an EXITED worker doesn't shield it.
{
  const e = makeEnv();
  seedManager(e, "mgr-dead-worker");
  seedWorker(e, "wkr-dead", "mgr-dead-worker", { live: false });
  e.watcher.tick(NOW);
  check("(5b) manager whose only worker EXITED is nudged (no live workers)", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-dead-worker");
  cleanup(e);
}
// ============ (5c) board card b9d479b0 — a live IDLE worker no longer shields the manager ============
// The two-path asymmetry this card fixes: an idle (busy=false), unreported live worker used to silence
// the manager's OWN idle nudge (it looked "legitimately waiting"), even though nobody else was watching
// that worker either — a silent deadlock. Now the manager is still nudged, and — since it genuinely does
// have a live worker — the message must say so (not falsely claim "no live workers", the exact
// misleading shape board card 99efaab3 flags).
{
  const e = makeEnv();
  seedManager(e, "mgr-idle-stale-worker");
  seedWorker(e, "wkr-idle-stale", "mgr-idle-stale-worker", { live: true, busy: false });
  e.watcher.tick(NOW);
  check("(5c) manager WITH only an IDLE live worker IS still nudged (nobody else is watching it)",
    e.enqueued.some((x) => x.id === "mgr-idle-stale-worker"));
  const msg = e.enqueued.find((x) => x.id === "mgr-idle-stale-worker")?.text ?? "";
  check("(5c) the nudge says its live worker(s) are ALSO idle — does NOT falsely claim 'no live workers'",
    /live worker\(s\) are ALSO idle/.test(msg) && !/no live workers/.test(msg));
  cleanup(e);
}
// ======== (5d) CR blocker #2 — a live but NON-stranded worker draws NO "unreported" claim ========
// A live idle worker that's rate-limited / already reported / parked-ack is NOT stranded — the manager
// still gets its OWN idle nudge (genuine open cards exist), but the message must not allege "unreported —
// nobody else watches this" (board card 99efaab3's exact false-alarm shape) NOR falsely say "no live
// workers" (it has one, just not a stranded one).
{
  const e = makeEnv({ isWorkerStranded: () => false });
  seedManager(e, "mgr-not-stranded");
  seedWorker(e, "wkr-not-stranded", "mgr-not-stranded", { live: true, busy: false });
  seedTodo(e, 1); // a genuine open card → nudged regardless of the worker's stranded-ness
  e.watcher.tick(NOW);
  const msg = e.enqueued.find((x) => x.id === "mgr-not-stranded")?.text ?? "";
  check("(5d) manager IS still nudged (genuine open card)", msg.length > 0);
  check("(5d) the message does NOT claim the worker is 'unreported'/'nobody else watches'", !/unreported/.test(msg) && !/nobody else watches/.test(msg));
  check("(5d) the message does NOT falsely claim 'no live workers' either (it has one, just not stranded)", !/no live workers/.test(msg));
  cleanup(e);
}
// ======== (5e) CR blocker #2 — a live NON-stranded worker does NOT bypass the held/deferred skip ========
// board card b9d479b0's held/deferred-skip bypass exists ONLY because a stranded worker is independently
// actionable. A live worker that ISN'T stranded gives the manager nothing new to act on, so an
// all-held/deferred board (0 genuinely-actionable cards) must still skip silently, exactly as it would
// with no live worker at all.
{
  const e = makeEnv({ isWorkerStranded: () => false });
  seedManager(e, "mgr-not-stranded-held-board");
  seedWorker(e, "wkr-not-stranded-2", "mgr-not-stranded-held-board", { live: true, busy: false });
  seedTitled(e, "todo", "a held-only card", true, false); // held=true → 0 genuinely-actionable cards
  e.watcher.tick(NOW);
  check("(5e) a live NON-stranded worker does NOT bypass the all-held/deferred skip", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (6) SILENT — human-paused (global or own scope) ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-paused-self");
  seedManager(e, "mgr-paused-global");
  e.control.pause("mgr-paused-self");
  e.watcher.tick(NOW);
  check("(6) own-scope-paused manager is NOT nudged", !e.enqueued.some((x) => x.id === "mgr-paused-self"));
  check("(6) sibling (unpaused) manager still nudged", e.enqueued.some((x) => x.id === "mgr-paused-global"));
  // now pause globally → nobody nudged
  const e2 = makeEnv();
  seedManager(e2, "mgr-g1"); seedManager(e2, "mgr-g2");
  e2.control.pause("global");
  e2.watcher.tick(NOW);
  check("(6) global pause silences ALL managers", e2.enqueued.length === 0);
  cleanup(e); cleanup(e2);
}

// ============================ (7) ESCALATE ONCE — unanswered ≥ cap (Task 4) ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-capped");
  // two unanswered nudges stamped in the PAST (so the re-nudge cadence wouldn't itself block) → at cap (2).
  e.db.recordIdleNudge("mgr-capped", minutesAgo(120));
  e.db.recordIdleNudge("mgr-capped", minutesAgo(60));
  check("(7) precondition: unanswered === maxUnansweredNudges (2)", e.db.getIdleNudgeState("mgr-capped")?.unanswered === 2);
  const escalations = () => e.db.listEvents("mgr-capped").filter((ev) => ev.kind === "idle_escalated");
  e.watcher.tick(NOW);
  check("(7) at/over the cap → does NOT enqueue another nudge (the event is the signal, not a nudge)", e.enqueued.length === 0);
  const esc = escalations();
  check("(7) at/over the cap → emits exactly ONE idle_escalated event", esc.length === 1);
  check("(7) idle_escalated detail carries reason=unanswered_cap + the unanswered count", esc[0]?.detail?.reason === "unanswered_cap" && esc[0]?.detail?.unanswered === 2);
  check("(7) escalation flips policy to 'suppressed' (stops nudging + gates re-emit)", e.db.getIdleNudgeState("mgr-capped")?.policy === "suppressed");
  // A SECOND tick must NOT re-emit (suppressed → policy gate skips it; escalate exactly once).
  e.watcher.tick(NOW);
  check("(7) a second tick does NOT re-emit idle_escalated (escalate exactly once)", escalations().length === 1);
  check("(7) a second tick still enqueues no nudge", e.enqueued.length === 0);
  cleanup(e);
}
// Escalation passes the SAME predicate a nudge does: a capped manager that is human-paused is NOT
// escalated (the human already owns it) — no idle_escalated event, policy stays 'watching'.
{
  const e = makeEnv();
  seedManager(e, "mgr-capped-paused");
  e.db.recordIdleNudge("mgr-capped-paused", minutesAgo(120));
  e.db.recordIdleNudge("mgr-capped-paused", minutesAgo(60)); // at cap (2)
  e.control.pause("mgr-capped-paused");
  e.watcher.tick(NOW);
  check("(7b) capped + human-paused → NOT escalated (no idle_escalated event)", e.db.listEvents("mgr-capped-paused").filter((ev) => ev.kind === "idle_escalated").length === 0);
  check("(7b) capped + human-paused → policy unchanged ('watching')", e.db.getIdleNudgeState("mgr-capped-paused")?.policy === "watching");
  cleanup(e);
}
// ...and a capped manager with a LIVE BUSY worker is NOT escalated (legitimately waiting on the worker).
{
  const e = makeEnv();
  seedManager(e, "mgr-capped-worker");
  seedWorker(e, "wkr-live-2", "mgr-capped-worker", { live: true, busy: true });
  e.db.recordIdleNudge("mgr-capped-worker", minutesAgo(120));
  e.db.recordIdleNudge("mgr-capped-worker", minutesAgo(60)); // at cap (2)
  e.watcher.tick(NOW);
  check("(7c) capped + live BUSY worker → NOT escalated (no idle_escalated event)", e.db.listEvents("mgr-capped-worker").filter((ev) => ev.kind === "idle_escalated").length === 0);
  check("(7c) capped + live BUSY worker → policy unchanged ('watching')", e.db.getIdleNudgeState("mgr-capped-worker")?.policy === "watching");
  cleanup(e);
}

// ============================ (8) SILENT — re-nudge cadence (recently nudged) ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-recent-nudge");
  e.db.recordIdleNudge("mgr-recent-nudge", minutesAgo(10)); // nudged 10m ago (< 45) → wait
  e.watcher.tick(NOW);
  check("(8) a manager nudged 10m ago is NOT re-nudged within the leash window", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (9) SILENT — idleNudgeMinutes = 0 disables the project ============================
{
  const e = makeEnv({ projectConfig: { orchestration: { idleNudgeMinutes: 0 } } });
  seedManager(e, "mgr-disabled", { idleMin: 999 });
  e.watcher.tick(NOW);
  check("(9) idleNudgeMinutes=0 disables the watcher for that project", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (10) SILENT — competing recycle nudge pending ============================
{
  const e = makeEnv({ recycleRatio: 0.8 });
  // 900k / 1M Opus window = 0.9 ≥ 0.8 → a recycle nudge is pending; idle defers.
  seedManager(e, "mgr-near-full", { ctx: 900_000, model: "claude-opus-4-8" });
  // and a sibling well under the ratio is still nudged.
  seedManager(e, "mgr-roomy", { ctx: 100_000, model: "claude-opus-4-8" });
  e.watcher.tick(NOW);
  check("(10) near-full manager (recycle pending) is NOT idle-nudged", !e.enqueued.some((x) => x.id === "mgr-near-full"));
  check("(10) manager with context headroom IS nudged", e.enqueued.some((x) => x.id === "mgr-roomy"));
  cleanup(e);
}

// ================ (10b) recycle precedence uses the PROJECT's OWN recycleAtContextRatio ================
{
  // No env force override (recycleRatio: 0) — a project overriding recycleAtContextRatio to 0.5 should
  // defer idle-nudging a manager at 60% ctx, while a SIBLING project at the 0.8 default does NOT defer
  // (60% is under 0.8) — proving IdleWatcher resolves the recycle threshold per-project, not from a
  // single constructor-injected ratio.
  const e = makeEnv({ recycleRatio: 0, projectConfig: { orchestration: { recycleAtContextRatio: 0.5 } } });
  seedManager(e, "mgr-low-ratio-project", { ctx: 600_000, model: "claude-opus-4-8" }); // 60% of 1M

  const projId2 = `ip-${Math.random().toString(36).slice(2, 8)}`;
  const agentId2 = `it-${Math.random().toString(36).slice(2, 8)}`;
  const now = NOW.toISOString();
  e.db.insertProject({ id: projId2, name: "Idle2", repoPath: projId2, vaultPath: projId2, config: {}, createdAt: now, archivedAt: null });
  e.db.insertAgent({ id: agentId2, projectId: projId2, name: "t2", startupPrompt: "orchestrate", position: 0 });
  e.db.insertSession({
    id: "mgr-default-ratio-project", projectId: projId2, agentId: agentId2, engineSessionId: "eng-mgr-default-ratio-project",
    title: null, cwd: projId2, processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(60), lastActivity: minutesAgo(60), lastError: null, role: "manager",
    ctxInputTokens: 600_000, ctxTurns: 1, model: "claude-opus-4-8",
  });
  e.alive.add("mgr-default-ratio-project");

  e.watcher.tick(NOW);
  check("(10b) manager in a 0.5-ratio project (60% ctx, over its own threshold) is NOT idle-nudged (recycle pending)",
    !e.enqueued.some((x) => x.id === "mgr-low-ratio-project"));
  check("(10b) sibling manager in a default-0.8-ratio project (same 60% ctx, under its threshold) IS idle-nudged",
    e.enqueued.some((x) => x.id === "mgr-default-ratio-project"));
  cleanup(e);
}

// ============================ (11) per-project override honored (idleNudgeMinutes:90) ============================
{
  const e = makeEnv({ projectConfig: { orchestration: { idleNudgeMinutes: 90 } } });
  seedManager(e, "mgr-60", { idleMin: 60 }); // 60 < 90 → not yet
  e.watcher.tick(NOW);
  check("(11) per-project idleNudgeMinutes=90 → 60m-idle manager NOT yet nudged", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (12) reset-on-activity → back to 'watching' ============================
{
  const e = makeEnv();
  // A manager that WAS nudged (unanswered 1, nudged 30m ago) but has since produced REAL work
  // (spawn_worker 5m ago) and is currently active → reset, and not re-nudged this tick.
  e.db.insertSession({
    id: "mgr-resumed", projectId: e.projId, agentId: e.agentId, engineSessionId: "eng-r", title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(120), lastActivity: minutesAgo(5), lastError: null, role: "manager",
    ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add("mgr-resumed");
  e.db.recordIdleNudge("mgr-resumed", minutesAgo(30)); // unanswered → 1, last_idle_nudge_at = 30m ago
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(5), managerSessionId: "mgr-resumed", kind: "spawn_worker", detail: {} });
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-resumed");
  check("(12) reset-on-activity: genuine work after last nudge → policy back to 'watching'", s?.policy === "watching");
  check("(12) reset-on-activity: unanswered zeroed", s?.unanswered === 0);
  check("(12) reset-on-activity: a just-active manager is NOT re-nudged this tick", e.enqueued.length === 0);
  cleanup(e);
}
// An idle_report event does NOT count as activity (it's the nudge ANSWER; must not undo the policy).
{
  const e = makeEnv();
  seedManager(e, "mgr-snoozed-then-report");
  e.db.recordIdleNudge("mgr-snoozed-then-report", minutesAgo(60)); // unanswered 1
  e.db.setIdleNudgePolicy("mgr-snoozed-then-report", "snoozed", minutesAgo(-30)); // snoozed into the future
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(5), managerSessionId: "mgr-snoozed-then-report", kind: "idle_report", detail: {} });
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-snoozed-then-report");
  check("(12b) an idle_report event does NOT trigger reset (stays 'snoozed', silent)", s?.policy === "snoozed" && e.enqueued.length === 0);
  cleanup(e);
}

// Card 86c9bdbd — THE REPRO: genuine activity that happened BEFORE the manager's idle_report('waiting')
// call must NOT retroactively defeat the snooze that call just set, even though that activity landed
// strictly after the PREVIOUS nudge (the stale-anchor bug: producedActivitySince used to compare only
// against last_idle_nudge_at, which idle_report never advances).
{
  const e = makeEnv();
  // Mirrors the real incident's shape: nudged 60m ago; the manager did genuine work (a merge) 50m ago,
  // THEN called idle_report('waiting', minutes:1440) 45m ago (its own lastActivity) — simulated here at
  // the db layer exactly as SessionService.recordIdleReport's 'waiting' branch does it: resetIdleNudgeState
  // + setIdleNudgePolicy('snoozed', <future>) + stampIdleDispositionAt(<the call's own instant>).
  seedManager(e, "mgr-stale-anchor", { idleMin: 45 });
  e.db.recordIdleNudge("mgr-stale-anchor", minutesAgo(60)); // the PREVIOUS nudge: unanswered 1, last_idle_nudge_at = -60m
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(50), managerSessionId: "mgr-stale-anchor", kind: "merge_done", detail: {} }); // genuine activity, BEFORE idle_report
  e.db.resetIdleNudgeState("mgr-stale-anchor");
  e.db.setIdleNudgePolicy("mgr-stale-anchor", "snoozed", minutesAgo(-1395)); // ~1440m from the -45m call
  e.db.stampIdleDispositionAt("mgr-stale-anchor", minutesAgo(45)); // the idle_report call's own instant
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-stale-anchor");
  check("(12c) pre-disposition activity does NOT defeat a snooze set AFTER it (stays 'snoozed')", s?.policy === "snoozed");
  check("(12c) pre-disposition activity does NOT defeat a snooze set AFTER it (silent, no nudge)", e.enqueued.length === 0);
  cleanup(e);
}

// Sanity/negative control for (12c): activity that happens AFTER the idle_report call must still be able
// to reset the policy — the fix rebases the anchor, it does not disable reset-on-activity altogether.
{
  const e = makeEnv();
  seedManager(e, "mgr-fresh-anchor", { idleMin: 45 });
  e.db.recordIdleNudge("mgr-fresh-anchor", minutesAgo(60));
  e.db.resetIdleNudgeState("mgr-fresh-anchor");
  e.db.setIdleNudgePolicy("mgr-fresh-anchor", "snoozed", minutesAgo(-1395));
  e.db.stampIdleDispositionAt("mgr-fresh-anchor", minutesAgo(45)); // idle_report call at -45m
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(40), managerSessionId: "mgr-fresh-anchor", kind: "merge_done", detail: {} }); // AFTER idle_report
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState("mgr-fresh-anchor");
  check("(12d) genuinely POST-disposition activity still resets to 'watching' (fix rebases, doesn't disable, the check)", s?.policy === "watching");
  check("(12d) idle long enough since that reset (45m since lastActivity) → re-nudged this tick", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-fresh-anchor");
  cleanup(e);
}

// Card 51f7cb4c — a DAEMON-written event (detail.origin:"daemon") after the idle_report('waiting') must NOT
// clear the snooze; a manager-initiated one still does, and the resulting nudge names the resetting event.
function seedSnoozedAfterDisposition(e, id) {
  seedManager(e, id, { idleMin: 45 });
  e.db.recordIdleNudge(id, minutesAgo(60));
  e.db.resetIdleNudgeState(id);
  e.db.setIdleNudgePolicy(id, "snoozed", minutesAgo(-1395));
  e.db.stampIdleDispositionAt(id, minutesAgo(45)); // idle_report call at -45m
}
for (const [label, kind, detail] of [
  ["auto-retire stop_worker", "stop_worker", { reason: "no-commit-auto-retire", trigger: "done", origin: "daemon" }],
  ["async landing merge_done", "merge_done", { branch: "b", origin: "daemon" }],
  ["async landing merge_rejected", "merge_rejected", { reason: "x", origin: "daemon" }],
  ["async landing build_gate", "build_gate", { passed: true, origin: "daemon" }],
  ["batch merge_landing_started", "merge_landing_started", { batch: true, origin: "daemon" }],
]) {
  const e = makeEnv();
  const id = `mgr-daemon-${kind}`;
  seedSnoozedAfterDisposition(e, id);
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(40), managerSessionId: id, kind, detail });
  e.watcher.tick(NOW);
  const s = e.db.getIdleNudgeState(id);
  check(`(12e) daemon-stamped ${label} inside a snooze does NOT clear it (stays 'snoozed')`, s?.policy === "snoozed");
  check(`(12e) daemon-stamped ${label} inside a snooze → no nudge`, e.enqueued.length === 0);
  cleanup(e);
}
// Negative control for (12e): the SAME auto-retire event WITHOUT the daemon stamp (the pre-fix shape) clears it.
{
  const e = makeEnv();
  seedSnoozedAfterDisposition(e, "mgr-unstamped");
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(40), managerSessionId: "mgr-unstamped", kind: "stop_worker", detail: { reason: "no-commit-auto-retire", trigger: "done" } });
  e.watcher.tick(NOW);
  check("(12f) control: the same stop_worker WITHOUT the daemon stamp still clears the snooze", e.db.getIdleNudgeState("mgr-unstamped")?.policy === "watching");
  cleanup(e);
}
// A manager-initiated event (unmarked) inside a snooze still clears it, and the nudge names it.
{
  const e = makeEnv();
  seedSnoozedAfterDisposition(e, "mgr-own-activity");
  const evId = "abcdef12-0000-4000-8000-000000000000";
  e.db.appendEvent({ id: randomUUID(), ts: minutesAgo(41), managerSessionId: "mgr-own-activity", kind: "stop_worker", detail: { reason: "no-commit-auto-retire", origin: "daemon" } });
  e.db.appendEvent({ id: evId, ts: minutesAgo(40), managerSessionId: "mgr-own-activity", kind: "message_worker", detail: {} });
  e.watcher.tick(NOW);
  check("(12g) a manager-initiated message_worker inside a snooze still clears it", e.db.getIdleNudgeState("mgr-own-activity")?.policy === "watching");
  const text = e.enqueued[0]?.text ?? "";
  check("(12h) the nudge names the resetting event's kind", /message_worker event/.test(text));
  check("(12h) the nudge names the resetting event's id (not the earlier daemon-stamped one)", text.includes("abcdef12"));
  e.enqueued.length = 0;
  e.watcher.tick(new Date(NOW.getTime() + 61 * 60_000));
  check("(12h) the label is not repeated once the nudge it explained was sent", !(e.enqueued[0]?.text ?? "").includes("abcdef12"));
  cleanup(e);
}

// ============================ (13) only managers; not live ============================
{
  const e = makeEnv();
  // a plain (roleless) idle live session must be ignored (listLiveManagers is manager-only).
  e.db.insertSession({
    id: "plain-idle", projectId: e.projId, agentId: e.agentId, engineSessionId: "ep", title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false, createdAt: minutesAgo(99), lastActivity: minutesAgo(99),
    lastError: null, role: null, ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add("plain-idle");
  // an EXITED manager is not live → ignored.
  seedManager(e, "mgr-exited", { live: false });
  e.watcher.tick(NOW);
  check("(13) plain (roleless) session ignored; exited manager ignored", e.enqueued.length === 0);
  cleanup(e);
}

// ============================ (14) zod orchestrationOverride accepts the four idle keys ============================
{
  const full = validateProjectConfigOverride({ orchestration: { idleNudgeMinutes: 10, maxUnansweredNudges: 5, idleDefaultSnoozeMinutes: 90, idleWorkerMinutes: 20 } });
  check("(14) REST validator accepts idleNudgeMinutes/maxUnansweredNudges/idleDefaultSnoozeMinutes/idleWorkerMinutes", full.ok === true);
  const agent = validateAgentProjectConfigOverride({ orchestration: { idleNudgeMinutes: 10, maxUnansweredNudges: 5, idleDefaultSnoozeMinutes: 90, idleWorkerMinutes: 20 } });
  check("(14) agent (loom-platform MCP) validator accepts the four idle keys", agent.ok === true);
  // strictness still intact: an unknown orchestration key is rejected.
  const bad = validateProjectConfigOverride({ orchestration: { bogusKey: 1 } });
  check("(14) .strict() still rejects an unknown orchestration key", bad.ok === false);
  // values flow through unchanged.
  check("(14) accepted values round-trip on the parsed value", full.ok && full.value.orchestration?.idleNudgeMinutes === 10 && full.value.orchestration?.maxUnansweredNudges === 5 && full.value.orchestration?.idleWorkerMinutes === 20);
}

// ============================ (15) idle-WORKER periodic coverage (board card b9d479b0) ============================
{
  const e = makeEnv();
  seedManager(e, "mgr-15", { busy: true }); // busy manager: isolate assertions to the worker-nudge path
  seedWorker(e, "wkr-15", "mgr-15", { live: true, busy: false, idleMin: 50 }); // stale 50m > default 45m window
  seedWorkerTask(e, "wkr-15"); // task tk-wkr-15 stays in the active lane ("in_progress") → unreported
  e.watcher.tick(NOW);
  check("(15) a live, idle, unreported worker stale beyond idleWorkerMinutes IS re-nudged", e.idleWorkerNudges.includes("wkr-15"));
  const s = e.db.getIdleNudgeState("wkr-15");
  check("(15) the nudge stamps last_idle_nudge_at on the WORKER's own row (paces the re-nudge cadence)", s?.lastIdleNudgeAt === NOW.toISOString());
  cleanup(e);
}
// ...not yet — under the window.
{
  const e = makeEnv();
  seedManager(e, "mgr-15b", { busy: true });
  seedWorker(e, "wkr-15b", "mgr-15b", { live: true, busy: false, idleMin: 10 }); // 10m < 45m default
  seedWorkerTask(e, "wkr-15b");
  e.watcher.tick(NOW);
  check("(15b) NOT yet — idle for less than idleWorkerMinutes", e.idleWorkerNudges.length === 0);
  cleanup(e);
}
// ...disabled per project.
{
  const e = makeEnv({ projectConfig: { orchestration: { idleWorkerMinutes: 0 } } });
  seedManager(e, "mgr-15c", { busy: true });
  seedWorker(e, "wkr-15c", "mgr-15c", { live: true, busy: false, idleMin: 999 });
  seedWorkerTask(e, "wkr-15c");
  e.watcher.tick(NOW);
  check("(15c) idleWorkerMinutes=0 disables the idle-worker watcher for that project", e.idleWorkerNudges.length === 0);
  cleanup(e);
}
// ...already reported (task left the active lane) → nothing to nudge.
{
  const e = makeEnv();
  seedManager(e, "mgr-15d", { busy: true });
  seedWorker(e, "wkr-15d", "mgr-15d", { live: true, busy: false, idleMin: 999 });
  seedWorkerTask(e, "wkr-15d", "review"); // already moved off the active lane
  e.watcher.tick(NOW);
  check("(15d) a worker whose task already left the active lane (reported/merged) is NOT re-nudged", e.idleWorkerNudges.length === 0);
  cleanup(e);
}
// ...human-paused (worker's own scope, or its manager's) → not nudged.
{
  const e = makeEnv();
  seedManager(e, "mgr-15e1", { busy: true });
  seedWorker(e, "wkr-15e1", "mgr-15e1", { live: true, busy: false, idleMin: 999 });
  seedWorkerTask(e, "wkr-15e1");
  e.control.pause("wkr-15e1");
  seedManager(e, "mgr-15e2", { busy: true });
  seedWorker(e, "wkr-15e2", "mgr-15e2", { live: true, busy: false, idleMin: 999 });
  seedWorkerTask(e, "wkr-15e2");
  e.control.pause("mgr-15e2");
  e.watcher.tick(NOW);
  check("(15e) a worker paused in its OWN scope is not re-nudged", !e.idleWorkerNudges.includes("wkr-15e1"));
  check("(15e) a worker whose MANAGER is paused is not re-nudged either", !e.idleWorkerNudges.includes("wkr-15e2"));
  cleanup(e);
}
// ...cadence: a worker already re-nudged recently doesn't fire again until another full window.
{
  const e = makeEnv();
  seedManager(e, "mgr-15f", { busy: true });
  seedWorker(e, "wkr-15f", "mgr-15f", { live: true, busy: false, idleMin: 999 }); // long-idle originally
  seedWorkerTask(e, "wkr-15f");
  e.db.recordIdleNudge("wkr-15f", minutesAgo(10)); // re-nudged 10m ago (< 45m window)
  e.watcher.tick(NOW);
  check("(15f) a worker re-nudged 10m ago is NOT re-nudged again within the leash window", e.idleWorkerNudges.length === 0);
  cleanup(e);
}
// ...usage-limited (card bf4c9cf5, follow-up to 86c9bdbd): a worker that would otherwise be re-nudged is
// silently skipped while the account is likely near a Claude usage limit — mirrors the manager loop's own
// (24a) skip, driven through the SAME injectable `isUsageLimited` seam (never a second notion).
{
  const e = makeEnv({ isUsageLimited: () => true });
  seedManager(e, "mgr-15g", { busy: true });
  seedWorker(e, "wkr-15g", "mgr-15g", { live: true, busy: false, idleMin: 50 }); // stale 50m > default 45m window
  seedWorkerTask(e, "wkr-15g");
  e.watcher.tick(NOW);
  check("(15g) usage-limited: an otherwise-eligible idle worker is NOT re-nudged", e.idleWorkerNudges.length === 0);
  const s = e.db.getIdleNudgeState("wkr-15g");
  check("(15g) usage-limited: last_idle_nudge_at on the worker's own row is untouched (nothing was sent)", s?.lastIdleNudgeAt === null);
  cleanup(e);
}
// Negative control for (15g): an otherwise-IDENTICAL worker, with the seam explicitly returning false,
// still gets re-nudged — proves the new skip is gated on the signal's actual value, not a blanket
// suppression of tickIdleWorkers.
{
  const e = makeEnv({ isUsageLimited: () => false });
  seedManager(e, "mgr-15h", { busy: true });
  seedWorker(e, "wkr-15h", "mgr-15h", { live: true, busy: false, idleMin: 50 });
  seedWorkerTask(e, "wkr-15h");
  e.watcher.tick(NOW);
  check("(15h) NOT usage-limited (negative control): the otherwise-identical worker IS re-nudged", e.idleWorkerNudges.includes("wkr-15h"));
  cleanup(e);
}

// ============================ (16) PLATFORM (Lead) coverage — card 98b3725c ============================
// The SAME manager-loop code path now also iterates listLivePlatformSessions() — proving a platform
// session gets the identical full-trigger / silent / escalate behavior a manager does, and that its
// (always-empty) worker set naturally falls into the "no live workers" message branch.
{
  // (16a) full trigger fires for an idle, watching, unpaused, under-cap platform session — same shape as (1).
  const e = makeEnv();
  seedPlatform(e, "plat-idle");
  seedTodo(e, 3);
  e.watcher.tick(NOW);
  check("(16a) idle platform (no workers / watching / unpaused / under cap) IS nudged", e.enqueued.length === 1 && e.enqueued[0].id === "plat-idle");
  check("(16a) nudge steers to idle_report same as a manager's", e.enqueued[0]?.text.includes("idle_report"));
  const s = e.db.getIdleNudgeState("plat-idle");
  check("(16a) recordIdleNudge incremented unanswered 0→1 for the platform session too", s?.unanswered === 1);
  cleanup(e);
}
{
  // (16b) snoozed / suppressed platform sessions are silent — mirrors (4).
  const e = makeEnv();
  seedPlatform(e, "plat-snoozed");
  seedPlatform(e, "plat-suppressed");
  e.db.setIdleNudgePolicy("plat-snoozed", "snoozed", minutesAgo(-30));
  e.db.setIdleNudgePolicy("plat-suppressed", "suppressed");
  e.watcher.tick(NOW);
  check("(16b) snoozed platform session is NOT nudged", !e.enqueued.some((x) => x.id === "plat-snoozed"));
  check("(16b) suppressed platform session is NOT nudged", !e.enqueued.some((x) => x.id === "plat-suppressed"));
  cleanup(e);
}
{
  // (16c) escalate-once-at-cap — mirrors (7) exactly, role:"platform".
  const e = makeEnv();
  seedPlatform(e, "plat-capped");
  e.db.recordIdleNudge("plat-capped", minutesAgo(120));
  e.db.recordIdleNudge("plat-capped", minutesAgo(60)); // at cap (2)
  const escalations = () => e.db.listEvents("plat-capped").filter((ev) => ev.kind === "idle_escalated");
  e.watcher.tick(NOW);
  check("(16c) at/over the cap → does NOT enqueue another nudge", e.enqueued.length === 0);
  check("(16c) at/over the cap → emits exactly ONE idle_escalated event", escalations().length === 1);
  check("(16c) escalation flips policy to 'suppressed'", e.db.getIdleNudgeState("plat-capped")?.policy === "suppressed");
  e.watcher.tick(NOW);
  check("(16c) a second tick does NOT re-emit idle_escalated", escalations().length === 1);
  cleanup(e);
}
{
  // (16d) db.listWorkers(leadId) is always [] (a Lead is never parented-to) — confirms the manager-shaped
  // worker checks (liveBusyWorkers skip, tickIdleWorkers) silently no-op instead of ever engaging for it.
  const e = makeEnv();
  seedPlatform(e, "plat-noworkers");
  seedTodo(e, 1);
  check("(16d) precondition: db.listWorkers(leadId) is empty", e.db.listWorkers("plat-noworkers").length === 0);
  e.watcher.tick(NOW);
  check("(16d) it still nudges normally (empty worker set never blocks the platform-loop predicate)",
    e.enqueued.length === 1 && e.enqueued[0].id === "plat-noworkers");
  cleanup(e);
}
{
  // (16e) manager and platform sessions in the SAME project tick independently in one pass — proves the
  // merged [...listLiveManagers(), ...listLivePlatformSessions()] iteration doesn't drop or double-count.
  const e = makeEnv();
  seedManager(e, "mgr-and-plat");
  seedPlatform(e, "plat-and-mgr");
  seedTodo(e, 2);
  e.watcher.tick(NOW);
  check("(16e) both a manager and a platform session nudge independently in the SAME tick",
    e.enqueued.some((x) => x.id === "mgr-and-plat") && e.enqueued.some((x) => x.id === "plat-and-mgr") && e.enqueued.length === 2);
  cleanup(e);
}

// ==== (17) platform-role idle-nudge COPY diverges from the manager's (card f98f3e43) ====
// The manager copy ("dropped the orchestration loop / pick up the next task NOW / N actionable
// task(s)") pressures a Lead to drain the owner's decision-gated backlog — the exact anti-pattern
// /platform-lead forbids. A platform-role session must get its OWN copy; the manager's stays untouched.
{
  const e = makeEnv();
  seedPlatform(e, "plat-copy");
  seedManager(e, "mgr-copy-same-proj");
  seedTodo(e, 3); // shared board — both sessions see the same 3 actionable cards
  e.watcher.tick(NOW);
  const platMsg = e.enqueued.find((x) => x.id === "plat-copy")?.text ?? "";
  const mgrMsg = e.enqueued.find((x) => x.id === "mgr-copy-same-proj")?.text ?? "";
  check("(17a) platform copy drops the 'orchestration loop' framing", !/orchestration loop/i.test(platMsg));
  check("(17a) platform copy drops 'pick up the next task NOW'", !/pick up the next task/i.test(platMsg));
  check("(17a) platform copy drops the 'N actionable task(s)' framing entirely", !/actionable task/i.test(platMsg));
  check("(17a) platform copy asks it to confirm parked-waiting or converged, matching the Lead's own loop",
    /parked-waiting/i.test(platMsg) && /converged/i.test(platMsg));
  check("(17a) platform copy still steers to idle_report and question_ask", /idle_report/.test(platMsg) && /question_ask/.test(platMsg));
  check("(17b) the MANAGER copy on the identical idle shape stays BYTE-IDENTICAL to today",
    mgrMsg.includes("Why are you idle? If you simply dropped the orchestration loop, pick up the next task NOW.") &&
    mgrMsg.includes("3 actionable"));
  cleanup(e);
}

// ==== (17c) a PARKED-role card (decision-gated / owner-flow work) is discounted from a platform ====
// ==== session's actionable count, but STILL counts as actionable for a manager (card f98f3e43) ====
{
  const e = makeEnv();
  seedPlatform(e, "plat-parked-only");
  seedCard(e, "waiting"); // default board's sole parked-role column — sole open card
  e.watcher.tick(NOW);
  check("(17c) a platform session with ONLY a parked-lane card → NO idle nudge (decision-gated, discounted)",
    e.enqueued.length === 0);
  cleanup(e);
}
{
  // Contrast: the IDENTICAL board shape for a MANAGER still nudges — mirrors (1b), unchanged by this fix.
  const e = makeEnv();
  seedManager(e, "mgr-parked-only");
  seedCard(e, "waiting");
  e.watcher.tick(NOW);
  check("(17c-mgr) the SAME board for a MANAGER still nudges (parked lane counts as actionable — unchanged)",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-parked-only" && e.enqueued[0].text.includes("1 actionable"));
  cleanup(e);
}

// ==== (18) session-level suppression on an OWN pending owner Request (card cb56cf80, NARROWED by card
// 8e87f3b5 to SESSION-scoped + "no other actionable work" — the original agent-LINEAGE-scoped version let
// one unanswered Request permanently silence idle-nudging for the WHOLE agent lineage, including a fresh
// successor that never filed it, and fully suppressed the nudge even when other actionable board work sat
// untouched). ====
{
  // (18a) an OPEN (pending) owner-facing question_ask FILED BY the session itself — even with taskId:null,
  // invisible to the per-card listQuestionsForTask discount — suppresses the idle nudge for that filer
  // WHEN THERE IS NO OTHER ACTIONABLE WORK (cb56cf80's original intent, preserved for this case).
  const e = makeEnv();
  seedManager(e, "mgr-own-pending-request");
  seedQuestion(e, "mgr-own-pending-request", null, "pending");
  e.watcher.tick(NOW);
  check("(18a) a session with its OWN pending (taskId:null) Request and NO other actionable work is NOT idle-nudged", e.enqueued.length === 0);
  cleanup(e);
}
{
  // (18a2) card 8e87f3b5's (c) fix: the SAME own pending Request must NOT suppress the nudge when there IS
  // other actionable board work — own-Request suppression should never dominate unrelated dispatchable
  // work. (Previously this fully suppressed, byte-identical to (18a) — the exact bug this card fixes.)
  const e = makeEnv();
  seedManager(e, "mgr-own-pending-with-work");
  seedTodo(e, 5); // genuine actionable board work, unrelated to the Request (taskId:null)
  seedQuestion(e, "mgr-own-pending-with-work", null, "pending");
  e.watcher.tick(NOW);
  check("(18a2) a session with its OWN pending Request but OTHER actionable work IS still idle-nudged",
    e.enqueued.some((x) => x.id === "mgr-own-pending-with-work" && x.text.includes("5 actionable")));
  cleanup(e);
}
{
  // (18b) once that Request is answered, the SAME session resumes idle-nudging normally.
  const e = makeEnv();
  seedManager(e, "mgr-own-answered-request");
  seedTodo(e, 5);
  seedQuestion(e, "mgr-own-answered-request", null, "answered");
  e.watcher.tick(NOW);
  check("(18b) once the OWN Request is answered, the session resumes idle-nudging normally",
    e.enqueued.some((x) => x.id === "mgr-own-answered-request"));
  cleanup(e);
}
{
  // (18c) baseline: a session with no pending own-Request at all still nudges normally (unaffected).
  const e = makeEnv();
  seedManager(e, "mgr-no-own-request");
  seedTodo(e, 5);
  e.watcher.tick(NOW);
  check("(18c) a session with no pending own-Request still nudges normally", e.enqueued.some((x) => x.id === "mgr-no-own-request"));
  cleanup(e);
}
{
  // (18d) session-scoped, not global: a PENDING Request filed by an unrelated agent/session must NOT
  // suppress a different session's own nudge.
  const e = makeEnv();
  seedManager(e, "mgr-unrelated-pending");
  seedTodo(e, 5);
  const otherAgentId = `it-${Math.random().toString(36).slice(2, 8)}`;
  e.db.insertAgent({ id: otherAgentId, projectId: e.projId, name: "other", startupPrompt: "orchestrate", position: 1 });
  e.db.insertSession({
    id: "mgr-other-agent", projectId: e.projId, agentId: otherAgentId, engineSessionId: "eng-other", title: null, cwd: e.projId,
    processState: "live", resumability: "resumable", busy: false,
    createdAt: minutesAgo(60), lastActivity: minutesAgo(60), lastError: null, role: "manager",
    ctxInputTokens: null, ctxTurns: null, model: null,
  });
  e.alive.add("mgr-other-agent");
  seedQuestion(e, "mgr-other-agent", null, "pending");
  e.watcher.tick(NOW);
  check("(18d) a PENDING Request filed by an unrelated agent/session does NOT suppress this session's nudge",
    e.enqueued.some((x) => x.id === "mgr-unrelated-pending"));
  cleanup(e);
}
{
  // (18e) the same suppression covers a PLATFORM (Lead) session too, with NO other actionable work.
  const e = makeEnv();
  seedPlatform(e, "plat-own-pending-request");
  seedQuestion(e, "plat-own-pending-request", null, "pending");
  e.watcher.tick(NOW);
  check("(18e) a platform (Lead) session with its OWN pending Request and NO other actionable work is NOT idle-nudged either",
    e.enqueued.length === 0);
  cleanup(e);
}
{
  // (18e2) the (c) fix applies to platform sessions too: other actionable work still nudges despite the
  // Lead's own pending Request.
  const e = makeEnv();
  seedPlatform(e, "plat-own-pending-with-work");
  seedTodo(e, 3);
  seedQuestion(e, "plat-own-pending-with-work", null, "pending");
  e.watcher.tick(NOW);
  check("(18e2) a platform session with its OWN pending Request but OTHER actionable work IS still idle-nudged",
    e.enqueued.some((x) => x.id === "plat-own-pending-with-work"));
  cleanup(e);
}
{
  // (18f) THE CARD 8e87f3b5 REGRESSION TEST (DoD-3's exact scenario): a fresh (non-recycle) successor
  // session on the SAME agentId, idle with ≥1 actionable card, must be nudged despite a still-exited
  // PREDECESSOR's own stale pending Request — it never filed that Request and knows nothing about it.
  // NOTE: this test alone does NOT discriminate the (a) session-scoping fix from the (c) no-other-work
  // fix — with (c) applied but the predicate still agent-LINEAGE-scoped, `openCards.length` is 4 here, so
  // `nothingElseActionable` is false and the nudge fires anyway regardless of which scope hasOwnPendingRequest
  // uses. (18f2) below, with a TRULY EMPTY board, is the test that actually isolates (a).
  const e = makeEnv();
  seedManager(e, "mgr-predecessor", { live: false }); // exited, row still present (FK target for the question)
  seedQuestion(e, "mgr-predecessor", null, "pending"); // filed by the (now-exited) predecessor, STALE
  seedManager(e, "mgr-successor"); // fresh session, SAME e.agentId, never filed anything itself
  seedTodo(e, 4);
  e.watcher.tick(NOW);
  check("(18f) a fresh non-recycle successor with actionable work is idle-nudged DESPITE a predecessor's stale pending Request",
    e.enqueued.some((x) => x.id === "mgr-successor" && x.text.includes("4 actionable")));
  cleanup(e);
}
{
  // (18f2) THE SOLE (a)-DISCRIMINATOR (see (18f)'s note above): the successor's OWN session_id is what
  // matters, not the row's mere existence for the agent — a predecessor's stale pending Request has ZERO
  // bearing on the successor even with a TRULY EMPTY board (the "no cards at all → still nudge,
  // idle_report 'done'" case). With a TRULY EMPTY board, `openCards.length === 0` regardless of scope, so
  // `nothingElseActionable` is true either way — an agent-LINEAGE-scoped hasOwnPendingRequest would still
  // read true for the successor here (same agentId as the predecessor) and WRONGLY suppress it; only the
  // SESSION-scoped check correctly reads false and lets the empty-board carve-out fire.
  const e = makeEnv();
  seedManager(e, "mgr-predecessor2", { live: false });
  seedQuestion(e, "mgr-predecessor2", null, "pending");
  seedManager(e, "mgr-successor2"); // no cards seeded at all
  e.watcher.tick(NOW);
  check("(18f2) the successor nudges normally on an empty board — the predecessor's stale Request has zero bearing on it",
    e.enqueued.some((x) => x.id === "mgr-successor2"));
  cleanup(e);
}

// ===== (19) idle-nudge board-SCAN THROTTLE (card a193398f — perf: bound the idle-nudge re-drain) =====
// The expensive part of the manager loop (db.listTasks over the whole project + the pending-request
// discount) used to rerun on EVERY 60s tick once a manager crossed idleNudgeMinutes with NOTHING
// actionable (that outcome never calls recordIdleNudge, so idleForMin never drops back below the
// threshold). Now it's throttled to at most once per IDLE_SCAN_THROTTLE_MINUTES per manager.
{
  const e = makeEnv();
  seedManager(e, "mgr-throttle");
  // A held-only board (mirrors (1c)): nonTerminal.length > 0 but openCards.length === 0, so the "nothing
  // actionable" skip fires WITHOUT calling recordIdleNudge — last_idle_nudge_at never advances, so
  // idleForMin stays >= idleMinutes across every subsequent tick (a truly empty board would instead take
  // the "no cards at all" branch and nudge every time, resetting the baseline and defeating this test).
  seedTitled(e, "todo", "big owner decision parked here", true);
  let listTasksCalls = 0;
  const realListTasks = e.db.listTasks.bind(e.db);
  e.db.listTasks = (...args) => { listTasksCalls++; return realListTasks(...args); };

  e.watcher.tick(NOW);
  check("(19a) the first eligible tick scans the board", listTasksCalls === 1);
  check("(19a) nothing actionable → no nudge fires (0 actionable cards)", e.enqueued.length === 0);

  e.watcher.tick(new Date(NOW.getTime() + 2 * 60_000)); // +2min — inside the throttle window
  check("(19b) a re-tick WITHIN the throttle window does NOT re-scan the board", listTasksCalls === 1);

  e.watcher.tick(new Date(NOW.getTime() + 6 * 60_000)); // +6min — past the throttle window
  check("(19c) a re-tick PAST the throttle window DOES re-scan the board", listTasksCalls === 2);
  cleanup(e);
}
{
  // The throttle only ever SKIPS a re-scan — it never delays a nudge that's genuinely due. With
  // idleNudgeMinutes=45 (default) and IDLE_SCAN_THROTTLE_MINUTES=5, a manager that becomes idle-eligible
  // still gets scanned (and nudged, since there's actionable work) on its very first eligible tick.
  const e = makeEnv();
  seedManager(e, "mgr-throttle-still-nudges");
  seedTodo(e, 2);
  e.watcher.tick(NOW);
  check("(19d) the throttle never blocks a genuinely-due FIRST nudge", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-throttle-still-nudges");
  cleanup(e);
}
{
  // (19e) CR follow-up: a board that GAINS actionable work MID-throttle-window still fires within the
  // throttle bound (≤ IDLE_SCAN_THROTTLE_MINUTES) — the throttle only delays DETECTION by that bounded
  // amount, it never defers a fresh nudge all the way out to the next full idleNudgeMinutes cadence.
  const e = makeEnv();
  seedManager(e, "mgr-throttle-catchup");
  seedTitled(e, "todo", "held only, nothing actionable yet", true); // held=true → 0 actionable initially

  e.watcher.tick(NOW); // first eligible tick — scans, sees nothing actionable, no nudge
  check("(19e) precondition: no nudge on the first scan (nothing actionable yet)", e.enqueued.length === 0);

  // Board gains real work mid-window (+1min — inside the 5min throttle).
  e.watcher.tick(new Date(NOW.getTime() + 1 * 60_000));
  seedTitled(e, "todo", "fix(web): now actionable", false);
  check("(19e) still throttled at +1min — no re-scan yet, so no nudge yet either", e.enqueued.length === 0);

  // By +5min (the throttle bound), the next tick re-scans and catches the new work — a BOUNDED delay,
  // never deferred to the next full idleNudgeMinutes cadence.
  e.watcher.tick(new Date(NOW.getTime() + 5 * 60_000));
  check(
    "(19e) the nudge fires within the throttle bound once the board actually changed",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-throttle-catchup" && e.enqueued[0].text.includes("1 actionable"),
  );
  cleanup(e);
}
{
  // (19f) CR follow-up: the effective throttle is floored at THIS manager's own idleNudgeMinutes, so a
  // project configuring it BELOW IDLE_SCAN_THROTTLE_MINUTES never has its re-nudge cadence silently
  // stretched to the (longer) default throttle window — Math.min(IDLE_SCAN_THROTTLE_MINUTES, idleMinutes).
  const e = makeEnv({ projectConfig: { orchestration: { idleNudgeMinutes: 2 } } }); // below the 5min throttle default
  seedManager(e, "mgr-short-cadence", { idleMin: 3 }); // idle 3m — already past this project's 2m cadence
  seedTitled(e, "todo", "held only, nothing actionable yet", true);

  e.watcher.tick(NOW); // first eligible tick — scans, nothing actionable, no nudge
  check("(19f) precondition: no nudge on the first scan (nothing actionable yet)", e.enqueued.length === 0);

  seedTitled(e, "todo", "fix(web): now actionable", false); // board gains work immediately after
  e.watcher.tick(new Date(NOW.getTime() + 2 * 60_000)); // +2min — AT this project's own 2min cadence
  check(
    "(19f) the effective throttle is floored at idleNudgeMinutes(2), not the longer 5min default — re-scans by +2min",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-short-cadence",
  );
  cleanup(e);
}

// ===== (20) the per-card pending-request discount is now ONE query, not one-per-card (N+1 fix, card a193398f) =====
{
  const e = makeEnv();
  seedManager(e, "mgr-n-plus-one");
  seedCard(e, "todo"); seedCard(e, "todo"); seedCard(e, "todo"); seedCard(e, "todo"); // 4 non-terminal cards
  let listQuestionsForTaskCalls = 0;
  const realListQFT = e.db.listQuestionsForTask.bind(e.db);
  e.db.listQuestionsForTask = (...args) => { listQuestionsForTaskCalls++; return realListQFT(...args); };
  let listPendingCalls = 0;
  const realListPending = e.db.listPendingQuestionTaskIds.bind(e.db);
  e.db.listPendingQuestionTaskIds = (...args) => { listPendingCalls++; return realListPending(...args); };

  e.watcher.tick(NOW);
  check("(20a) the board scan calls listPendingQuestionTaskIds exactly ONCE regardless of card count", listPendingCalls === 1);
  check("(20b) the per-card N+1 listQuestionsForTask is NEVER called by this scan", listQuestionsForTaskCalls === 0);
  check("(20c) with no pending requests, all 4 cards are still counted actionable", e.enqueued.length === 1 && e.enqueued[0].text.includes("4 actionable"));
  cleanup(e);
}
{
  // Legacy 8-char task_id-PREFIX rows (pre-a3f1319f) — listQuestionsForTask tolerated these; the batched
  // listPendingQuestionTaskIds replacement must discount a card the same way, not just for full-id rows.
  // Uses a REAL UUID (not seedCard's `tk-todo-XXXX` helper id) — a real task id's first 8 chars are a
  // hex block followed by a `-` at position 9 (the actual legacy-prefix shape); `tk-todo-` is ALSO
  // exactly 8 chars but its own 8th char IS the dash, so slicing it and re-appending `-` produces a
  // double-dash that can never match the id's real single dash — a degenerate id that (card 8e87f3b5
  // investigation) was silently masking this test's own prefix-match assertion behind the unrelated
  // session-level own-Request suppression, which used to skip before the per-card discount ever ran.
  const e = makeEnv();
  seedManager(e, "mgr-legacy-prefix");
  const taskId = randomUUID();
  e.db.insertTask({ id: taskId, projectId: e.projId, title: "legacy-prefix task", body: "", columnKey: "todo", position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  seedQuestion(e, "mgr-legacy-prefix", taskId.slice(0, 8), "pending"); // legacy prefix-linked row
  e.watcher.tick(NOW);
  check("(21) a PENDING request linked by a legacy 8-char task_id PREFIX still discounts the card", e.enqueued.length === 0);
  cleanup(e);
}

// ===== (22) the nudge copy carries the bounded-recheck hint (card a193398f) =====
{
  const e = makeEnv();
  seedManager(e, "mgr-hint");
  seedTodo(e, 2);
  e.watcher.tick(NOW);
  check(
    "(22a) a manager idle nudge appends the 'these counts are already current' hint",
    e.enqueued[0]?.text.includes("already current") && e.enqueued[0]?.text.includes("no need to re-pull"),
  );
  cleanup(e);
}
{
  const e = makeEnv();
  seedPlatform(e, "plat-hint");
  seedTodo(e, 2);
  e.watcher.tick(NOW);
  check(
    "(22b) the PLATFORM (Lead) nudge does NOT carry the hint (its copy never cites the counts the hint refers to)",
    !e.enqueued[0]?.text.includes("already current"),
  );
  cleanup(e);
}

// ===== (23) card 275ac184 — `board_quiet_cause`: the quiet-board CAUSE PARTITION + RELEASE SET =====
// Emitted at the SAME `nothingElseActionable` skip covered by (1c)/(1j)/(18) above — VISIBILITY only, no
// predicate/nudge/gating change (every check above this section still passes byte-identical). These
// tests read the durable event itself (db.listEvents), not e.enqueued (no nudge fires on this path).
// Priority order for `causeCounts` (recovered verbatim from the prior Code Reviewer's report):
// ownerRequest → ownerHeld → managerReview → managerDeferred → deadEndLane → leadOwnerFlow (request FIRST
// — the OPPOSITE of an intuitive "most specific cause wins" order). `releasable` is a SEPARATE
// computation (isSoleBlockerPendingRequest) that ignores the label entirely and asks "is the Request the
// ONE AND ONLY block", so a card can be labeled `ownerRequest` (counted in `ownerBlocked`) while still
// correctly excluded from `releasable` because it's ALSO held/deferred.
const quietEvents = (e, id) => e.db.listEvents(id).filter((ev) => ev.kind === "board_quiet_cause");
const CAUSE_KEYS = ["ownerRequest", "ownerHeld", "managerReview", "managerDeferred", "deadEndLane", "leadOwnerFlow", "unknown"];
// Every OTHER cause key besides `expectedKey` reads 0 — the exhaustiveness assertion for a single-cause board.
const otherCausesAreZero = (cc, expectedKey) => CAUSE_KEYS.filter((k) => k !== expectedKey).every((k) => (cc?.[k] ?? 0) === 0);
{
  // (23a) a held-only board (mirrors (1c)) → causeCounts.ownerHeld===1, every other cause 0,
  // ownerBlocked=1/selfParked=0 → classification=starved-on-owner, releasable empty (no pending Request).
  const e = makeEnv();
  seedManager(e, "mgr-quiet-held");
  seedTitled(e, "todo", "owner-gated decision", true, false);
  e.watcher.tick(NOW);
  const evs = quietEvents(e, "mgr-quiet-held");
  check("(23a) fires exactly one board_quiet_cause event", evs.length === 1);
  const d = evs[0]?.detail ?? {};
  check("(23a) reason=nothing-actionable, totalNonTerminal=1", d.reason === "nothing-actionable" && d.totalNonTerminal === 1);
  check("(23a) causeCounts.ownerHeld=1, every other cause 0", d.causeCounts?.ownerHeld === 1 && otherCausesAreZero(d.causeCounts, "ownerHeld"));
  check("(23a) ownerBlocked=1, selfParked=0, classification=starved-on-owner",
    d.ownerBlocked === 1 && d.selfParked === 0 && d.classification === "starved-on-owner");
  check("(23a) questionIds and releasable are both empty (no pending Request involved)",
    (d.questionIds ?? []).length === 0 && (d.releasable ?? []).length === 0);
  cleanup(e);
}
{
  // (23b) a DOCUMENTED-deferral-only board (mirrors the (1j) negative control) → causeCounts.managerDeferred===1,
  // selfParked=1/ownerBlocked=0 → classification=self-parked.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-deferred");
  seedDeferred(e, "todo", { title: "owner-gated, upstream release wait", deferredReason: "waiting on upstream v2 release" });
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-deferred")[0]?.detail ?? {};
  check("(23b) causeCounts.managerDeferred=1, every other cause 0",
    d.causeCounts?.managerDeferred === 1 && otherCausesAreZero(d.causeCounts, "managerDeferred"));
  check("(23b) ownerBlocked=0, selfParked=1, classification=self-parked",
    d.ownerBlocked === 0 && d.selfParked === 1 && d.classification === "self-parked");
  check("(23b) questionIds and releasable are both empty", (d.questionIds ?? []).length === 0 && (d.releasable ?? []).length === 0);
  cleanup(e);
}
{
  // (23c) a PENDING-request-only board (mirrors the (1j) pending-request negative control, but WITHOUT the
  // ALSO-deferred flag this time) → causeCounts.ownerRequest===1 AND the release set names exactly this
  // card, since the Request is its SOLE block.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-request");
  seedTitled(e, "todo", "pending-request card", false, false);
  const cardId = e.db.listTasks(e.projId)[0].id;
  const qid = seedQuestion(e, "mgr-quiet-request", cardId, "pending");
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-request")[0]?.detail ?? {};
  check("(23c) causeCounts.ownerRequest=1, every other cause 0",
    d.causeCounts?.ownerRequest === 1 && otherCausesAreZero(d.causeCounts, "ownerRequest"));
  check("(23c) ownerBlocked=1, selfParked=0, classification=starved-on-owner",
    d.ownerBlocked === 1 && d.selfParked === 0 && d.classification === "starved-on-owner");
  check("(23c) questionIds names this exact Request", (d.questionIds ?? []).length === 1 && d.questionIds[0] === qid);
  check("(23c) the release set names this exact Request → this exact card (answering it releases 1 card)",
    (d.releasable ?? []).length === 1 && d.releasable[0].questionId === qid && d.releasable[0].taskIds.length === 1 && d.releasable[0].taskIds[0] === cardId);
  cleanup(e);
}
{
  // (23d) THE LOAD-BEARING TEST: a card that is BOTH held AND request-blocked. Per the recovered priority
  // order, `ownerRequest` is checked FIRST — so this card is labeled ownerRequest (NOT ownerHeld), and
  // BOTH count toward `ownerBlocked` either way (an owner-facing block is present, full stop). The real
  // assertion is the RELEASE SET: it must be EMPTY — answering the Request would NOT actually release
  // this card (still held) — exactly the "answering releases ZERO cards" finding the card exists to make
  // visible, computed independently of which label the card got.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-held-and-request");
  seedTitled(e, "todo", "held AND request-blocked", true, false);
  const cardId = e.db.listTasks(e.projId)[0].id;
  const qid = seedQuestion(e, "mgr-quiet-held-and-request", cardId, "pending");
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-held-and-request")[0]?.detail ?? {};
  check("(23d) ownerRequest wins the LABEL (checked first), not ownerHeld",
    d.causeCounts?.ownerRequest === 1 && d.causeCounts?.ownerHeld === 0);
  check("(23d) still counts as ownerBlocked=1 (an owner-facing block IS present)", d.ownerBlocked === 1 && d.classification === "starved-on-owner");
  check("(23d) questionIds still names the Request (it IS linked to an ownerRequest-caused card)",
    (d.questionIds ?? []).length === 1 && d.questionIds[0] === qid);
  check("(23d) but the release set is EMPTY — answering the Request would not release this held card", (d.releasable ?? []).length === 0);
  cleanup(e);
}
{
  // (23e) a legacy 8-char task_id-PREFIX-linked pending Request (mirrors (21)) is still correctly resolved
  // into both questionIds and the release set — the batched query does its own prefix matching,
  // independent of the existing hasPendingQuestion closure used to build the cause partition.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-legacy-prefix");
  const taskId = randomUUID();
  e.db.insertTask({ id: taskId, projectId: e.projId, title: "legacy-prefix task", body: "", columnKey: "todo", position: 0, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  const qid = seedQuestion(e, "mgr-quiet-legacy-prefix", taskId.slice(0, 8), "pending");
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-legacy-prefix")[0]?.detail ?? {};
  check("(23e) causeCounts.ownerRequest=1 via the legacy prefix match", d.causeCounts?.ownerRequest === 1);
  check("(23e) the release set resolves the legacy prefix to the real task id",
    (d.releasable ?? []).length === 1 && d.releasable[0].questionId === qid && d.releasable[0].taskIds[0] === taskId);
  cleanup(e);
}
{
  // (23f) the "own-pending-request" reason (truly empty board, session's OWN unlinked Request, mirrors
  // (18a)) → totalNonTerminal=0, every cause 0, classification=session-blocked, questionIds/releasable
  // both empty (the manager's own Request carries no taskId, so it has no card to release).
  const e = makeEnv();
  seedManager(e, "mgr-quiet-own-request");
  seedQuestion(e, "mgr-quiet-own-request", null, "pending");
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-own-request")[0]?.detail ?? {};
  check("(23f) reason=own-pending-request, totalNonTerminal=0, classification=session-blocked",
    d.reason === "own-pending-request" && d.totalNonTerminal === 0 && d.classification === "session-blocked");
  check("(23f) every cause is 0, ownerBlocked=0, selfParked=0",
    CAUSE_KEYS.every((k) => (d.causeCounts?.[k] ?? 0) === 0) && d.ownerBlocked === 0 && d.selfParked === 0);
  check("(23f) questionIds and releasable are both empty", (d.questionIds ?? []).length === 0 && (d.releasable ?? []).length === 0);
  cleanup(e);
}
{
  // (23f2) THE MIXED CASE, matching the card's own fleet-wide finding: a board with ONE held card and ONE
  // separately-deferred card (no requests at all) → ownerBlocked>0 AND selfParked>0 → classification=mixed.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-mixed");
  seedTitled(e, "todo", "held card", true, false);
  seedDeferred(e, "todo", { title: "deferred card", deferredReason: "waiting on release" });
  e.watcher.tick(NOW);
  const d = quietEvents(e, "mgr-quiet-mixed")[0]?.detail ?? {};
  check("(23f2) ownerBlocked=1 (the held card), selfParked=1 (the deferred card), classification=mixed",
    d.ownerBlocked === 1 && d.selfParked === 1 && d.classification === "mixed");
  cleanup(e);
}
{
  // (23g) EXACTLY-ONCE per quiet episode: a second tick with the SAME quiet board does NOT re-fire.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-once");
  seedTitled(e, "todo", "owner-gated decision", true, false);
  e.watcher.tick(NOW);
  e.watcher.tick(NOW);
  check("(23g) a second tick of the SAME quiet board does not emit a second event", quietEvents(e, "mgr-quiet-once").length === 1);
  cleanup(e);
}
{
  // (23h) a NEW episode (the manager goes busy, then returns to the SAME quiet reason) DOES re-fire — the
  // exactly-once guarantee is per-EPISODE, never a permanent one-shot for the session's whole lifetime.
  // setBusy stamps last_activity to the REAL wall clock (not this file's fixed NOW), so the later ticks
  // pass an explicit LATER `now` guaranteed to postdate that real stamp — otherwise idleForMin would go
  // negative against the fixed NOW and the manager would never look idle again within this test.
  const e = makeEnv();
  const LATER = new Date("2027-01-01T00:00:00.000Z");
  seedManager(e, "mgr-quiet-episode");
  seedTitled(e, "todo", "owner-gated decision", true, false);
  e.watcher.tick(NOW);
  check("(23h) episode 1 fires one event", quietEvents(e, "mgr-quiet-episode").length === 1);
  e.db.setBusy("mgr-quiet-episode", true);
  e.watcher.tick(LATER); // busy → skips before the quiet check, breaking the episode
  e.db.setBusy("mgr-quiet-episode", false);
  e.watcher.tick(LATER); // idle again (relative to LATER) with the SAME quiet cause → a NEW episode
  check("(23h) a second, distinct quiet episode fires a second event", quietEvents(e, "mgr-quiet-episode").length === 2);
  cleanup(e);
}
{
  // (23i) a genuinely-actionable board (mirrors baseline (1b)) never emits this event at all — it's scoped
  // strictly to the `nothingElseActionable` skip, never fired alongside an ordinary nudge.
  const e = makeEnv();
  seedManager(e, "mgr-quiet-none");
  seedTodo(e, 3);
  e.watcher.tick(NOW);
  check("(23i) an actionable board emits NO board_quiet_cause event", quietEvents(e, "mgr-quiet-none").length === 0);
  cleanup(e);
}

// ============================ (24) SILENT — likely near a Claude usage limit (card 86c9bdbd) ============================
// tick() now reads the SAME daemon-global signal worker_spawn's own refusal reads
// (isLikelyNearClaudeUsageLimit + resolveConfig's platform.rateLimit.recencyWindowMs) — no second notion
// of "usage-limited", via the injectable `isUsageLimited` seam (mirrors Scheduler/PollService/
// WakeService/EventTriggerService's own seam). Code Review f6ef98d2: (24a)-(24d) drive that seam
// directly with a plain stub — NONE of them touch the real on-disk awareness record. Only the dedicated
// (24e) end-to-end test below exercises the real default wiring.
{
  const e = makeEnv({ isUsageLimited: () => true });
  seedManager(e, "mgr-usage-limited");
  seedTodo(e, 5);
  e.watcher.tick(NOW);
  check("(24a) usage-limited: NO nudge fires", e.enqueued.length === 0);
  const s = e.db.getIdleNudgeState("mgr-usage-limited");
  check("(24a) usage-limited: last_idle_nudge_at / unanswered untouched (nothing was actually sent)", s?.lastIdleNudgeAt === null && s?.unanswered === 0);
  cleanup(e);
}
// Negative control for (24a): an otherwise-IDENTICAL manager, with the seam explicitly returning false,
// still gets nudged — proves the new skip is gated on the signal's actual value, not a blanket suppression.
{
  const e = makeEnv({ isUsageLimited: () => false });
  seedManager(e, "mgr-not-usage-limited");
  seedTodo(e, 5);
  e.watcher.tick(NOW);
  check("(24b) NOT usage-limited (negative control): the otherwise-identical manager IS nudged",
    e.enqueued.length === 1 && e.enqueued[0].id === "mgr-not-usage-limited");
  cleanup(e);
}
// The usage-limit skip ALSO suppresses the escalate-at-cap branch (same "global off-switch" shape as the
// human-paused skip — see (7b) above, and this card's decision record): a human already knows their own
// usage is capped, so escalating "slept through every nudge" on top of that is pure noise.
{
  const e = makeEnv({ isUsageLimited: () => true });
  seedManager(e, "mgr-usage-limited-capped");
  e.db.recordIdleNudge("mgr-usage-limited-capped", minutesAgo(120));
  e.db.recordIdleNudge("mgr-usage-limited-capped", minutesAgo(60)); // at cap (2)
  e.watcher.tick(NOW);
  check("(24c) capped + usage-limited → NOT escalated (no idle_escalated event)",
    e.db.listEvents("mgr-usage-limited-capped").filter((ev) => ev.kind === "idle_escalated").length === 0);
  check("(24c) capped + usage-limited → policy unchanged ('watching')", e.db.getIdleNudgeState("mgr-usage-limited-capped")?.policy === "watching");
  cleanup(e);
}
// The seam is also given the resolved recencyWindowMs as its 2nd arg (never a second, independently-
// derived number) — proven by an injected stub that ASSERTS its own args rather than merely returning a
// constant, so a future refactor that stops threading the real resolved value through would be CAUGHT here.
{
  let sawArgs = null;
  const e = makeEnv({
    projectConfig: {},
    isUsageLimited: (now, recencyWindowMs) => { sawArgs = { now, recencyWindowMs }; return false; },
  });
  seedManager(e, "mgr-seam-args");
  seedTodo(e, 1);
  e.watcher.tick(NOW);
  const expectedRecencyWindowMs = 6 * 60 * 60_000; // the platform default (platform.rateLimit.recencyWindowMs) — no project override here
  check("(24d) the seam is called with THIS tick's own `now`", sawArgs?.now?.getTime() === NOW.getTime());
  check("(24d) the seam is called with the resolved recencyWindowMs (not a second, hand-derived number)",
    sawArgs?.recencyWindowMs === expectedRecencyWindowMs);
  cleanup(e);
}
// (24e) END-TO-END: with NO isUsageLimited override, tick() falls back to the REAL isLikelyNearClaudeUsageLimit
// — the one case in this file that genuinely touches the on-disk awareness record, so it's the one place
// recordClaudeRateLimit/clearClaudeRateLimit are used at all. requireHermeticEnv() at the top of this file
// (right after useOwnLoomHome) is what makes this safe: a bare run with LOOM_HOME pointing at the real
// ~/.loom aborts before this ever reaches clearClaudeRateLimit(), instead of deleting a live record.
{
  clearClaudeRateLimit(); // defensive: this file's isolated LOOM_HOME should already be clean
  const e = makeEnv(); // isUsageLimited omitted ⇒ the REAL default
  seedManager(e, "mgr-default-wiring");
  seedTodo(e, 5);
  recordClaudeRateLimit(Math.floor(NOW.getTime() / 1000) + 3600); // a KNOWN future reset — deterministic regardless of the real wall-clock
  e.watcher.tick(NOW);
  check("(24e) default wiring: the REAL isLikelyNearClaudeUsageLimit suppresses the nudge", e.enqueued.length === 0);
  clearClaudeRateLimit();
  e.watcher.tick(new Date(NOW.getTime() + 60_000));
  check("(24e) default wiring: once cleared, the SAME manager is nudged normally", e.enqueued.length === 1 && e.enqueued[0].id === "mgr-default-wiring");
  cleanup(e);
  clearClaudeRateLimit(); // leave no trace for anything else in this process
}

console.log(failures === 0
  ? "\n✅ ALL PASS — IdleWatcher nudges an idle, watching, unpaused, under-cap, context-roomy MANAGER (with no live BUSY worker) exactly once per leash window (recordIdleNudge increments); is SILENT when busy / fresh / snoozed / suppressed / has-a-live-BUSY-worker / human-paused / recently-nudged / disabled(0) / recycle-pending; a live IDLE worker no longer shields the manager (board card b9d479b0) and the nudge copy reflects that honestly; ESCALATES ONCE at the unanswered cap (one idle_escalated event + policy→suppressed, no re-emit on a later tick); honors per-project idleNudgeMinutes; resets to 'watching' on genuine new orchestration activity (ignoring idle_report); the zod orchestrationOverride now accepts the four idle config keys (strictness intact); the NEW idle-WORKER periodic coverage re-nudges a live/idle/unreported/stale worker on its own cadence while staying silent when disabled, under the window, already-reported, human-paused, or recently re-nudged; a PLATFORM (Lead) session (card 98b3725c) gets the SAME full-trigger/silent/escalate coverage a manager does, alongside a manager in the same project/tick without interference; a platform-role session now gets its OWN idle-nudge copy (no orchestration-loop/pick-up-next/N-actionable framing) and discounts parked-lane (decision-gated/owner-flow) cards from its actionable count, while the manager's copy and parked-lane counting stay byte-identical (card f98f3e43); and a session's OWN open (pending) owner question_ask — regardless of taskId — suppresses ITS idle nudge ONLY when there's no other actionable work (card cb56cf80, narrowed to SESSION-scoped + no-other-actionable-work by card 8e87f3b5), resuming normally once answered, when there's no pending own-Request, when other actionable work exists despite the pending Request, or for a fresh non-recycle successor that never filed the Request itself — without being fooled by an unrelated agent/session's pending Request; the reset-on-activity check now anchors on the LATER of last_idle_nudge_at and idle_disposition_at (card 86c9bdbd), so genuine orchestration activity that predates a manager's own idle_report('waiting') call can no longer defeat the snooze that call just set, while activity genuinely AFTER that call still resets it as before; and while the account is likely near a Claude usage limit (the SAME signal worker_spawn's refusal reads), the idle nudge — and the escalate-at-cap branch — are silently suppressed instead of firing into an already-exhausted allowance; and the SAME usage-limit skip now ALSO covers the periodic idle-WORKER re-nudge (card bf4c9cf5), through the same injectable seam, with a negative control proving it isn't a blanket suppression."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
