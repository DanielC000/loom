import { commitAll } from "./_git-commit.mjs";
import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// gate_history() (card 753d9911): `listGateEvents` (db.ts) already reads the complete, paginated,
// JOIN-enriched settled-gate-run series — INCLUDING rejected runs, whose durationMs/gateCap/
// concurrentGates are stamped unconditionally, before any pass/fail branching — but until this card it was
// wired to exactly ONE consumer, the human-only web Gates page. No MCP tool existed. Proves:
//   (unit)  Db.listGateEvents + the toGateHistoryRow mapper: a REJECTED row is returned with its
//           durationMs/gateCap/concurrentGates intact and passed:false (the whole point of this card — the
//           case the nudge/gate_status/gate_queue trio all drop), scoped to ONE project's rows only.
//   (e2e)   the REAL MCP tool `gate_history`, registered on the MANAGER surface only (never the worker's
//           pinned depth-1 surface — this is an investigative/trend read, not a live-op check), driven
//           against a REAL router/client. A caller scoped to project P1 gets ONLY P1's rows — a foreign
//           project's rows are never returned at all (stronger than gate_queue's own field-level
//           redaction: there is nothing to redact because there is nothing foreign in the payload), and
//           the foreign project's task title never appears anywhere in the JSON.
//   (card 3aec1df6, CORRECTED by card eb9348b0) a real `build_gate` event's own detail_json never carries
//           `failingTest` — that stays true, and the row now carries `opId`, the reachability key to the
//           FULLER diagnostic (`phase`/`stderrTail`/`outputTail`/`exitCode`) that still lives only behind
//           `gate_status(opId)`. But the row's own `failingTest` is NO LONGER unconditionally `null`: the
//           mapper also reads the `pending_gate_ops.verdict_payload_json` this tool ALREADY LEFT JOINs in
//           (card 6ca4b1a0, for `emitCompareReduced`) — `gateDetail.failingTest`, when a "fail" verdict
//           settled with one — at zero extra JOIN cost, so a caller scanning `gate_history` pages for
//           "has this test failed before" gets a real answer for the majority of merge rejections without
//           a per-row pivot. The (unit)/(e2e) blocks above prove the MAPPER against a synthetic fixture,
//           including the NEGATIVE CONTROLS (a pass verdict, a row with no matching tombstone at all) that
//           prove this never fabricates a value; the (e2e, REAL WRITE PATH) block below drives an ACTUAL
//           rejected merge through the REAL `confirmWorkerMergeTracked` — the only way to prove the
//           production `evt("build_gate", {opId: thisOpId, ...})` call site AND the real `onSettle`
//           verdict-payload write both actually happen (a synthetic-fixture test would stay green even if
//           either broke — caught live: removing `opId: thisOpId` from the real code and rerunning left
//           every fixture-driven check above GREEN, since seed() writes detail_json directly and never
//           calls the production code at all).
//   (card 3a6f04cc) a CANCELLED worker-gate op used to be misreported as `outcome:"reject"` — the two
//           disagreed with `gate_status`, which correctly reported `outcome:"cancelled"`. Fixed at the
//           mapper (`gateOutcomeFromDetail` now checks `detail.cancelled` FIRST) and widened with a new
//           `gateRan` bit (whether a gate PROCESS actually spawned, so a reused/never-admitted row is
//           excludable from a duration series). The "(unit, card 3a6f04cc)" block below proves the mapper
//           against synthetic fixtures for all three ambiguous shapes (cancelled-while-queued, cancelled-
//           while-running, a reused merge self-check) PLUS a pre-fix-shaped historical row (no `gateSpawned`
//           stamp at all) to prove the fallback derivation, not just the new explicit stamp. The
//           "(e2e, REAL WRITE PATH, card 3a6f04cc)" block below is the DoD's positive control: it drives an
//           ACTUAL `gate_cancel` on a genuinely QUEUED `runWorkerGate` op, and a REAL rejection on a
//           sibling op, through the production code paths — proving the two rows are now distinguishable at
//           the source, not just at the mapper.
//   (card 6ca4b1a0) `gate_history` rows now also carry `emitCompareReduced`/`emitCompareIdenticalCount`/
//           `emitCompareTestFiles` — the SAME emit-compare-reduction facts `gate_status(opId)` already
//           exposes, so a duration series built from THIS table can finally separate a ~30s reduced merge
//           gate from a ~14min full one (a measured 12.9x bimodal gap with zero observations inside it).
//           Sourced from `pending_gate_ops.verdict_payload_json`, NOT the raw `build_gate` event's own
//           detail — that event only ever stamps `emitCompareReduced` when `true` (a conditional spread),
//           never an explicit `false`, so it alone cannot distinguish "genuinely full run" from "reduction
//           never computed". The "(unit, card 6ca4b1a0)" block below proves the mapper against synthetic
//           `pending_gate_ops` fixtures for all FOUR shapes: the changed-test-files arm (`identicalCount:0`
//           is VACUOUS there — nothing to compare, not "nothing found"), the emit-identity arm
//           (`identicalCount` informative, `testFiles:[]`), an explicit `false` (a real gate proven NOT
//           reduced — the positive control, never conflated with "nothing to report"), and a row with no
//           matching `pending_gate_ops` tombstone at all (reads back `null`, never a fabricated `false`).
//   (card b480dda9) a batched merge's OWN gate can genuinely pass while the whole batch still lands ZERO
//           branches — main advanced mid-gate, so the assembled tree went stale before its post-gate
//           fast-forward, and every candidate fell back to its own individual gate. That forfeit is
//           recorded as a SEPARATE `batch_merge_forfeited` event `GATE_HISTORY_KINDS` (still, deliberately)
//           excludes — so before this card an operator reading history saw an ordinary green K=N batch row
//           for a run that landed nothing. Fixed as an ANNOTATION on the SAME row (never a second row):
//           `batchForfeited` reads `true` when a sibling `batch_merge_forfeited` event shares this row's
//           own `opId`, sourced via a correlated subquery (db.ts's `listGateEvents`), while `outcome`/
//           `passed`/`branchCount` all stay exactly what the genuine pass looked like. The "(unit, card
//           b480dda9)" checks below prove fixture (6) — a passing batch with a sibling forfeit event —
//           reads `batchForfeited:true` with its verdict fields untouched, AND that every OTHER batch
//           shape from card 10fd660b's own fixtures (passing, rejected, dropped-branch, legacy, solo) reads
//           `batchForfeited:false` — the DoD's own positive control that an ordinary batch's rendering
//           never changes.
//   (card 55cd3538) card 19256231's `GateDescriptor.fallbackOfBatchOpId` (and its `gate_queue` echo) only
//           identifies a batch's own per-branch fallback merge while that row is LIVE — the moment it
//           drains, the attribution is gone. This card stamps the SAME id durably onto the fallback
//           confirm's own `orchestration_events` row (`confirmWorkerMerge`'s `evt` closure,
//           sessions/service.ts — the identical "merged in here, not at each call site" pattern `opId`
//           already uses) and surfaces it as `gate_history[].fallbackOfBatchOpId`, so a post-hoc reader
//           can still answer "which batch spawned this merge?" long after the live row is gone. The
//           "(unit, card 55cd3538)" checks below prove the mapper against a fallback-confirm fixture
//           (positive control: the real batch opId round-trips) alongside the DoD's required negative
//           controls: the batch's OWN gate row never carries it, an ordinary solo merge with no batch
//           involvement reads null, every other batch-family shape (rejected/dropped/legacy/forfeited)
//           reads null, and a pre-existing legacy row predating the field reads null rather than a
//           fabricated value.
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/gate-history.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { waitUntil } from "./_wait.mjs";
import { registerForCleanup } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-gh-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

const GIT_ID = "-c user.email=gh@loom -c user.name=gh";
const now = new Date().toISOString();

function makeRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# gh\n");
  execSync(`git init -q && git config user.email gh@loom && git config user.name gh`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}

// Card e082bf4d: confirmWorkerMergeTracked can legitimately degrade to the async {settled:false, op}
// pending path under host contention instead of settling inline — mirrors gate-status.mjs's own
// settleMergeEitherPath helper so this test tolerates either shape without a slow, flaky fixed wait.
async function settleMergeEitherPath(sessions, r, label) {
  if (r.settled) return { opId: r.value.opId, value: r.value, viaAsync: false };
  const opId = r.op.opId;
  await waitUntil(() => (sessions.gateStatus(opId).state === "settled" ? true : undefined), { timeoutMs: 20_000, label: `${label}: async merge op to settle` });
  return { opId, value: undefined, viaAsync: true };
}

