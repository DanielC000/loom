import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 293d418e — a branch whose content is PROVEN already on main finishes as ALREADY_MERGED WITHOUT running the merge gate.
// REAL git on temp repos + an INJECTED `runGate` counter (the batch-post-gate-throw-outcome.mjs POST fixture: FF lands, then finishAlreadyMerged throws once; a same-ids re-call drops both to the solo fallback).
//   (A) re-call: gate calls == 0, merge_done carries gateSkipped+landedSha, no build_gate event, later re-call replays harmlessly.
//   (D) interval mode: zero gates + gateSkipped, counter untouched.
//
// SPLIT (card 45d6e631): this file ran 82-120s solo-in-suite (per-file timing history: maxPass ~107,008ms
// vs the 120,000ms blanket ceiling, 1.12x margin, 2/11 observed SIGTERM kills — see project memory
// `batch-fallback-already-landed-skips-gate-rides-the-120s-ceiling`). This file keeps the two CORE
// mechanism scenarios (A)/(D); (B1)/(B2)/(C) moved verbatim to
// batch-fallback-already-landed-skips-gate-negatives.mjs, (E)/(F)/(G) moved verbatim to
// batch-fallback-already-landed-skips-gate-semantics.mjs. Profiled (Date.now() timers around each
// scenario, instrumented copy never committed; 4 runs, one under a concurrent sibling test lane): (A)+(D)
// solo/loaded max 42,162ms — ~35% of the 120s ceiling, well under the ~50% split target.
//
// Decision record: docs/decisions/293d418e-*.md.  Run: pnpm build, then LOOM_CODEX_BIN=<nonexistent> node test/batch-fallback-already-landed-skips-gate.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";

process.env.LOOM_GATE_RETRY_SETTLE_MS = "20";
useOwnLoomHome("loom-bgrot-core-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=bgrot@loom -c user.name=bgrot";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const noReap = async () => ({ killedPids: [] });
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };

