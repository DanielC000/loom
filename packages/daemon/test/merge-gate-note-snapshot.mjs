import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 45981bb1 — the merge-gate interval's counter line is each landing's OWN snapshot. Overlapping solo confirms at N-2 (and N-1)
// land exactly as many ungated as there are slots, and the `[loom:merge-done]` note ("ungated n/N") each reports is the counter its OWN
// record left, never a later overlapping landing's increment. The race is made deterministic by holding every `finalizeMerge` until ALL
// the overlapping landings have been recorded: on a live post-finalize read each note would then read the final count.
//
//   (A) N=5, counter 3 (N-2), two concurrent confirms: both ungated; notes are exactly {4/5, 5/5}; merge_done carries ungatedAtLanding 4 and 5.
//   (B) N=5, counter 3 (N-2), three concurrent confirms: two ungated and ONE gated (the gate ran once). Notes are not asserted: the gated
//       landing's reset can legitimately land between the ungated squashes.
//   (C) N=5, counter 4 (N-1), two concurrent confirms: one ungated, one gated (notes not asserted, same reason as (B)).
//
// NOT COVERED: cancelled-landing reservation release (merge-gate-interval.mjs (R3) covers a refused landing); a merge_batch landing
// (its fallback candidates are solo confirms carrying the batch decision, so they take this same path; a passing batch records once and builds no note).
// Run: 1) build daemon (pnpm build), 2) node test/merge-gate-note-snapshot.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";
import { awaitTrackedSettle } from "./_settle-tracked-monotonic.mjs";
const noReap = async () => ({ killedPids: [] });

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-mgsnap-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mgsnap@loom -c user.name=mgsnap";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const mkdirp = (p) => fs.mkdirSync(p, { recursive: true });