function seed(db) {
  // A short random suffix (not just Date.now()) keeps P1/P2 unique across the two blocks below even when
  // both call seed() within the same millisecond on a fast host — the same DB file backs both blocks
  // (one process, one LOOM_HOME), so a collision here would silently mix one block's rows into the other.
  const uniq = randomUUID().slice(0, 8);
  const P1 = `gh-own-${Date.now()}-${uniq}`, P2 = `gh-foreign-${Date.now()}-${uniq}`;
  db.insertProject({ id: P1, name: "Own Project", repoPath: `/tmp/${P1}`, vaultPath: `/tmp/${P1}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.insertProject({ id: P2, name: "Foreign Project", repoPath: `/tmp/${P2}`, vaultPath: `/tmp/${P2}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  const a1 = `${P1}-a1`, a2 = `${P2}-a2`;
  db.insertAgent({ id: a1, projectId: P1, name: "dev-1", startupPrompt: "", position: 0 });
  db.insertAgent({ id: a2, projectId: P2, name: "dev-2", startupPrompt: "", position: 0 });
  const t1 = `${P1}-task`, t2 = `${P2}-task`;
  db.insertTask({ id: t1, projectId: P1, title: "Own project task title", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertTask({ id: t2, projectId: P2, title: "Foreign project task title — must never leak", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const mgr1 = `${P1}-mgr`;
  db.insertSession({ id: mgr1, projectId: P1, agentId: a1, engineSessionId: null, title: null, cwd: `/tmp/${P1}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const w1 = `${P1}-wkr`, w2 = `${P2}-wkr`;
  db.insertSession({ id: w1, projectId: P1, agentId: a1, engineSessionId: null, title: null, cwd: `/tmp/${P1}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t1, worktreePath: `/tmp/${P1}-wt`, branch: "loom/p1-branch" });
  db.insertSession({ id: w2, projectId: P2, agentId: a2, engineSessionId: null, title: null, cwd: `/tmp/${P2}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t2, worktreePath: `/tmp/${P2}-wt`, branch: "loom/p2-branch" });

  // A HISTORICAL merge gate on P1 (card 753d9911 DIRECTIVE #4) — inserted FIRST so its insertion-order
  // `seq` (never-reused monotonic, what `listGateEvents` actually orders newest-first BY, not `ts`) is the
  // OLDEST of P1's three rows, matching the `ts` below and keeping the other two rows' pre-existing
  // newest-first ordering assertions correct. This is the shape every row recorded BEFORE
  // concurrentGatesMax shipped (card c6750500) actually has — durationMs/gateCap/concurrentGates present,
  // concurrentGatesMax simply ABSENT from detail_json entirely (never backfilled).
  db.appendEvent({
    id: randomUUID(), ts: new Date(Date.now() - 4000).toISOString(), managerSessionId: mgr1, workerSessionId: w1,
    taskId: t1, kind: "build_gate",
    detail: { passed: true, durationMs: 45000, gateCap: 2, concurrentGates: 1 },
  });
  // A PASSED merge gate on P1.
  db.appendEvent({
    id: randomUUID(), ts: new Date(Date.now() - 3000).toISOString(), managerSessionId: mgr1, workerSessionId: w1,
    taskId: t1, kind: "build_gate",
    detail: { passed: true, durationMs: 61234, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 1 },
  });
  // A REJECTED merge gate on P1 — the case this whole card is about: durationMs/gateCap/concurrentGates
  // are recorded on a rejection too (evt() fires unconditionally, before any pass/fail branch).
  // Card 3aec1df6: a REAL `build_gate` event NEVER carries `failingTest`/`phase` in its own detail_json
  // (see service.ts's `evt("build_gate", ...)` call sites — only `opId`/`passed`/timing/concurrency) — the
  // rich diagnostic is written to the SEPARATE `merge_rejected` event `GATE_HISTORY_KINDS` excludes, and
  // (since 9f6598dd) to `pending_gate_ops.verdict_payload_json`, reachable via `gate_status(opId)`. The
  // fixture below now matches that shape: `opId` only, no inline `failingTest` — and a matching
  // `pending_gate_ops` row is seeded further down so the opId this row carries actually resolves.
  const rejectedOpId = randomUUID();
  db.appendEvent({
    id: randomUUID(), ts: new Date(Date.now() - 2000).toISOString(), managerSessionId: mgr1, workerSessionId: w1,
    taskId: t1, kind: "build_gate",
    detail: { opId: rejectedOpId, passed: false, durationMs: 84567, gateCap: 2, concurrentGates: 2, concurrentGatesMax: 2 },
  });
  // A gate on the FOREIGN project P2 — must never surface for a P1 caller.
  db.appendEvent({
    id: randomUUID(), ts: new Date(Date.now() - 1000).toISOString(), managerSessionId: `${P2}-mgr`, workerSessionId: w2,
    taskId: t2, kind: "build_gate",
    detail: { passed: true, durationMs: 12345, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 1 },
  });

  // The DURABLE tombstone the rejected row's `opId` above points at — mirrors what
  // `confirmWorkerMergeTracked`'s onSettle actually writes via `deriveMergeGateVerdict` (card 9f6598dd) for
  // a real rejected merge: a settled "merge" row carrying `gateDetail.failingTest`/`stderrTail`. This is
  // the reachability chain's OTHER end — `gate_status(rejectedOpId)` must resolve to this.
  db.insertPendingGateOp({
    opId: rejectedOpId, kind: "merge", key: `merge:${w1}`, ownerSessionId: mgr1,
    projectId: P1, taskId: t1, branch: "loom/p1-branch",
    startedAt: new Date(Date.now() - 2500).toISOString(), state: "pending", surfacedPending: false,
  });
  db.settlePendingGateOp(rejectedOpId, {
    kind: "fail",
    payload: {
      gateDetail: { phase: "test", failedStep: "pnpm test", failingTest: "gate-history.mjs", exitCode: 1, timedOut: false, stderrTail: "--- gate output tail ---\nExpected 1 to equal 2" },
      outputTail: "--- gate output tail ---\nExpected 1 to equal 2",
      settledAt: new Date().toISOString(), totalDurationMs: 84567,
    },
  });

  return { P1, P2, mgr1, w1, w2, t1, t2, rejectedOpId };
}

// ── (unit) Db.listGateEvents + toGateHistoryRow — rejected rows survive, cross-project scoped ────────────
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const { P1, P2, rejectedOpId } = seed(db);

    const page = db.listGateEvents({ projectId: P1, limit: 100, offset: 0 });
    check("(unit) total reflects ONLY P1's 3 rows (never P2's)", page.total === 3);
    check("(unit) all 3 P1 rows returned", page.items.length === 3);

    const rejected = page.items.find((r) => r.outcome === "reject");
    const passed = page.items.find((r) => r.durationMs === 61234);
    const historical = page.items.find((r) => r.durationMs === 45000);
    check("(unit) a REJECTED row IS returned at all (the whole point of this card)", !!rejected);
    check("(unit) the rejected row has passed:false (boolean derived from outcome)", rejected?.passed === false);
    check("(unit) the rejected row STILL carries durationMs (recorded unconditionally, not passed-only)", rejected?.durationMs === 84567);
    check("(unit) the rejected row carries gateCap/concurrentGates/concurrentGatesMax too", rejected?.gateCap === 2 && rejected?.concurrentGates === 2 && rejected?.concurrentGatesMax === 2);
    // Card eb9348b0 (supersedes 3aec1df6's original "always null" shape): the raw `build_gate` event
    // still never carries `failingTest` inline (see the fixture's own comment above), but the mapper now
    // ALSO reads the already-joined `pending_gate_ops.verdict_payload_json` this fixture seeds below with
    // `gateDetail.failingTest: "gate-history.mjs"` — so the row recovers it for free.
    check("(unit) the rejected row's failingTest IS recovered from the joined verdict payload (card eb9348b0)", rejected?.failingTest === "gate-history.mjs");
    check("(unit) the rejected row carries opId — the reachability key to gate_status (card 3aec1df6)", rejected?.opId === rejectedOpId);
    check("(unit) a row whose detail never stamped opId reads back opId:null (the passed row)", passed?.opId === null);
    check("(unit) the passed row has passed:true and its own durationMs/gateCap/concurrentGates/concurrentGatesMax", passed?.passed === true && passed?.durationMs === 61234 && passed?.gateCap === 2 && passed?.concurrentGates === 1 && passed?.concurrentGatesMax === 1);
    check("(unit) enrichment (branch / workerLabel, composed from agent+task title) is present for an OWN-project row", passed?.branch === "loom/p1-branch" && passed?.workerLabel === "dev-1 · Own project task title");
    check("(unit) the foreign project's task title never appears in a P1-scoped page", !JSON.stringify(page).includes("Foreign project task title"));
    // Card 3a6f04cc: a real rejection/pass/historical row (none of them reused or cancelled) reads
    // gateRan:true — a process genuinely spawned for every one of these.
    check("(unit, card 3a6f04cc) a REJECTED row's gateRan is true (a real process spawned and failed)", rejected?.gateRan === true);
    check("(unit, card 3a6f04cc) a PASSED row's gateRan is true", passed?.gateRan === true);

    // DIRECTIVE #4: the HISTORICAL shape — a row recorded before concurrentGatesMax shipped. Its
    // durationMs/gateCap/concurrentGates must stay intact while concurrentGatesMax comes back null —
    // this is the shape real historical data actually has, so it's the one that needs the assertion,
    // not the always-populated case the other two rows already cover.
    check("(unit) a HISTORICAL row (no concurrentGatesMax in its detail) IS returned", !!historical);
    check("(unit) the historical row's durationMs/gateCap/concurrentGates are intact", historical?.durationMs === 45000 && historical?.gateCap === 2 && historical?.concurrentGates === 1);
    check("(unit) the historical row's concurrentGatesMax comes back null (never backfilled), not 0 or undefined", historical?.concurrentGatesMax === null);
    check("(unit) the historical row's opId also reads back null (a row from before this field shipped)", historical?.opId === null);
    check("(unit, card 3a6f04cc) the HISTORICAL row's gateRan is STILL true — no backfill gap for this field, unlike concurrentGatesMax", historical?.gateRan === true);

    // Negative control: an unscoped read (no projectId) DOES see both — proves the P1-only result above
    // is the scoping filter actually working, not an accidental absence of P2's row altogether.
    const all = db.listGateEvents({ limit: 100, offset: 0 });
    check("(negative control) an UNSCOPED read sees all 4 rows across both projects", all.total === 4);

    // Pagination: limit:1 should clamp to exactly 1 item, newest first (the rejected row, inserted last).
    const paged = db.listGateEvents({ projectId: P1, limit: 1, offset: 0 });
    check("(unit) limit:1 returns exactly 1 item", paged.items.length === 1 && paged.limit === 1);
    check("(unit) newest-first ordering: the rejected (later) row comes first", paged.items[0].outcome === "reject");
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

// ── (unit, card 3a6f04cc) outcome:"cancelled" + gateRan — the mapper, against synthetic fixtures shaped
// EXACTLY like the four real producer shapes (see gateOutcomeFromDetail/gateRanFromDetail's own docs).
// A cancelled row must NEVER read outcome:"reject" (the defect), and must be DISTINGUISHABLE from a real
// rejection on the SAME `outcome` field — the two are asserted side by side below. ─────────────────────
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const P = `gh-cancel-${Date.now()}-${randomUUID().slice(0, 8)}`;
    db.insertProject({ id: P, name: "Cancel Fixtures", repoPath: `/tmp/${P}`, vaultPath: `/tmp/${P}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    const a = `${P}-a`;
    db.insertAgent({ id: a, projectId: P, name: "dev", startupPrompt: "", position: 0 });
    const t = `${P}-task`;
    db.insertTask({ id: t, projectId: P, title: "Cancel fixtures task", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const mgr = `${P}-mgr`, w = `${P}-wkr`;
    db.insertSession({ id: mgr, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertSession({ id: w, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t, worktreePath: `/tmp/${P}-wt`, branch: "loom/cancel-branch" });

    // (1) Cancelled WHILE QUEUED — the exact shape service.ts's `evt({cancelled:true, ...})` catch site
    // stamps for a `GateCancelledError` thrown BEFORE admission: no `durationMs` (nothing was ever timed),
    // explicit `gateSpawned:false`. Mirrors the card's own specimen op 4e4ffba4.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 4000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "worker_gate",
      detail: { cancelled: true, cancelKind: "manual", cancelDetail: "cancelled by manager X via gate_cancel", gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0, gateSpawned: false },
    });
    // (2) Cancelled WHILE RUNNING — a process genuinely spawned and ran for a while before being killed;
    // carries a real `durationMs` and NO explicit `gateSpawned` stamp, proving the FALLBACK derivation
    // (durationMs presence on a cancelled row) reads it correctly without the new field.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 3000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "worker_gate",
      detail: { cancelled: true, cancelKind: "manual", gateCap: 1, concurrentGates: 1, concurrentGatesMax: 1, durationMs: 543 },
    });
    // (3) A REUSED merge self-check — `build_gate` with `reused:true` (pre-existing field) AND the new
    // explicit `gateSpawned:false` stamp — this is Codescape's op 37629df2 sibling case: a near-zero
    // durationMs that reflects bookkeeping overhead, not real gate work.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 2000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "build_gate",
      detail: { passed: true, durationMs: 2, gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0, reused: true, reusedOpId: "some-prior-op", gateSpawned: false },
    });
    // (4) LEGACY-SHAPED cancelled row — `cancelled:true` with NEITHER `gateSpawned` NOR `durationMs` at
    // all (a bare minimal shape, predating both the new stamp and any duration on the queued-cancel site).
    // Proves the fallback still resolves outcome correctly even with the least information available.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 1000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "worker_gate",
      detail: { cancelled: true },
    });
    // (5) A REAL rejection, for side-by-side comparison — must remain outcome:"reject", never "cancelled".
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 500).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "worker_gate",
      detail: { passed: false, durationMs: 9999, gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0, failingTest: "some.mjs" },
    });

    const page = db.listGateEvents({ projectId: P, limit: 100, offset: 0 });
    check("(unit, card 3a6f04cc) all 5 fixture rows returned", page.items.length === 5);
    // Fixtures (1) and (4) share durationMs:null (neither was ever timed) — distinguished by
    // concurrentGates: (1) stamps it (0, a real number), (4) never stamps it at all (reads back null).
    const queuedCancel = page.items.find((r) => r.durationMs === null && r.concurrentGates === 0);
    const legacyCancel = page.items.find((r) => r.durationMs === null && r.concurrentGates === null);
    const runningCancel = page.items.find((r) => r.durationMs === 543);
    const reused = page.items.find((r) => r.durationMs === 2);
    const realReject = page.items.find((r) => r.durationMs === 9999);
    check("(unit, card 3a6f04cc) precondition: all 5 fixtures resolved to 5 DISTINCT rows (the finders above didn't collide)", new Set([queuedCancel, legacyCancel, runningCancel, reused, realReject]).size === 5 && [queuedCancel, legacyCancel, runningCancel, reused, realReject].every(Boolean));
    check("(unit, card 3a6f04cc) (1) is a genuine worker-gate row with normal enrichment intact (branch/workerLabel/gateType/gateCap)", queuedCancel?.gateType === "worker" && queuedCancel?.gateCap === 1 && queuedCancel?.branch === "loom/cancel-branch" && queuedCancel?.workerLabel === "dev · Cancel fixtures task");

    check("(unit, card 3a6f04cc) (1) cancelled-while-queued: outcome is \"cancelled\", NEVER \"reject\" — THE DEFECT", queuedCancel?.outcome === "cancelled");
    check("(unit, card 3a6f04cc) (1) cancelled-while-queued: passed:false (not a pass, but see the tool description — never read as a rejection)", queuedCancel?.passed === false);
    check("(unit, card 3a6f04cc) (1) cancelled-while-queued: gateRan is false — no process ever spawned (explicit gateSpawned:false stamp)", queuedCancel?.gateRan === false);
    check("(unit, card 3a6f04cc) (1) cancelled-while-queued: durationMs is null — nothing was ever timed", queuedCancel?.durationMs === null);

    check("(unit, card 3a6f04cc) (2) cancelled-while-running: outcome is \"cancelled\"", runningCancel?.outcome === "cancelled");
    check("(unit, card 3a6f04cc) (2) cancelled-while-running: gateRan is TRUE (fallback derivation) — a process DID spawn and run before being killed", runningCancel?.gateRan === true);
    check("(unit, card 3a6f04cc) (2) cancelled-while-running: durationMs is preserved (543)", runningCancel?.durationMs === 543);

    check("(unit, card 3a6f04cc) (3) reused self-check: outcome is still \"pass\" (reuse is orthogonal to outcome)", reused?.outcome === "pass");
    check("(unit, card 3a6f04cc) (3) reused self-check: gateRan is false — no process spawned at merge time (explicit gateSpawned:false stamp)", reused?.gateRan === false);
    check("(unit, card 3a6f04cc) (3) reused self-check: durationMs (2ms) reflects bookkeeping, not real gate work — exactly what gateRan:false exists to flag", reused?.durationMs === 2);

    check("(unit, card 3a6f04cc) (4) legacy-shaped cancel (no gateSpawned, no durationMs) STILL reads outcome:\"cancelled\", never \"reject\"", legacyCancel?.outcome === "cancelled");
    check("(unit, card 3a6f04cc) (4) legacy-shaped cancel: gateRan falls back to false (cancelled + no durationMs)", legacyCancel?.gateRan === false);

    check("(unit, card 3a6f04cc) (5) a REAL rejection stays outcome:\"reject\" — distinguishable from all four cancelled/reused rows above", realReject?.outcome === "reject");
    check("(unit, card 3a6f04cc) (5) a REAL rejection has gateRan:true", realReject?.gateRan === true);

    // THE CORE DELIVERABLE: side by side, a cancellation and a rejection are now genuinely distinguishable
    // on `outcome` — before this fix both queuedCancel/runningCancel/legacyCancel AND realReject would all
    // have read outcome:"reject", indistinguishable from each other.
    const outcomes = page.items.map((r) => r.outcome).sort();
    check("(unit, card 3a6f04cc) THE DELIVERABLE: 3 distinct \"cancelled\" rows + 1 \"pass\" (reused) + 1 \"reject\" — never 4x \"reject\"", JSON.stringify(outcomes) === JSON.stringify(["cancelled", "cancelled", "cancelled", "pass", "reject"]));
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

// ── (e2e, MCP) the REAL gate_history tool — manager-only, project-scoped, over a REAL router/client ──────
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const { P1, P2, mgr1, w1, rejectedOpId } = seed(db);

    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {});
    const router = new OrchestrationMcpRouter(db, sessions);

    const connect = async (sessionId, role) => {
      const server = router.buildServer(sessionId, role);
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await server.connect(serverT);
      const client = new Client({ name: `gate-history-${sessionId}`, version: "0" });
      await client.connect(clientT);
      return { server, client, call: async (name, args) => JSON.parse((await client.callTool({ name, arguments: args ?? {} })).content[0].text) };
    };

    const mgr = await connect(mgr1, "manager");
    check("(e2e, MCP) gate_history IS registered on the manager's own MCP surface", Object.keys(mgr.server._registeredTools).includes("gate_history"));

    const result = await mgr.call("gate_history");
    check("(e2e, MCP) gate_history: total/items reflect ONLY P1's 3 rows", result.total === 3 && result.items.length === 3);
    const rejectedRow = result.items.find((r) => r.outcome === "reject");
    check("(e2e, MCP) gate_history: the rejected row IS returned, passed:false, durationMs intact", !!rejectedRow && rejectedRow.passed === false && rejectedRow.durationMs === 84567);
    check("(e2e, MCP) gate_history: nextOffset is null (nothing more to page)", result.nextOffset === null);

    // ── Card 3aec1df6 (reachability), corrected by card eb9348b0 (failingTest itself is now recovered) ──
    // gate_history's own row now recovers failingTest for free (card eb9348b0), from the SAME joined
    // verdict payload the fixture seeded via insertPendingGateOp/settlePendingGateOp above — no pivot
    // needed for THIS field any more.
    check("(e2e, MCP) gate_history's own row recovers failingTest from the joined verdict payload (card eb9348b0)", rejectedRow.failingTest === "gate-history.mjs");
    check("(e2e, MCP) the opId IS still present on the row (the reachability key to the FULLER diagnostic)", rejectedRow.opId === rejectedOpId);
    // The FULLER diagnostic (phase/stderrTail/outputTail/exitCode/etc.) still lives only behind
    // gate_status(opId) — feeding that exact opId to the REAL gate_status tool resolves the SAME op.
    const statusResult = await mgr.call("gate_status", { opId: rejectedRow.opId });
    check("(e2e, MCP) AFTER the pivot: gate_status(opId) resolves the SAME op — state:settled, gateType:merge, passed:false", statusResult.state === "settled" && statusResult.gateType === "merge" && statusResult.passed === false);
    check("(e2e, MCP) gate_status(opId) carries the SAME failing test gate_history's row now also recovers", statusResult.gateDetail?.failingTest === "gate-history.mjs");
    check("(e2e, MCP) gate_status(opId) carries the output tail — the fuller diagnostic gate_history's row still cannot", statusResult.gateDetail?.stderrTail === "--- gate output tail ---\nExpected 1 to equal 2" && statusResult.outputTail === "--- gate output tail ---\nExpected 1 to equal 2");
    check("(e2e, MCP CROSS-PROJECT CHECK) the foreign project's id/name/task title never appear anywhere in the response", !JSON.stringify(result).includes(P2) && !JSON.stringify(result).includes("Foreign Project") && !JSON.stringify(result).includes("Foreign project task title"));

    // DIRECTIVE #4, over the REAL MCP tool: the historical row (no concurrentGatesMax stamped) comes back
    // with concurrentGatesMax:null while its durationMs/gateCap/concurrentGates stay intact — and a
    // CURRENT row's concurrentGatesMax is a real number, not null, so the two are visibly distinguishable.
    const historicalRow = result.items.find((r) => r.durationMs === 45000);
    const currentRow = result.items.find((r) => r.durationMs === 61234);
    check("(e2e, MCP) the historical row IS returned with concurrentGatesMax:null (never backfilled)",
      !!historicalRow && historicalRow.concurrentGatesMax === null && historicalRow.gateCap === 2 && historicalRow.concurrentGates === 1);
    check("(e2e, MCP) a CURRENT row's concurrentGatesMax is a real number, distinguishing it from the historical null",
      !!currentRow && currentRow.concurrentGatesMax === 1);

    // Pagination round-trip via the tool itself, all 3 rows, newest-first: rejected, passed(61234), historical(45000).
    const firstPage = await mgr.call("gate_history", { limit: 1, offset: 0 });
    check("(e2e, MCP) limit:1 returns exactly 1 item with a non-null nextOffset", firstPage.items.length === 1 && firstPage.nextOffset === 1 && firstPage.items[0].outcome === "reject");
    const secondPage = await mgr.call("gate_history", { limit: 1, offset: firstPage.nextOffset });
    check("(e2e, MCP) paging via nextOffset reaches the SECOND row (still non-null, a third remains)", secondPage.items.length === 1 && secondPage.nextOffset === 2 && secondPage.items[0].durationMs === 61234);
    const thirdPage = await mgr.call("gate_history", { limit: 1, offset: secondPage.nextOffset });
    check("(e2e, MCP) paging reaches the THIRD (historical) row, nextOffset now null", thirdPage.items.length === 1 && thirdPage.nextOffset === null && thirdPage.items[0].durationMs === 45000);
    await mgr.client.close();

    // Role gate: gate_history is a MANAGER-ONLY read (an investigative trend tool, not a live-op check a
    // depth-1 worker needs) — confirm it's absent from the worker's pinned surface and the pinned set is
    // otherwise UNCHANGED (mgmt-surface.mjs / my-context-gate.mjs / idle-report.mjs / inbox-pull.mjs /
    // orch-scope.mjs pin the exact 7-tool list: {directive_status, gate_cancel, gate_queue, gate_status, my_context,
    // run_gate, worker_report} — this card must not silently grow that list).
    const wkr = await connect(w1, "worker");
    const wTools = Object.keys(wkr.server._registeredTools);
    check("(e2e, MCP) gate_history is NOT on the worker's surface", !wTools.includes("gate_history"));
    check("(e2e, MCP) worker surface is STILL EXACTLY the pinned 12-tool set (8 base + the 4 named-job tools of cluster card 2; unchanged by this card)",
      wTools.slice().sort().join(",") === "directive_status,gate_cancel,gate_queue,gate_status,job_cancel,job_list,job_result,job_run,my_context,park_me,run_gate,worker_report");
    await wkr.client.close();
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

// ── (e2e, REAL WRITE PATH) drives an ACTUAL rejected merge through the REAL confirmWorkerMergeTracked —
// the only block in this file that exercises service.ts's own `evt("build_gate", {opId: thisOpId, ...})`
// call site, not a synthetic detail_json fixture. Every check above this point proves the MAPPER
// (toGateHistoryRow reads `detail.opId` correctly); this proves the PRODUCER actually writes it. Caught
// live during development: temporarily reverting `opId: thisOpId` at that call site left every
// fixture-driven check in this file GREEN, because seed() never calls production code at all — this block
// is what would have gone RED. ──────────────────────────────────────────────────────────────────────────
{
  const dbs = [];
  const worktrees = [];
  try {
    const P = `gh-realpath-${Date.now()}`;
    const repo = path.join(os.tmpdir(), `${P}-repo`);
    makeRepo(repo);
    registerForCleanup(repo);
    const db = new Db();
    dbs.push(db);
    db.insertProject({ id: P, name: "GH-REALPATH", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    db.insertAgent({ id: `${P}-dev`, projectId: P, name: "t", startupPrompt: "", position: 0 });
    const taskId = `${P}-task`, workerId = `${P}-wkr`, mgrId = `${P}-mgr`;
    db.insertTask({ id: taskId, projectId: P, title: "GH-REALPATH-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const { worktreePath, branch } = await createWorktree(repo, P, taskId);
    worktrees.push(worktreePath);
    fs.writeFileSync(path.join(worktreePath, "feat.txt"), "work\n");
    commitAll(worktreePath, "feat", GIT_ID);
    db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch });

    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const richFailGate = async () => ({
      passed: false, failedStep: "pnpm test", failedStatus: 1, failedSignal: null, failedTimedOut: false,
      outputTail: "FAIL  real_path_test.mjs", failingTest: "real_path_test.mjs",
      steps: [{ step: "pnpm test", durationMs: 900, status: 1 }],
    });
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { runGate: richFailGate });

    const r = await sessions.confirmWorkerMergeTracked(mgrId, workerId);
    const { opId, viaAsync } = await settleMergeEitherPath(sessions, r, "e2e real write path");
    if (!viaAsync) {
      check("(e2e, REAL WRITE PATH) confirmWorkerMergeTracked settled INLINE this run, merged:false (a real rejection)", r.ok === true && r.value.merged === false);
    }

    const page = db.listGateEvents({ projectId: P, limit: 10, offset: 0 });
    const row = page.items.find((x) => x.outcome === "reject");
    check("(e2e, REAL WRITE PATH) the REAL confirmWorkerMergeTracked call produced a rejected gate_history row", !!row);
    check("(e2e, REAL WRITE PATH — THE ACTUAL FIX) that row's opId, read back through the REAL db.listGateEvents, equals the REAL op's opId", row?.opId === opId);
    // Card eb9348b0: proves the RECOVERY, not just the mapper, against PRODUCTION code — the same real
    // `confirmWorkerMergeTracked` call that writes the raw `build_gate` event (with no inline failingTest)
    // also settles the `pending_gate_ops` tombstone (via `deriveMergeGateVerdict`'s `onSettle`) with a real
    // `gateDetail.failingTest`, so by the time this read runs, the row already recovers it.
    check("(e2e, REAL WRITE PATH) that row's failingTest IS recovered from the REAL settled verdict payload (card eb9348b0)", row?.failingTest === "real_path_test.mjs");

    const status = sessions.gateStatus(opId);
    check("(e2e, REAL WRITE PATH) feeding gate_history's REAL opId to the REAL gate_status resolves the SAME op", status.state === "settled" && status.gateType === "merge" && status.passed === false);
    check("(e2e, REAL WRITE PATH) gate_status(opId) carries the SAME REAL failing test this row's own failingTest now also recovers", status.gateDetail?.failingTest === "real_path_test.mjs");
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
    for (const wt of worktrees) try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── (e2e, REAL WRITE PATH, card 3a6f04cc) — THE DoD's POSITIVE CONTROL, THREE ARMS, THROUGH PRODUCTION
// CODE: drives an ACTUAL `gate_cancel` (cancelGateOp) on a genuinely QUEUED `runWorkerGate` op (never
// admitted, its `fn` never invoked — zero process risk, same guarantee gate-cancel.mjs proves at the
// semaphore layer), an ACTUAL `gate_cancel` on a genuinely RUNNING op that is cancelled BEFORE its first
// step ever spawns (Code Review finding [A] — the real race that made `gateRan` read `true` for a
// never-spawned run: admission alone is not proof a process spawned), and a REAL rejection — all landing
// through the exact `evt(...)` call sites this card touched in service.ts, not a synthetic detail_json
// fixture. Proves all three settle into DISTINGUISHABLE gate_history rows at the SOURCE. ────────────────
{
  const dbs = [];
  const worktrees = [];
  try {
    const P = `gh-realcancel-${Date.now()}`;
    const repo = path.join(os.tmpdir(), `${P}-repo`);
    makeRepo(repo);
    registerForCleanup(repo);
    const db = new Db();
    dbs.push(db);
    db.insertProject({ id: P, name: "GH-REALCANCEL", repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    // cap:2 (not the default 1) — `maxConcurrentGates` is daemon-GLOBAL (platform config), never a
    // per-project override (see config.ts's own doc) — worker1 (the ARM-2 holder) and worker3 (the ARM-3
    // running-cancel target) both need to be ADMITTED concurrently so worker3 can genuinely be "running"
    // when cancelled, while worker2 still queues behind them (fired only once both are admitted, below)
    // for ARM 1. Mirrors every other daemon test that needs cap>1 (gate-cancel.mjs, worker-run-gate.mjs).
    db.setPlatformConfig({ maxConcurrentGates: 2 });
    db.insertAgent({ id: `${P}-dev`, projectId: P, name: "t", startupPrompt: "", position: 0 });
    const mgrId = `${P}-mgr`;
    db.insertSession({ id: mgrId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

    // THREE real workers, each with its OWN worktree — worker1 + worker3 both hold a lane (cap:2);
    // worker2's own self-check genuinely QUEUES behind them (never admitted) until cancelled.
    const task1Id = `${P}-task1`, worker1Id = `${P}-wkr1`;
    db.insertTask({ id: task1Id, projectId: P, title: "GH-REALCANCEL-HOLDER", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const wt1 = await createWorktree(repo, P, task1Id);
    worktrees.push(wt1.worktreePath);
    db.insertSession({ id: worker1Id, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: wt1.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: task1Id, worktreePath: wt1.worktreePath, branch: wt1.branch });

    const task2Id = `${P}-task2`, worker2Id = `${P}-wkr2`;
    db.insertTask({ id: task2Id, projectId: P, title: "GH-REALCANCEL-QUEUED", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const wt2 = await createWorktree(repo, P, task2Id);
    worktrees.push(wt2.worktreePath);
    db.insertSession({ id: worker2Id, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: wt2.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: task2Id, worktreePath: wt2.worktreePath, branch: wt2.branch });

    const task3Id = `${P}-task3`, worker3Id = `${P}-wkr3`;
    db.insertTask({ id: task3Id, projectId: P, title: "GH-REALCANCEL-RUNNING", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const wt3 = await createWorktree(repo, P, task3Id);
    worktrees.push(wt3.worktreePath);
    db.insertSession({ id: worker3Id, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: wt3.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId: task3Id, worktreePath: wt3.worktreePath, branch: wt3.branch });

    // Worker1's injected gate holds forever until released. Worker3's injected gate reacts to the REAL
    // `cancelSignal` GateSemaphore.cancelRunning aborts — resolving with EXACTLY the shape
    // `runGateSequential` itself produces when a cancel lands before its first step (gate-runner.ts:658:
    // `steps:[]`, since `steps.push` only happens AFTER a step's own `runStep` returns) — this is the REAL
    // race from Code Review finding [A], reproduced by driving the REAL cancel signal, not by pre-baking
    // the outcome. Worker2's own gate must NEVER actually be invoked (cancelled while still queued).
    let releaseHolder;
    const holderP = new Promise((res) => { releaseHolder = res; });
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
      runGate: (_gate, worktreePath, _timeoutMs, _runStep, _envOverride, _allowExtend, cancelSignal) => {
        if (worktreePath === wt1.worktreePath) return holderP;
        if (worktreePath === wt3.worktreePath) {
          return new Promise((resolve) => {
            const settleCancelled = () => resolve({ passed: false, cancelled: true, failedStep: "pnpm test", steps: [] });
            if (cancelSignal?.aborted) { settleCancelled(); return; }
            cancelSignal?.addEventListener("abort", settleCancelled, { once: true });
          });
        }
        throw new Error(`worker2's gate must NEVER actually run — it was cancelled while queued (worktreePath=${worktreePath})`);
      },
      syncAttachBudgetMs: 300,
    });

    const first = await sessions.runWorkerGate(worker1Id);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) precondition: worker1's holder gate degrades to pending", first.settled === false);
    const op1Id = first.op.opId;
    await waitUntil(() => (sessions.gateStatus(op1Id).state === "running" ? true : undefined), { timeoutMs: 10_000, label: "op1 to admit (running)" });

    const third = await sessions.runWorkerGate(worker3Id);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) precondition: worker3's gate degrades to pending", third.settled === false);
    const op3Id = third.op.opId;
    await waitUntil(() => (sessions.gateStatus(op3Id).state === "running" ? true : undefined), { timeoutMs: 10_000, label: "op3 to admit (running)" });

    const second = await sessions.runWorkerGate(worker2Id);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) precondition: worker2's self-check degrades to pending (queued — cap:2 fully held by worker1+worker3)", second.settled === false);
    const op2Id = second.op.opId;
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) precondition: worker2's op is genuinely QUEUED", sessions.gateStatus(op2Id).state === "queued");

    // THE POSITIVE CONTROL, ARM 1: a real gate_cancel on the QUEUED op.
    const cancelResult = await sessions.cancelGateOp(mgrId, op2Id, { scope: { kind: "project" } });
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) cancelGateOp cancels the QUEUED op immediately, zero process risk", cancelResult.outcome === "cancelled" && cancelResult.phase === "queued" && cancelResult.gateType === "worker");
    await waitUntil(() => (sessions.gateStatus(op2Id).state === "settled" ? true : undefined), { timeoutMs: 10_000, label: "op2 to settle after cancel" });

    // THE POSITIVE CONTROL, ARM 3 (Code Review finding [A]'s own regression guard): a real gate_cancel on
    // the genuinely RUNNING op, whose injected gate reacts to the real cancel signal and settles with
    // ZERO steps run — the exact shape that used to read gateRan:true before this correction.
    const cancelRunningResult = await sessions.cancelGateOp(mgrId, op3Id, { scope: { kind: "project" } });
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A] REGRESSION GUARD) cancelGateOp cancels the RUNNING op (verified kill)", cancelRunningResult.outcome === "cancelled" && cancelRunningResult.phase === "running" && cancelRunningResult.gateType === "worker");
    await waitUntil(() => (sessions.gateStatus(op3Id).state === "settled" ? true : undefined), { timeoutMs: 10_000, label: "op3 to settle after running-cancel" });

    // THE POSITIVE CONTROL, ARM 2: release worker1's gate with a REAL failing result — a genuine
    // rejection, for side-by-side comparison against both cancellations above.
    releaseHolder({
      passed: false, failedStep: "pnpm test", failedStatus: 1, failedSignal: null, failedTimedOut: false,
      outputTail: "FAIL  real_cancel_test.mjs", failingTest: "real_cancel_test.mjs",
      steps: [{ step: "pnpm test", durationMs: 700, status: 1 }],
    });
    await waitUntil(() => (sessions.gateStatus(op1Id).state === "settled" ? true : undefined), { timeoutMs: 20_000, label: "op1 to settle after release" });

    // ALL THREE ARMS, PASTED SIDE BY SIDE — the deliverable the card's DoD asks for.
    const page = db.listGateEvents({ projectId: P, limit: 10, offset: 0 });
    const cancelledQueuedRow = page.items.find((r) => r.sessionId === worker2Id);
    const cancelledRunningRow = page.items.find((r) => r.sessionId === worker3Id);
    const rejectedRow = page.items.find((r) => r.sessionId === worker1Id);
    console.log("(e2e, REAL WRITE PATH, card 3a6f04cc) CANCELLED-WHILE-QUEUED row:", JSON.stringify(cancelledQueuedRow));
    console.log("(e2e, REAL WRITE PATH, card 3a6f04cc) CANCELLED-WHILE-RUNNING (zero steps) row:", JSON.stringify(cancelledRunningRow));
    console.log("(e2e, REAL WRITE PATH, card 3a6f04cc) REJECTED row:", JSON.stringify(rejectedRow));

    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the CANCELLED-WHILE-QUEUED row exists (a real worker-gate row)", !!cancelledQueuedRow && cancelledQueuedRow.gateType === "worker");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — THE FIX) the CANCELLED-WHILE-QUEUED row reads outcome:\"cancelled\", NEVER \"reject\"", cancelledQueuedRow?.outcome === "cancelled");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the CANCELLED-WHILE-QUEUED row's gateRan is false — its fn was NEVER invoked (zero process risk, proven above)", cancelledQueuedRow?.gateRan === false);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the CANCELLED-WHILE-QUEUED row's durationMs is null — nothing was ever timed", cancelledQueuedRow?.durationMs === null);

    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A] REGRESSION GUARD) the CANCELLED-WHILE-RUNNING row exists", !!cancelledRunningRow && cancelledRunningRow.gateType === "worker");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A] REGRESSION GUARD) outcome is \"cancelled\" (admission alone never made this a verdict)", cancelledRunningRow?.outcome === "cancelled");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A] REGRESSION GUARD, THE ACTUAL BUG) gateRan is FALSE — admission happened but ZERO steps ever spawned; before the correction this read true", cancelledRunningRow?.gateRan === false);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A]) durationMs is a REAL non-null number (admission-to-cancel time) despite gateRan:false — proving gateRan and durationMs answer genuinely different questions here", typeof cancelledRunningRow?.durationMs === "number" && cancelledRunningRow.durationMs !== null);

    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the REJECTED row exists and is a genuine failure", !!rejectedRow && rejectedRow.gateType === "worker");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the REJECTED row reads outcome:\"reject\" — DISTINGUISHABLE from both cancelled rows above", rejectedRow?.outcome === "reject");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the REJECTED row's gateRan is true — a real process spawned and failed", rejectedRow?.gateRan === true);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the REJECTED row carries its real failingTest (a worker row embeds it inline)", rejectedRow?.failingTest === "real_cancel_test.mjs");
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) the REJECTED row's durationMs is a real, non-null number", typeof rejectedRow?.durationMs === "number" && rejectedRow.durationMs > 0);

    // gate_status(opId) agrees with gate_history on all THREE ops — the two surfaces this card's DoD-1
    // requires never disagree again.
    const status2 = sessions.gateStatus(op2Id);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) gate_status AGREES with gate_history on the cancelled-while-queued op", status2.state === "settled" && status2.cancelled === true && status2.outcome === "cancelled");
    const status3 = sessions.gateStatus(op3Id);
    check("(e2e, REAL WRITE PATH, card 3a6f04cc — FINDING [A]) gate_status AGREES with gate_history on the cancelled-while-running op too", status3.state === "settled" && status3.cancelled === true && status3.outcome === "cancelled");
    const status1 = sessions.gateStatus(op1Id);
    // gate_status's own vocabulary is "fail" (PendingGateOpVerdictKind), NOT "reject" (GateOutcome) — the
    // two surfaces agree in MEANING (a real, non-passing verdict), never in literal string. Compared via
    // passed:false, the field both surfaces actually share.
    check("(e2e, REAL WRITE PATH, card 3a6f04cc) gate_status AGREES with gate_history on the rejected op (same meaning — passed:false — not the same outcome VOCABULARY: gate_status says \"fail\", gate_history says \"reject\")", status1.state === "settled" && status1.passed === false && status1.outcome === "fail");
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
    for (const wt of worktrees) try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ── (unit, card a0d1165c) transientRetried — the mapper, against synthetic fixtures shaped exactly like