const mk = (label) => ({
  projId: `bgrot-${label}-proj-${sfx}`, agentId: `bgrot-${label}-agent-${sfx}`, mgrId: `bgrot-${label}-mgr-${sfx}`,
  repo: path.join(os.tmpdir(), `loom-bgrot-${label}-${sfx}`),
});
function makeRepo(P) {
  fs.mkdirSync(P.repo, { recursive: true });
  registerForCleanup(P.repo);
  fs.writeFileSync(path.join(P.repo, "README.md"), "# bgrot\n");
  fs.mkdirSync(path.join(P.repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(P.repo, "src", "baseline.ts"), "export const BASELINE = true;\n");
  fs.mkdirSync(path.join(P.repo, "packages", "daemon", "scripts"), { recursive: true });
  fs.writeFileSync(path.join(P.repo, "packages", "daemon", "scripts", "test-daemon.mjs"), "// stub\n");
  fs.mkdirSync(path.join(P.repo, "packages", "daemon", "test"), { recursive: true });
  fs.writeFileSync(path.join(P.repo, "packages", "daemon", "test", "flaky-mid.mjs"), "// stub\n");
  execSync(`git init -q && git config user.email bgrot@loom && git config user.name bgrot`, { cwd: P.repo });
  commitAll(P.repo, "init", GIT_ID);
}
async function addWorker(db, P, n, files) {
  const taskId = `bgrot-${n}-task-${sfx}`; const workerId = `bgrot-${n}-wkr-${sfx}`;
  db.insertTask({ id: taskId, projectId: P.projId, title: `feat(x): change ${n}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(P.repo, P.projId, taskId);
  registerForCleanup(worktreePath);
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(worktreePath, rel)), { recursive: true }); fs.writeFileSync(path.join(worktreePath, rel), body); }
  commitAll(worktreePath, `feat(x): change ${n}`, GIT_ID);
  db.insertSession({ id: workerId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: P.mgrId, taskId, worktreePath, branch });
  return { taskId, workerId, worktreePath, branch };
}
function seedProject(db, P) {
  db.insertProject({ id: P.projId, name: "BGROT", repoPath: P.repo, vaultPath: P.repo, config: { orchestration: { gateCommand: "node packages/daemon/test/flaky-mid.mjs", ...(P.orch ?? {}) } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: P.agentId, projectId: P.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: P.mgrId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: P.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
}
const PASS_FULL = { passed: true, steps: [{ step: "node packages/daemon/test/flaky-mid.mjs", durationMs: 5, status: 0 }] };
const settle = async (p) => { try { return { value: await p }; } catch (err) { return { thrown: err }; } };
function mkService(db, script) {
  const ctx = { calls: 0 };
  ctx.sessions = new SessionService(db, ptyStub, new OrchestrationControl(), {
    syncAttachBudgetMs: 60_000,
    runGate: async (gate, ...rest) => { ctx.calls++; return script(ctx.calls, gate, ...rest); },
    reapWorktreeProcesses: noReap,
  });
  return ctx;
}
const dbs = [];
const eventsOf = (db, kind, workerId) => db.listEventsForWorker(workerId).filter((e) => e.kind === kind);

/** POST-FF fixture: the batch fast-forwards both candidates, then the first landed branch's finishAlreadyMerged throws once. */
async function landedFixture(label, orchExtra = {}) {
  const P = mk(label); P.orch = orchExtra; makeRepo(P);
  const db = new Db(); dbs.push(db);
  seedProject(db, P);
  const a = await addWorker(db, P, `${label}a`, { [`src/${label}a.ts`]: `export const ${label}a = 1;\n` });
  const b = await addWorker(db, P, `${label}b`, { [`src/${label}b.ts`]: `export const ${label}b = 2;\n` });
  const ctx = mkService(db, async () => PASS_FULL);
  const svc = ctx.sessions;
  let thrown = false; const o = svc.finishAlreadyMerged.bind(svc);
  svc.finishAlreadyMerged = async (...x) => { if (!thrown) { thrown = true; throw new Error("injected finishAlreadyMerged failure"); } return o(...x); };
  const r1 = await settle(svc.mergeBatchTracked(P.mgrId, [a.workerId, b.workerId]));
  check(`(${label}/setup) the POST-FF throw resolved as postGateThrow (both branches already on main)`, r1.value?.ok && r1.value.value?.postGateThrow === true);
  return { P, db, a, b, ctx, svc };
}

try {
  // (A) the batch re-call: both branches are proven landed → ZERO gate calls, both finalize ALREADY_MERGED without a gate.
  {
    const { P, db, a, b, ctx, svc } = await landedFixture("al");
    const before = ctx.calls;
    const r2 = await settle(svc.mergeBatchTracked(P.mgrId, [a.workerId, b.workerId]));
    const extra = ctx.calls - before;
    check(`(A) the same-ids re-call gates ZERO times for already-landed branches (extra gate calls = ${extra})`, extra === 0);
    const fb = r2.value?.value?.fallback ?? [];
    check("(A) both candidates were routed to the fallback and started", fb.length === 2 && fb.every((f) => f.started === true));
    for (const c of [a, b]) {
      const done = eventsOf(db, "merge_done", c.workerId);
      const d = done.find((e) => e.detail?.gateSkipped === "already-landed");
      check(`(A) ${c.branch}: merge_done carries gateSkipped:"already-landed" + the landed commit sha`, !!d && /^[0-9a-f]{40}$/.test(String(d.detail.landedSha)));
      check(`(A) ${c.branch}: no build_gate event (nothing was gated or recorded as a pass)`, eventsOf(db, "build_gate", c.workerId).length === 0);
      const t = db.getTask(c.taskId);
      check(`(A) ${c.branch}: the task reached a terminal lane`, !!t && t.columnKey !== "in_progress");
    }
    const main = execSync("git log --format=%s", { cwd: P.repo }).toString();
    check("(A) main carries each branch's commit exactly once (nothing re-landed)", (main.match(/feat\(x\): change ala/g) ?? []).length === 1 && (main.match(/feat\(x\): change alb/g) ?? []).length === 1);
    // a later genuine re-call of a finished worker replays the terminal ALREADY_MERGED (no gate) — caching it is harmless
    const r3 = await settle(svc.confirmWorkerMergeTracked(P.mgrId, a.workerId));
    check("(A) a later re-call of the finished worker still gates ZERO times", ctx.calls - before === 0 && r3.value?.ok !== false);
  }

  // (D) interval mode: the skip is not a gated landing — the counter state is byte-identical before/after AND the discriminating facts hold (zero gate calls + gateSkipped on every finish).
  {
    const { P, db, a, b, ctx, svc } = await landedFixture("iv", { mergeGateInterval: 3 });
    const st0 = JSON.stringify(db.getMergeGateState(P.projId, "primary"));
    const before = ctx.calls;
    await settle(svc.mergeBatchTracked(P.mgrId, [a.workerId, b.workerId]));
    const skipped = [a, b].every((c) => eventsOf(db, "merge_done", c.workerId).some((e) => e.detail?.gateSkipped === "already-landed"));
    check("(D) interval mode: the re-call gates ZERO times AND both branches finished as gateSkipped (only the new path produces both)", ctx.calls - before === 0 && skipped);
    check("(D) interval mode: the merge-gate counter state is unchanged (the skip is not counted as a gated or ungated landing)", JSON.stringify(db.getMergeGateState(P.projId, "primary")) === st0);
  }
} finally {
  for (const d of dbs) { try { d.close(); } catch { /* ignore */ } }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — an already-landed branch finishes as ALREADY_MERGED without a gate (core re-call + interval-mode scenarios; see -negatives.mjs / -semantics.mjs for the rest)."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