const TEMPLATE_REPO = path.join(os.tmpdir(), `loom-mgsnap-tmpl-${sfx}`);
registerForCleanup(TEMPLATE_REPO);
(() => {
  mkdirp(TEMPLATE_REPO);
  fs.writeFileSync(path.join(TEMPLATE_REPO, "README.md"), "# mgsnap\n");
  mkdirp(path.join(TEMPLATE_REPO, "src"));
  fs.writeFileSync(path.join(TEMPLATE_REPO, "src", "baseline.ts"), "export const BASELINE = true;\n");
  execSync(`git init -q && git config user.email mgsnap@loom && git config user.name mgsnap`, { cwd: TEMPLATE_REPO });
  commitAll(TEMPLATE_REPO, "init", GIT_ID);
})();
function makeRepo(repo) { mkdirp(path.dirname(repo)); registerForCleanup(repo); fs.cpSync(TEMPLATE_REPO, repo, { recursive: true }); }
const mk = (label) => ({
  projId: `mgsnap-${label}-proj-${sfx}`, agentId: `mgsnap-${label}-agent-${sfx}`, mgrId: `mgsnap-${label}-mgr-${sfx}`,
  repo: path.join(os.tmpdir(), `loom-mgsnap-${label}-${sfx}`),
});
function seedProject(db, P, orchestration) {
  db.insertProject({ id: P.projId, name: "MGSNAP", repoPath: P.repo, vaultPath: P.repo, config: { orchestration: { gateCommand: "pnpm gate", ...orchestration } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: P.agentId, projectId: P.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: P.mgrId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: P.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
}
const worktrees = [];
async function addWorker(db, P, n) {
  const taskId = `mgsnap-${n}-task-${sfx}`;
  const workerId = `mgsnap-${n}-wkr-${sfx}`;
  db.insertTask({ id: taskId, projectId: P.projId, title: `feat(x): change ${n}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(P.repo, P.projId, taskId);
  worktrees.push(worktreePath);
  mkdirp(path.join(worktreePath, "src"));
  fs.writeFileSync(path.join(worktreePath, "src", `${n}.ts`), `export const ${n.replace(/\W/g, "_")} = 1;\n`);
  commitAll(worktreePath, `feat(x): change ${n}`, GIT_ID);
  db.insertSession({ id: workerId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: P.mgrId, taskId, worktreePath, branch });
  return { taskId, workerId };
}
/** `expectRecorded`: every finalize waits until that many landings have been RECORDED, so each note is read after all of them. */
function mkService(db, expectRecorded) {
  const gate = { calls: 0 };
  const sessions = new SessionService(db, { stop() {}, isAlive() { return false; }, enqueueStdin() {} }, new OrchestrationControl(), {
    syncAttachBudgetMs: 60_000,
    runGate: async () => { gate.calls++; return { passed: true, steps: [] }; },
    reapWorktreeProcesses: noReap,
  });
  const spy = { recorded: 0 };
  const origRecord = sessions.recordMergeGateOutcome.bind(sessions);
  sessions.recordMergeGateOutcome = (...a) => { spy.recorded++; return origRecord(...a); };
  const origFinalize = sessions.finalizeMerge.bind(sessions);
  sessions.finalizeMerge = async (...a) => {
    await waitUntil(() => spy.recorded >= expectRecorded, { timeoutMs: 120_000, intervalMs: 20, label: "mgsnap: all overlapping landings recorded" });
    return origFinalize(...a);
  };
  return { sessions, gate };
}
const confirm = async (sessions, mgrId, workerId) => {
  const r = await awaitTrackedSettle(() => sessions.confirmWorkerMergeTracked(mgrId, workerId), { label: "confirmWorkerMergeTracked", timeoutMs: 240_000, pendingOps: sessions.pendingOps });
  return r.ok ? r.value : { __unsettled: r };
};
const ungatedNotes = (vs) => vs.filter((v) => v.skipReason === "gate-interval").map((v) => (/^ungated (\d+)\/5;|^(\d+)\/5 ungated used;/.exec(v.mergeGateNote ?? "") ?? []).slice(1).find(Boolean)).sort();

const dbs = [];
try {
  // ── (A) N=5, counter 3, two concurrent ────────────────────────────────────────────────────────────
  {
    const P = mk("a"); makeRepo(P.repo);
    const db = new Db(); dbs.push(db);
    const ctx = mkService(db, 2);
    seedProject(db, P, { mergeGate: "off", mergeGateInterval: 5 });
    db.putMergeGateState(P.projId, { ...db.getMergeGateState(P.projId), ungatedSinceLastPass: 3 });
    const a = await addWorker(db, P, "a1"); const b = await addWorker(db, P, "a2");
    const vs = await Promise.all([confirm(ctx.sessions, P.mgrId, a.workerId), confirm(ctx.sessions, P.mgrId, b.workerId)]);
    check("(A) both merged ungated, the gate never ran", vs.every((v) => v.merged === true && v.skipReason === "gate-interval") && ctx.gate.calls === 0);
    check("(A) the notes are exactly 4/5 and 5/5 (each landing's OWN count), not 5/5 twice", JSON.stringify(ungatedNotes(vs)) === JSON.stringify(["4", "5"]));
    check("(A) the recorded counter is 5", db.getMergeGateState(P.projId).ungatedSinceLastPass === 5);
    const stamped = db.listEvents(P.mgrId).filter((e) => e.kind === "merge_done").map((e) => e.detail?.ungatedAtLanding).sort();
    check("(A) each merge_done event carries its own ungatedAtLanding (4 and 5)", JSON.stringify(stamped) === JSON.stringify([4, 5]));
  }
  // ── (B) N=5, counter 3, three concurrent ──────────────────────────────────────────────────────────
  {
    const P = mk("b"); makeRepo(P.repo);
    const db = new Db(); dbs.push(db);
    const ctx = mkService(db, 3);
    seedProject(db, P, { mergeGate: "off", mergeGateInterval: 5 });
    db.putMergeGateState(P.projId, { ...db.getMergeGateState(P.projId), ungatedSinceLastPass: 3 });
    const ws = []; for (const n of ["b1", "b2", "b3"]) ws.push(await addWorker(db, P, n));
    const vs = await Promise.all(ws.map((w) => confirm(ctx.sessions, P.mgrId, w.workerId)));
    check("(B) all three merged; exactly two ungated and exactly one gated (the gate ran once)", vs.every((v) => v.merged === true) && vs.filter((v) => v.skipReason === "gate-interval").length === 2 && vs.filter((v) => v.gateRan === true).length === 1 && ctx.gate.calls === 1);
  }
  // ── (C) N=5, counter 4, two concurrent ────────────────────────────────────────────────────────────
  {
    const P = mk("c"); makeRepo(P.repo);
    const db = new Db(); dbs.push(db);
    const ctx = mkService(db, 2);
    seedProject(db, P, { mergeGate: "off", mergeGateInterval: 5 });
    db.putMergeGateState(P.projId, { ...db.getMergeGateState(P.projId), ungatedSinceLastPass: 4 });
    const a = await addWorker(db, P, "c1"); const b = await addWorker(db, P, "c2");
    const vs = await Promise.all([confirm(ctx.sessions, P.mgrId, a.workerId), confirm(ctx.sessions, P.mgrId, b.workerId)]);
    check("(C) both merged; exactly one ungated and one gated (the gate ran once)", vs.every((v) => v.merged === true) && vs.filter((v) => v.skipReason === "gate-interval").length === 1 && vs.filter((v) => v.gateRan === true).length === 1 && ctx.gate.calls === 1);
  }
} finally {
  for (const d of dbs) { try { d.close(); } catch { /* ignore */ } }
}

console.log(failures === 0 ? "\n✅ ALL PASS — each overlapping landing reports its own counter snapshot." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