// the two real producer shapes: a `build_gate` row (attempt 1 — never the transient-kill retry's own row)
// and a `build_gate_retry` row (the retry's OWN admission+verdict — see GateHistoryRow.transientRetried's
// own doc for why this is a SEPARATE row rather than a fold-onto-attempt-1 field like `retriedFile`/
// `retryPassed`). DoD-4 RED-HALF POLARITY: this proves BOTH directions — a `build_gate_retry` row reads
// transientRetried:true (the POSITIVE control: a broken check that always returns "no transient retry"
// would fail THIS assertion), and an ordinary `build_gate` row (even one that also failed) reads
// transientRetried:false (the negative control). DoD-3 MUTUAL EXCLUSION: a `build_gate` row carrying a
// non-null `retriedFile` (the single-file retry) still reads transientRetried:false — the two are never
// both truthy on the same row, proven side by side with the `build_gate_retry` row's own retriedFile:null. ─
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const P = `gh-transretry-${Date.now()}-${randomUUID().slice(0, 8)}`;
    db.insertProject({ id: P, name: "TransRetry Fixtures", repoPath: `/tmp/${P}`, vaultPath: `/tmp/${P}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    const a = `${P}-a`;
    db.insertAgent({ id: a, projectId: P, name: "dev", startupPrompt: "", position: 0 });
    const t = `${P}-task`;
    db.insertTask({ id: t, projectId: P, title: "TransRetry fixtures task", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const mgr = `${P}-mgr`, w = `${P}-wkr`;
    db.insertSession({ id: mgr, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertSession({ id: w, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t, worktreePath: `/tmp/${P}-wt`, branch: "loom/transretry-branch" });

    // (1) Attempt 1's own row — REJECTED (killed/timed out), the shape `build_gate` always carries before a
    // transient-kill retry ever starts. `null` retriedFile: the single-file retry never fired here either.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 3000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "build_gate",
      detail: { passed: false, durationMs: 4321, gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0 },
    });
    // (2) The retry's OWN row — `build_gate_retry`, PASSED. THE POSITIVE CONTROL.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 2000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "build_gate_retry",
      detail: { passed: true, durationMs: 5555, gateCap: 1, concurrentGates: 1, concurrentGatesMax: 1 },
    });
    // (3) An ordinary single-file-retry-assisted PASS — `build_gate` carrying a non-null `retriedFile`.
    // MUTUAL EXCLUSION: this must read transientRetried:false even though A retry did fire (the OTHER one).
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 1000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "build_gate",
      detail: { passed: true, durationMs: 777, gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0, retriedFile: "some-file", retryPassed: true },
    });

    const page = db.listGateEvents({ projectId: P, limit: 100, offset: 0 });
    check("(unit, card a0d1165c) all 3 fixture rows returned", page.items.length === 3);
    const attempt1Row = page.items.find((r) => r.durationMs === 4321);
    const retryRow = page.items.find((r) => r.durationMs === 5555);
    const singleFileRow = page.items.find((r) => r.durationMs === 777);
    check("(unit, card a0d1165c) precondition: all 3 fixtures resolved to 3 distinct rows", new Set([attempt1Row, retryRow, singleFileRow]).size === 3 && [attempt1Row, retryRow, singleFileRow].every(Boolean));

    check("(unit, card a0d1165c) (1) attempt 1's own reject row: transientRetried:false", attempt1Row?.transientRetried === false);
    check("(unit, card a0d1165c) (1) attempt 1's own reject row: retriedFile is null too — neither retry fired here", attempt1Row?.retriedFile === null);

    check("(unit, card a0d1165c — THE POSITIVE CONTROL) (2) a build_gate_retry row reads transientRetried:true — a broken check returning false here would fail this exact assertion", retryRow?.transientRetried === true);
    check("(unit, card a0d1165c) (2) the retry's own row still reads outcome:\"pass\" (its OWN verdict, independent of transientRetried flagging WHICH row this is)", retryRow?.outcome === "pass");
    check("(unit, card a0d1165c) (2) the retry's own row carries retriedFile:null — the single-file retry has no mechanism that emits this kind", retryRow?.retriedFile === null);

    check("(unit, card a0d1165c — MUTUAL EXCLUSION, DoD-3) (3) a single-file-retry-assisted pass reads transientRetried:false even though retriedFile is non-null — never both truthy on one row", singleFileRow?.transientRetried === false && singleFileRow?.retriedFile === "some-file");
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

// ── (unit, card 6ca4b1a0) emitCompareReduced/emitCompareIdenticalCount/emitCompareTestFiles — the mapper,
// against synthetic `pending_gate_ops` fixtures covering all FOUR shapes: the two arms of a genuine
// reduction (vacuous-vs-informative `identicalCount`), an explicit `false` (a real gate proven NOT
// reduced), and a row with no matching tombstone at all (must read `null`, never a fabricated `false`).
// Proves the mapper reads `pending_gate_ops.verdict_payload_json`, not the raw event's own `detail` — the
// producer side (service.ts actually stamping this into `verdict_payload_json` on a real merge) is already
// covered by this card's own DoD-1 note that the value is ALREADY persisted there, and by gate_status's
// own pre-existing tests; this block is scoped to gate_history's own new projection. ────────────────────
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const P = `gh-emitcompare-${Date.now()}-${randomUUID().slice(0, 8)}`;
    db.insertProject({ id: P, name: "EmitCompare Fixtures", repoPath: `/tmp/${P}`, vaultPath: `/tmp/${P}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    const a = `${P}-a`;
    db.insertAgent({ id: a, projectId: P, name: "dev", startupPrompt: "", position: 0 });
    const t = `${P}-task`;
    db.insertTask({ id: t, projectId: P, title: "EmitCompare fixtures task", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const mgr = `${P}-mgr`, w = `${P}-wkr`;
    db.insertSession({ id: mgr, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertSession({ id: w, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t, worktreePath: `/tmp/${P}-wt`, branch: "loom/emitcompare-branch" });

    const seedOp = (suffix, offsetMs, payload) => {
      const opId = randomUUID();
      db.appendEvent({
        id: randomUUID(), ts: new Date(Date.now() - offsetMs).toISOString(), managerSessionId: mgr, workerSessionId: w,
        taskId: t, kind: "build_gate",
        detail: { opId, passed: true, durationMs: 100 + offsetMs, gateCap: 1, concurrentGates: 0, concurrentGatesMax: 0 },
      });
      if (payload !== null) {
        db.insertPendingGateOp({ opId, kind: "merge", key: `merge:${w}-${suffix}`, ownerSessionId: mgr, projectId: P, taskId: t, branch: "loom/emitcompare-branch", startedAt: new Date(Date.now() - offsetMs - 500).toISOString(), state: "pending", surfacedPending: false });
        db.settlePendingGateOp(opId, { kind: "pass", payload });
      }
      return opId;
    };

    // (1) Changed-test-files arm: `identicalCount:0` is VACUOUS here — a test-only diff has no compiled
    // files to compare — but a NON-EMPTY `emitCompareTestFiles` alongside it proves this arm fired.
    const testFilesArmOp = seedOp("testfiles", 5000, { emitCompareReduced: true, emitCompareIdenticalCount: 0, emitCompareTestFiles: ["gate-history.mjs"] });
    // (2) Emit-identity arm: `identicalCount` is fully INFORMATIVE here (a real count of compiled files
    // proven byte-identical) — paired with an EMPTY `emitCompareTestFiles` (zero test files ran).
    const identityArmOp = seedOp("identity", 4000, { emitCompareReduced: true, emitCompareIdenticalCount: 1, emitCompareTestFiles: [] });
    // (3) Explicit false — a real gate spawned and was PROVEN not reduced (the positive control): must
    // read back `false`, never `null` (which would falsely claim "not determinable").
    const falseOp = seedOp("full", 3000, { emitCompareReduced: false });
    // (4) No matching `pending_gate_ops` tombstone at all (payload:null skips seeding one) — must read back
    // `null` for all three fields, never a fabricated `false`.
    const noPayloadOp = seedOp("nopayload", 2000, null);
    // (5, card fd0d34da) NOT APPLICABLE — the predicate ran and said `notApplicable:true`; `emitCompareReduced`
    // itself stays `null` (never a fabricated true/false) but the coarse WHY is now recoverable.
    const notApplicableOp = seedOp("notapplicable", 1000, { emitCompareNotApplicableKind: "repo-out-of-domain" });

    const page = db.listGateEvents({ projectId: P, limit: 100, offset: 0 });
    check("(unit, card 6ca4b1a0) all 5 fixture rows returned", page.items.length === 5);
    const testFilesArmRow = page.items.find((r) => r.opId === testFilesArmOp);
    const identityArmRow = page.items.find((r) => r.opId === identityArmOp);
    const falseRow = page.items.find((r) => r.opId === falseOp);
    const noPayloadRow = page.items.find((r) => r.opId === noPayloadOp);
    const notApplicableRow = page.items.find((r) => r.opId === notApplicableOp);
    check("(unit, card 6ca4b1a0) precondition: all 5 fixtures resolved to 5 distinct rows", new Set([testFilesArmRow, identityArmRow, falseRow, noPayloadRow, notApplicableRow]).size === 5 && [testFilesArmRow, identityArmRow, falseRow, noPayloadRow, notApplicableRow].every(Boolean));

    check("(unit, card 6ca4b1a0) (1) changed-test-files arm: emitCompareReduced:true", testFilesArmRow?.emitCompareReduced === true);
    check("(unit, card 6ca4b1a0) (1) changed-test-files arm: emitCompareIdenticalCount:0 (VACUOUS — nothing to compare, not \"nothing found\")", testFilesArmRow?.emitCompareIdenticalCount === 0);
    check("(unit, card 6ca4b1a0) (1) changed-test-files arm: emitCompareTestFiles is the NON-EMPTY list — the field that disambiguates the vacuous 0 above", Array.isArray(testFilesArmRow?.emitCompareTestFiles) && testFilesArmRow.emitCompareTestFiles.length === 1 && testFilesArmRow.emitCompareTestFiles[0] === "gate-history.mjs");

    check("(unit, card 6ca4b1a0) (2) emit-identity arm: emitCompareReduced:true", identityArmRow?.emitCompareReduced === true);
    check("(unit, card 6ca4b1a0) (2) emit-identity arm: emitCompareIdenticalCount:1 (fully INFORMATIVE here)", identityArmRow?.emitCompareIdenticalCount === 1);
    check("(unit, card 6ca4b1a0) (2) emit-identity arm: emitCompareTestFiles is EMPTY (zero test files ran)", Array.isArray(identityArmRow?.emitCompareTestFiles) && identityArmRow.emitCompareTestFiles.length === 0);

    check("(unit, card 6ca4b1a0 — THE POSITIVE CONTROL) (3) a genuine full run reads emitCompareReduced:false, NEVER null — a real gate spawned and was proven NOT reduced", falseRow?.emitCompareReduced === false);
    check("(unit, card 6ca4b1a0) (3) a false emitCompareReduced carries no identicalCount/testFiles (both null — nothing reduced to report)", falseRow?.emitCompareIdenticalCount === null && falseRow?.emitCompareTestFiles === null);

    check("(unit, card 6ca4b1a0 — NEVER FABRICATE false) (4) a row with no matching pending_gate_ops tombstone reads emitCompareReduced:null, NOT false", noPayloadRow?.emitCompareReduced === null);
    check("(unit, card 6ca4b1a0) (4) no-payload row's identicalCount/testFiles are also null", noPayloadRow?.emitCompareIdenticalCount === null && noPayloadRow?.emitCompareTestFiles === null);

    check("(unit, card fd0d34da) (5) notApplicable row: emitCompareReduced stays null — a notApplicable verdict is never also a decided true/false", notApplicableRow?.emitCompareReduced === null);
    check("(unit, card fd0d34da) (5) notApplicable row: emitCompareNotApplicableKind is recovered from verdict_payload_json", notApplicableRow?.emitCompareNotApplicableKind === "repo-out-of-domain");
    check("(unit, card fd0d34da — NEGATIVE CONTROLS) (1)/(2)/(3)/(4) carry NO coarse WHY — this field is set IFF notApplicable:true, never alongside a decided true/false or a no-tombstone row",
      testFilesArmRow?.emitCompareNotApplicableKind === null && identityArmRow?.emitCompareNotApplicableKind === null &&
      falseRow?.emitCompareNotApplicableKind === null && noPayloadRow?.emitCompareNotApplicableKind === null);

    // Card eb9348b0 — NEGATIVE CONTROLS for `failingTest`'s new verdict-payload fallback, riding the SAME
    // fixtures above: a `"pass"` verdict never carries `gateDetail` (fail-only), so all three genuinely-
    // settled rows must read `failingTest:null`, same as the never-fabricated `emitCompareReduced` case.
    check("(unit, card eb9348b0 — NEVER FABRICATE) a settled PASS verdict's row reads failingTest:null (gateDetail is fail-only)", testFilesArmRow?.failingTest === null && identityArmRow?.failingTest === null && falseRow?.failingTest === null);
    check("(unit, card eb9348b0 — NEVER FABRICATE) a row with no matching pending_gate_ops tombstone reads failingTest:null, NOT a stale/guessed value", noPayloadRow?.failingTest === null);

    // Cross-check against the FIRST block's own pre-existing fixtures (seed()) — a row from BEFORE this
    // card shipped (no pending_gate_ops row at all, same shape as fixture (4) above) must ALSO read null,
    // proving the historical/legacy case is not special-cased differently from the synthetic "no tombstone"
    // fixture just proven above.
    const { P1 } = seed(db);
    const legacyPage = db.listGateEvents({ projectId: P1, limit: 100, offset: 0 });
    const legacyPassed = legacyPage.items.find((r) => r.durationMs === 61234);
    check("(unit, card 6ca4b1a0) a PRE-EXISTING (seed()) row with no opId/tombstone also reads emitCompareReduced:null", legacyPassed?.emitCompareReduced === null && legacyPassed?.emitCompareIdenticalCount === null && legacyPassed?.emitCompareTestFiles === null);
    check("(unit, card fd0d34da) that SAME pre-existing row also reads emitCompareNotApplicableKind:null — a pre-card row has nothing to recover", legacyPassed?.emitCompareNotApplicableKind === null);
    check("(unit, card eb9348b0) that SAME pre-existing row also reads failingTest:null (no opId to join through at all)", legacyPassed?.failingTest === null);
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

// ── (unit, card 10fd660b) batched/branchCount/batchBranches — the mapper, against synthetic `build_gate`
// fixtures shaped exactly like the ones `mergeBatch`'s own `evtBatch("build_gate", ...)` writes. A batched
// merge legitimately carries `branch:null` + `taskId:null` (no single branch exists) and its subject
// session is the MANAGER, so before this card its row was indistinguishable from a broken/missing-data
// row: the Gates page rendered it as a bare em-dash. Covers a PASSING batch, a REJECTED batch (the
// fields must survive a rejection, same discipline as durationMs), a batch that DROPPED a branch at
// assembly (requested > landed — the denominator these two fields exist to keep separate), a LEGACY
// batch row missing both stamps (must read null, never fabricated), and — THE POSITIVE CONTROL — an
// ordinary SOLO row, which must be byte-identical to before: batched:false, both new fields null, and
// its real branch still resolved through the JOIN. ───────────────────────────────────────────────────
{
  const dbs = [];
  try {
    const db = new Db();
    dbs.push(db);
    const P = `gh-batch-${Date.now()}-${randomUUID().slice(0, 8)}`;
    db.insertProject({ id: P, name: "Batch Fixtures", repoPath: `/tmp/${P}`, vaultPath: `/tmp/${P}`, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
    const a = `${P}-a`;
    db.insertAgent({ id: a, projectId: P, name: "Orchestrator", startupPrompt: "", position: 0 });
    const t = `${P}-task`;
    db.insertTask({ id: t, projectId: P, title: "Solo control task", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    const mgr = `${P}-mgr`, w = `${P}-wkr`;
    // The MANAGER carries NO branch — exactly the real batch shape: `mergeBatch` keys its event to the
    // manager, so `listGateEvents`' JOIN resolves `s.branch` to null with nothing synthesized in its place.
    db.insertSession({ id: mgr, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    db.insertSession({ id: w, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t, worktreePath: `/tmp/${P}-wt`, branch: "loom/solo-control-branch" });
    // (card 55cd3538) a SECOND worker session, distinct from `w` above, for the fallback-confirm fixture
    // (7) below — a real per-branch fallback confirm targets its OWN worker/branch, never the plain solo
    // control's.
    const w2 = `${P}-wkr2`, t2 = `${P}-task2`;
    db.insertTask({ id: t2, projectId: P, title: "Fallback-confirm control task", body: "", columnKey: "in_progress", position: 2, createdAt: now, updatedAt: now });
    db.insertSession({ id: w2, projectId: P, agentId: a, engineSessionId: null, title: null, cwd: `/tmp/${P}`, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: t2, worktreePath: `/tmp/${P}-wt2`, branch: "loom/fallback-branch-1" });

    // `evtBatch` stamps `branches` (the REQUESTED identities) on EVERY batch event and `branchCount`
    // (`landedCount`, the POST-ASSEMBLY count) in the build_gate payload — mirrored verbatim here.
    const branchIdentity = (n) => ({ workerSessionId: `${P}-w${n}`, taskId: `${P}-t${n}`, branch: `loom/batch-${n}` });
    const seedBatch = (offsetMs, durationMs, detail) => {
      db.appendEvent({
        id: randomUUID(), ts: new Date(Date.now() - offsetMs).toISOString(), managerSessionId: mgr,
        taskId: null, kind: "build_gate",
        detail: { opId: randomUUID(), durationMs, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 1, ...detail },
      });
    };
    // (1) A PASSING batch, K=3, all three landed.
    seedBatch(5000, 511000, { passed: true, batched: true, branchCount: 3, branches: [1, 2, 3].map(branchIdentity) });
    // (2) A REJECTED batch, K=2 — the batch fields must survive a rejection exactly as durationMs does.
    seedBatch(4000, 522000, { passed: false, batched: true, branchCount: 2, branches: [4, 5].map(branchIdentity) });
    // (3) A batch that DROPPED a branch at assembly: 4 REQUESTED, 3 LANDED. ⚠️ This is the fixture that
    // would pass vacuously if the mapper derived the landed count from `branches.length` (card cf0e2e3b's
    // denominator trap) — the two numbers are deliberately made to disagree so that bug cannot hide.
    seedBatch(3000, 533000, { passed: true, batched: true, branchCount: 3, branches: [6, 7, 8, 9].map(branchIdentity) });
    // (4) A LEGACY batch row: flagged batched, but neither count nor list stamped. Must read null for both.
    seedBatch(2000, 544000, { passed: true, batched: true });
    // (5) THE POSITIVE CONTROL — an ordinary SOLO worker gate on the same project, keyed to a real worker
    // session with a real branch. Must be untouched by everything above.
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 1000).toISOString(), managerSessionId: mgr, workerSessionId: w,
      taskId: t, kind: "build_gate",
      detail: { opId: randomUUID(), passed: true, durationMs: 555000, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 1 },
    });
    // (6, card b480dda9) A WHOLESALE FORFEIT — the batch's OWN gate genuinely passed (batched:true,
    // branchCount:2, exactly like fixture (1)), but a SIBLING `batch_merge_forfeited` event shares its
    // opId, mirroring mergeBatch's real `evtBatch("batch_merge_forfeited", {repoPath, baseMainSha, reason})`
    // call (sessions/service.ts) — which, via the SAME `evtBatch` closure fixture (1)-(5) already model,
    // also carries `opId`/`branches` on every event, not just `build_gate`. This is the ONE fixture this
    // card's own annotation must flip to `batchForfeited:true` while `outcome`/`passed`/`branchCount` all
    // stay exactly what a genuine pass looks like — the whole point of an ANNOTATION, not a second row.
    const forfeitOpId = randomUUID();
    seedBatch(1400, 566000, { passed: true, batched: true, branchCount: 2, branches: [10, 11].map(branchIdentity), opId: forfeitOpId });
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 1300).toISOString(), managerSessionId: mgr,
      taskId: null, kind: "batch_merge_forfeited",
      detail: { opId: forfeitOpId, repoPath: `/tmp/${P}`, baseMainSha: "deadbeef", reason: "main advanced mid-gate", branches: [10, 11].map(branchIdentity) },
    });

    // (7, card 55cd3538) A FALLBACK CONFIRM — one of `mergeBatch`'s own per-branch fallback merges,
    // mirroring the SHAPE `confirmWorkerMerge`'s real `evt` closure now stamps unconditionally: an
    // ORDINARY (non-batched) solo `build_gate` row for a real worker/branch, additionally carrying
    // `fallbackOfBatchOpId` pointing back at the batch op it fell back from (fixture (1)'s own opId,
    // reused here as the "batch this confirm belongs to" — nothing depends on the two being the SAME
    // batch's fixtures, only that the id round-trips). `batched` stays `false` — a fallback confirm's OWN
    // row is a solo per-branch merge, never the batch's own gate run (see this field's own doc,
    // shared/types.ts, for why `batched`/`fallbackOfBatchOpId` are never both non-null on one row).
    const batchOpIdThisFellBackFrom = randomUUID();
    db.appendEvent({
      id: randomUUID(), ts: new Date(Date.now() - 900).toISOString(), managerSessionId: mgr, workerSessionId: w2,
      taskId: t2, kind: "build_gate",
      detail: { opId: randomUUID(), passed: true, durationMs: 577000, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 1, fallbackOfBatchOpId: batchOpIdThisFellBackFrom },
    });

    const page = db.listGateEvents({ projectId: P, limit: 100, offset: 0 });
    // The `batch_merge_forfeited` event itself must NEVER surface as its own row — `GATE_HISTORY_KINDS`
    // deliberately excludes that kind (unchanged by this card); it exists here ONLY to annotate fixture
    // (6)'s `build_gate` row. So the page holds exactly 7 rows: the 6 original fixtures + fixture (7).
    check("(unit, card 10fd660b / b480dda9 / 55cd3538) all 7 fixture rows returned — the sibling batch_merge_forfeited event is NOT its own row", page.items.length === 7);
    const byDuration = (ms) => page.items.find((r) => r.durationMs === ms);
    const passBatch = byDuration(511000), rejectBatch = byDuration(522000);
    const droppedBatch = byDuration(533000), legacyBatch = byDuration(544000), solo = byDuration(555000);
    const forfeitedBatch = byDuration(566000), fallbackConfirm = byDuration(577000);
    check("(unit, card 10fd660b / b480dda9 / 55cd3538) precondition: all 7 fixtures resolved to 7 distinct rows", new Set([passBatch, rejectBatch, droppedBatch, legacyBatch, solo, forfeitedBatch, fallbackConfirm]).size === 7 && [passBatch, rejectBatch, droppedBatch, legacyBatch, solo, forfeitedBatch, fallbackConfirm].every(Boolean));

    check("(unit, card 10fd660b) (1) a passing batch reads batched:true", passBatch?.batched === true);
    check("(unit, card 10fd660b) (1) a passing batch carries branchCount:3 (the LANDED count)", passBatch?.branchCount === 3);
    check("(unit, card 10fd660b) (1) a passing batch carries batchBranches, the REQUESTED branch names in order", Array.isArray(passBatch?.batchBranches) && passBatch.batchBranches.join(",") === "loom/batch-1,loom/batch-2,loom/batch-3");
    check("(unit, card 10fd660b — NEVER SYNTHESIZE A BRANCH) (1) a batch row's own `branch`/`taskId` stay null; the null pair IS the batch signature other readers key on", passBatch?.branch === null && passBatch?.taskId === null);
    check("(unit, card b480dda9 — THE NEGATIVE CONTROL) (1) an ordinary passing batch with NO sibling forfeit event reads batchForfeited:false", passBatch?.batchForfeited === false);

    check("(unit, card 10fd660b) (2) a REJECTED batch keeps batched/branchCount/batchBranches intact (same discipline as durationMs)", rejectBatch?.batched === true && rejectBatch?.branchCount === 2 && rejectBatch?.batchBranches?.length === 2);
    check("(unit, card 10fd660b) (2) that rejected batch is still outcome:\"reject\"/passed:false — the new fields change no existing derivation", rejectBatch?.outcome === "reject" && rejectBatch?.passed === false);
    check("(unit, card b480dda9) (2) a rejected batch with no sibling forfeit event also reads batchForfeited:false", rejectBatch?.batchForfeited === false);

    check("(unit, card 10fd660b — THE DENOMINATOR CONTROL) (3) a batch that dropped a branch reads branchCount:3 (LANDED), NOT 4 — batchBranches.length is the REQUESTED set and must never stand in for it", droppedBatch?.branchCount === 3 && droppedBatch?.batchBranches?.length === 4);
    check("(unit, card b480dda9) (3) that dropped-branch batch is not itself forfeited", droppedBatch?.batchForfeited === false);

    check("(unit, card 10fd660b — NEVER FABRICATE) (4) a legacy batch row with neither stamp reads branchCount:null and batchBranches:null, while still reading batched:true", legacyBatch?.batched === true && legacyBatch?.branchCount === null && legacyBatch?.batchBranches === null);
    check("(unit, card b480dda9) (4) a legacy batch row with no sibling forfeit event reads batchForfeited:false, never fabricated true", legacyBatch?.batchForfeited === false);

    check("(unit, card 10fd660b — THE POSITIVE CONTROL) (5) an ordinary SOLO row reads batched:false with both new fields null", solo?.batched === false && solo?.branchCount === null && solo?.batchBranches === null);
    check("(unit, card 10fd660b — THE POSITIVE CONTROL) (5) that solo row's real branch still resolves through the JOIN, unchanged", solo?.branch === "loom/solo-control-branch");
    check("(unit, card b480dda9) (5) a solo (non-batched) row reads batchForfeited:false", solo?.batchForfeited === false);

    check("(unit, card b480dda9) (6) a FORFEITED batch still reads outcome:\"pass\"/passed:true/branchCount:2 UNCHANGED — the gate itself genuinely passed, this card never touches that verdict", forfeitedBatch?.outcome === "pass" && forfeitedBatch?.passed === true && forfeitedBatch?.branchCount === 2);
    check("(unit, card b480dda9 — THE WHOLE POINT) (6) that same row ALSO reads batchForfeited:true, from the sibling batch_merge_forfeited event sharing its opId", forfeitedBatch?.batchForfeited === true);

    check("(unit, card 55cd3538 — THE POSITIVE CONTROL) (7) a per-branch fallback confirm reads fallbackOfBatchOpId as the batch op it fell back FROM", fallbackConfirm?.fallbackOfBatchOpId === batchOpIdThisFellBackFrom);
    check("(unit, card 55cd3538) (7) that same fallback-confirm row still reads batched:false — it is a SOLO merge, not the batch's own gate run", fallbackConfirm?.batched === false);
    check("(unit, card 55cd3538) (7) that same row's real branch still resolves through the JOIN, unchanged", fallbackConfirm?.branch === "loom/fallback-branch-1");
    check("(unit, card 55cd3538 — THE NEGATIVE CONTROL) (1) the batch's OWN gate row (batched:true) must NOT carry fallbackOfBatchOpId — the batch's own run is never itself a fallback of anything", passBatch?.fallbackOfBatchOpId === null);
    check("(unit, card 55cd3538 — THE NEGATIVE CONTROL) (5) an ordinary SOLO merge with no batch involvement at all reads fallbackOfBatchOpId:null", solo?.fallbackOfBatchOpId === null);
    check("(unit, card 55cd3538) (2)/(3)/(4)/(6) every other batch-family fixture also reads fallbackOfBatchOpId:null — this field is exclusive to fixture (7)'s own shape", rejectBatch?.fallbackOfBatchOpId === null && droppedBatch?.fallbackOfBatchOpId === null && legacyBatch?.fallbackOfBatchOpId === null && forfeitedBatch?.fallbackOfBatchOpId === null);

    // A PRE-EXISTING (seed()) row from before this card shipped must also read the un-batched shape — the
    // legacy case is not special-cased differently from the synthetic solo control just proven above.
    const { P1 } = seed(db);
    const legacyPassed = db.listGateEvents({ projectId: P1, limit: 100, offset: 0 }).items.find((r) => r.durationMs === 61234);
    check("(unit, card 10fd660b) a PRE-EXISTING (seed()) row reads batched:false with both new fields null", legacyPassed?.batched === false && legacyPassed?.branchCount === null && legacyPassed?.batchBranches === null);
    check("(unit, card 55cd3538) that SAME pre-existing row also reads fallbackOfBatchOpId:null (predates the field, never fabricated)", legacyPassed?.fallbackOfBatchOpId === null);
  } finally {
    for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — gate_history() reuses db.listGateEvents verbatim (no duplicate query logic), returns a REJECTED run with durationMs/gateCap/concurrentGates/passed:false intact (the exact case gate_queue/gate_status/the nudge all drop, and the whole point of card 753d9911), is scoped to the CALLER's own project with no projectId argument to widen it (a foreign project's rows are never returned at all, never merely redacted), paginates correctly via limit/offset/nextOffset, is registered on the manager surface ONLY (the worker's pinned depth-1 tool set is unchanged), and — since card 3a6f04cc — reports a CANCELLED gate op as outcome:\"cancelled\" (never \"reject\") with a gateRan bit distinguishing a real spawn from a reused/never-admitted one, proven against both synthetic fixtures and a REAL gate_cancel + REAL rejection through production code. Since card 6ca4b1a0, a row also carries emitCompareReduced/emitCompareIdenticalCount/emitCompareTestFiles sourced from pending_gate_ops (never the raw event alone), correctly distinguishing both reduction arms, an explicit proven-not-reduced false, and a never-fabricated null."
  + " Since card eb9348b0, a merge row's own failingTest is recovered from that SAME joined verdict payload (gateDetail.failingTest) as a fallback whenever the raw event has none, proven against both a synthetic fixture and a REAL confirmWorkerMergeTracked write — with negative controls proving a pass verdict, a no-tombstone row, and a pre-existing legacy row all still read null, never a fabricated value."
  + " Since card 10fd660b, a BATCHED merge row also carries batched/branchCount/batchBranches, so a batch is no longer indistinguishable from missing data — with branchCount held to the POST-ASSEMBLY LANDED count and batchBranches to the REQUESTED set (a fixture where the two deliberately disagree proves neither is derived from the other), a legacy batch row reading null rather than a fabricated count, and a SOLO positive control proving an ordinary row is unchanged: batched:false, both fields null, its real branch still resolved."
  + " Since card b480dda9, a batch row ALSO carries batchForfeited — an ANNOTATION, not a second row: a batch whose gate genuinely passed (outcome/passed/branchCount all unchanged) but whose sibling batch_merge_forfeited event shares its opId now reads batchForfeited:true, while every OTHER batch shape proven above (passing, rejected, dropped-branch, legacy, solo) reads batchForfeited:false — proving the annotation is additive and never disturbs an ordinary batch's existing rendering."
  + " Since card 55cd3538, a per-branch fallback confirm's row ALSO carries fallbackOfBatchOpId — the id of the batch op it fell back FROM, stamped DURABLY on the event itself (sessions/service.ts's evt closure) rather than only on the live gate_queue row card 19256231 shipped, so the attribution survives long after that row drains. Proven with the positive control (a fallback-confirm fixture reads the real batch opId back) AND the negative controls the DoD required: the batch's OWN gate row (batched:true) never carries it, an ordinary solo merge with no batch involvement reads null, every other batch-family fixture (rejected/dropped/legacy/forfeited) reads null too, and a pre-existing legacy row predating the field reads null rather than a fabricated value."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
