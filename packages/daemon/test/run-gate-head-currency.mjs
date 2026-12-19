import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// HEAD-CURRENCY on a SETTLED run_gate result (card 39196378 — the "queued gate validates fire-time, not
// run-time" trap, a CONFIRMED live incident on a peer daemon): `validatedHead` is stamped at the moment a
// run STARTS, before it's even admitted past the gate semaphore. A cap-1 queue routinely runs 30+ minutes
// — easily long enough for the SAME worker to keep committing while it waits — so a caller who reads a
// GREEN result and assumes it covers whatever's on the branch NOW, without checking `validatedHead`
// against branch HEAD, can act on a false signal. The mitigation already existed for the MID-FLIGHT case
// (`staleAgainstWorktree` on a still-running/re-called op); this file proves the gap that was open on the
// SETTLED result: `headCurrent`/`headWarning`, computed once at settle time via
// SessionService.describeGateHeadCurrency.
//
// VERIFIED MECHANISM (checked against gate-semaphore.ts/gate-runner.ts, not assumed from the card): the
// build/test child process is NOT spawned at fire time — `GateSemaphore.runExclusive` awaits the queue
// (`acquire()`) BEFORE ever invoking its `fn`, and once admitted, `runGateStep` spawns directly against
// the live worktree path, no checkout/stash/snapshot involved. So a commit landing during the QUEUE WAIT
// (before admission) is fully present in what the gate actually builds/tests — only the fire-time LABEL
// misses it. A commit landing WHILE the gate is already spawned and running is a different, riskier case:
// the process may read a torn mix of old and new files. `describeGateHeadCurrency` takes THREE stamps —
// fire (`startStamp`), admission (`admitStamp`), settle (`settleStamp`) — specifically to tell these
// apart; a cruder start-vs-settle-only comparison cannot.
//
// Three shapes, and the wording must differ so a real warning doesn't get trained out by a benign one
// crying wolf:
//   (A) RACY (concerning) — the worktree changes AFTER admission, i.e. WHILE the gate is actually
//       running. headCurrent must be false, and the warning must say the run's own execution window saw
//       an unstable tree — treat the result as unverified.
//   (B) RELABELED (benign), aka "moved-during-queue-wait" — the worktree changes AFTER fire but BEFORE
//       admission (forced here via a blocker worker holding the one gate-semaphore slot), and nothing
//       moves after that. headCurrent must be false too (the sha genuinely changed), but the warning must
//       say the run's content likely DOES cover the current tree — a different, gentler claim than (A)'s.
//       This is a REAL shape, not a hypothetical: a sibling worker on this same fleet hit it independently
//       the same day this test was written (see the card's follow-up discussion) — it fired run_gate, kept
//       working, and committed before the gate settled.
//   (C) UNCHANGED — nothing happens during the run. headCurrent must be true and headWarning must be
//       absent — the common case must never carry a warning.
//
// Drives the REAL runWorkerGate against REAL git worktrees (via createWorktree), with an injected
// `runGate` seam that controls ONLY when/whether the fake gate command "runs" — the git mutations
// themselves are real `git commit`s the test performs, so the worktree-stamp comparisons are exercised for
// real, not faked.
//
// Run: 1) build daemon (pnpm build), 2) node test/run-gate-head-currency.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { registerForCleanup } from "./_tmp-fixture.mjs";
import { waitUntil as sharedWaitUntil } from "./_wait.mjs";
import { commitAll } from "./_git-commit.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-rghc-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree, removeWorktree } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// GENEROUS syncAttachBudgetMs (card 71a6a29e, sibling of c188412a): the `settled === true` checks assert the OUTCOME, not wall-clock —
// under host load a confirm/self-check outliving the default 12s degrades to pending. DI-seam idiom, never the production constant.
const GENEROUS_SYNC_BUDGET_MS = 600_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Card 7b3a585a (from the 7b634e58 audit): `runWorkerGate` reads a REAL async git subprocess
// (`computeWorktreeGateStamp`) BEFORE the semaphore ever sees the op, so "issue op 1, then op 2" does NOT
// by itself guarantee op 1 is ADMITTED (or queued) first — that depends on how long each op's git
// subprocess takes, which is genuinely elapsed-time dependent, not JS-synchronous-guaranteed. Poll the
// LIVE `snapshotGates()` registry for the actual phase instead of betting a fixed sleep outlasts it.
//
// Card 43f5b242: this file used to keep a local `waitUntil(cond, label, timeoutMs, intervalMs)` wrapper
// here that just forwarded to `sharedWaitUntil` — removed, since its (cond, label, ...) positional order
// put `label` where the shared helper expects a bare timeout number, the exact silent-misread shape that
// card exists to eliminate. Call sites below now call `sharedWaitUntil` directly with an explicit options
// object (same timeoutMs:5000/intervalMs:25 the old wrapper defaulted to — values unchanged).
const GIT_ID = "-c user.email=rghc@loom -c user.name=rghc";
const now = new Date().toISOString();
const ptyStub = () => ({ stop() {}, isAlive() { return false; }, enqueueStdin() {} });

const worktrees = [];
const dbs = [];

async function seedWorkerInDb(db, sfx) {
  // fs.mkdtempSync (not Date.now()-suffixed): this fn runs multiple times PER PROCESS with caller-chosen
  // `sfx` values, so a suffix that only varies cross-process (pid) can't discriminate two same-process
  // calls landing in the same millisecond — only an OS-atomic unique dir does (card 11a25f10).
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `loom-rghc-repo-${sfx}-`));
  registerForCleanup(repo); // this file's own cleanup only rmSync's LOOM_HOME, never this separate repo dir
  fs.writeFileSync(path.join(repo, "README.md"), "# rghc\n");
  execSync(`git init -q && git config user.email rghc@loom && git config user.name rghc`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);

  const P = `rghc-${sfx}`, workerId = `rghc-${sfx}-wkr`;
  const { worktreePath, branch } = await createWorktree(repo, P, `t-${sfx}`);
  worktrees.push([repo, worktreePath]);
  db.insertProject({ id: P, name: `RGHC-${sfx}`, repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${P}-dev`, projectId: P, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: workerId, projectId: P, agentId: `${P}-dev`, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", taskId: null, worktreePath, branch });
  return { workerId, worktreePath };
}

async function seedWorker(sfx) {
  const db = new Db();
  dbs.push(db);
  const { workerId, worktreePath } = await seedWorkerInDb(db, sfx);
  return { db, workerId, worktreePath };
}

try {
  // ── (A) RACY: the worktree changes AFTER admission — WHILE the gate is actually running ───────────
  {
    const { db, workerId, worktreePath } = await seedWorker("a");
    const fakeGate = async (_gate, wt) => {
      // The injected `runGate` IS what runs after admission (it replaces the real spawn in
      // runGateSequential's call site) — mutating here is mutating DURING the gate's own execution
      // window, i.e. strictly after `admitStamp` was already taken.
      fs.writeFileSync(path.join(wt, "late.txt"), "late work\n");
      commitAll(wt, "late commit", GIT_ID);
      return { passed: true };
    };
    const sessions = new SessionService(db, ptyStub(), new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS_SYNC_BUDGET_MS });

    const r = await sessions.runWorkerGate(workerId);
    check("(A) settles inline and passes", r.settled === true && r.ok === true && r.value.passed === true);
    check("(A) headCurrent is false — the tree moved while the gate was running", r.value.headCurrent === false);
    check("(A) headWarning is present", typeof r.value.headWarning === "string");
    check("(A) headWarning reads as the RACY shape (actively running / unverified)", /actively running/i.test(r.value.headWarning ?? "") && /UNVERIFIED/i.test(r.value.headWarning ?? ""));
    check("(A) headWarning does NOT use the benign/relabeled wording", !/STALE LABEL/i.test(r.value.headWarning ?? ""));
    const currentHead = execSync("git rev-parse HEAD", { cwd: worktreePath }).toString().trim();
    check("(A) validatedHead is the PRE-late-commit sha, not the branch's new HEAD", r.value.validatedHead !== currentHead);
  }

  // ── (B) RELABELED (benign) — "moved-during-queue-wait": the worktree changes AFTER fire but BEFORE
  //        admission. Forced by a blocker worker holding the ONE gate-semaphore slot (default cap 1) so
  //        the subject's own run genuinely queues, giving the test a real window to mutate the subject's
  //        worktree BEFORE the subject's own `fn` (and thus its `admitStamp`) ever runs. Mirrors the
  //        two-worker cap-1-queueing pattern worker-run-gate.mjs's own priority-wiring case (J) uses to
  //        force real queueing rather than faking it. ───────────────────────────────────────────────────
  {
    const db = new Db();
    dbs.push(db);
    const { workerId: blockerId } = await seedWorkerInDb(db, "b-blocker");
    const { workerId: subjectId, worktreePath: subjectWt } = await seedWorkerInDb(db, "b-subject");

    const startOrder = [];
    const fakeGate = async (_gate, wt) => {
      const label = wt === subjectWt ? "subject" : "blocker";
      startOrder.push(label);
      if (label === "blocker") await sleep(1200); // holds the only slot long enough to force a real queue
      return { passed: true };
    };
    const sessions = new SessionService(db, ptyStub(), new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS_SYNC_BUDGET_MS });

    const pBlocker = sessions.runWorkerGate(blockerId); // grabs the only slot first
    await sharedWaitUntil(
      () => sessions.snapshotGates().gates.some((g) => g.sessionId === blockerId && g.phase === "running"),
      { timeoutMs: 5000, intervalMs: 25, label: "(B) the blocker genuinely admitted" },
    );
    const pSubject = sessions.runWorkerGate(subjectId); // queues behind the blocker (subject's startStamp
    // is taken now, BEFORE it queues — clean tree, since nothing's been mutated yet)
    await sharedWaitUntil(
      () => sessions.snapshotGates().gates.some((g) => g.sessionId === subjectId && g.phase === "queued"),
      { timeoutMs: 5000, intervalMs: 25, label: "(B) the subject genuinely queued" },
    );

    // The mutation that would have landed "while the worker kept working during the queue wait" — this
    // happens BEFORE the subject's own `fn` (and its `admitStamp`) ever runs, since the blocker still
    // holds the only slot.
    fs.writeFileSync(path.join(subjectWt, "late.txt"), "late work\n");
    commitAll(subjectWt, "late commit during queue wait", GIT_ID);

    const [rBlocker, rSubject] = await Promise.all([pBlocker, pSubject]);
    check("(B) setup: the blocker ran before the subject (proves the subject genuinely queued)", startOrder[0] === "blocker" && startOrder[1] === "subject");
    check("(B) both settle inline and pass", rBlocker.settled === true && rBlocker.ok === true && rSubject.settled === true && rSubject.ok === true && rSubject.value.passed === true);
    check("(B) headCurrent is false — the sha genuinely changed", rSubject.value.headCurrent === false);
    check("(B) headWarning is present", typeof rSubject.value.headWarning === "string");
    check("(B) headWarning reads as the RELABELED/benign shape (stale LABEL, likely covers current code)", /STALE LABEL/i.test(rSubject.value.headWarning ?? "") && /likely DOES cover/i.test(rSubject.value.headWarning ?? ""));
    check("(B) headWarning does NOT use the racy/unverified wording", !/UNVERIFIED/i.test(rSubject.value.headWarning ?? ""));
    const currentHead = execSync("git rev-parse HEAD", { cwd: subjectWt }).toString().trim();
    check("(B) validatedHead is the PRE-queue-wait sha, not the branch's new HEAD", rSubject.value.validatedHead !== currentHead);
  }

  // ── (C) UNCHANGED: nothing happens during the run — no warning, ever ───────────────────────────────
  {
    const { db, workerId } = await seedWorker("c");
    const fakeGate = async () => ({ passed: true });
    const sessions = new SessionService(db, ptyStub(), new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS_SYNC_BUDGET_MS });

    const r = await sessions.runWorkerGate(workerId);
    check("(C) settles inline and passes", r.settled === true && r.ok === true && r.value.passed === true);
    check("(C) headCurrent is true — nothing moved", r.value.headCurrent === true);
    check("(C) headWarning is absent on the common case", r.value.headWarning === undefined);
  }

  // ── (D) UNCHANGED-ON-FAILURE: the currency fields are populated on a FAILING settle too, not just a
  //        passing one — the card's DoD is "every settled result", pass or fail. ───────────────────────
  {
    const { db, workerId } = await seedWorker("d");
    const fakeGate = async (_gate, wt) => {
      fs.writeFileSync(path.join(wt, "late.txt"), "late work\n");
      commitAll(wt, "late commit", GIT_ID);
      return { passed: false, failedStep: "pnpm test", failedStatus: 1, failedSignal: null, failedTimedOut: false, outputTail: "FAIL x" };
    };
    const sessions = new SessionService(db, ptyStub(), new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS_SYNC_BUDGET_MS });

    const r = await sessions.runWorkerGate(workerId);
    check("(D) settles inline and fails", r.settled === true && r.ok === true && r.value.passed === false);
    check("(D) headCurrent is false on a FAILING settle too", r.value.headCurrent === false);
    check("(D) headWarning (RACY shape) is present on a FAILING settle too", /actively running/i.test(r.value.headWarning ?? ""));
  }

  // ── (E) QUEUE-WAIT RELABEL + a mid-run ROUND TRIP (card d099087f): the worktree moves during the queue wait (would be (B)'s benign
  //        "STALE LABEL … likely DOES cover" text), AND inside the gate the HEAD leaves the admitted commit and comes back (detach → commit →
  //        checkout). Settle head === admit head, so the stamps see nothing more; only the round trip can say the run may have tested a mix. ───
  {
    const db = new Db();
    dbs.push(db);
    const { workerId: blockerId } = await seedWorkerInDb(db, "e-blocker");
    const { workerId: subjectId, worktreePath: subjectWt } = await seedWorkerInDb(db, "e-subject");
    const subjectBranch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: subjectWt }).toString().trim();
    let releaseBlocker; const blockerHeld = new Promise((r) => { releaseBlocker = r; }); // released once the subject has queued AND been mutated: an event, not a timer
    const fakeGate = async (_gate, wt) => {
      if (wt !== subjectWt) { await blockerHeld; return { passed: true }; }
      execSync("git checkout -q --detach", { cwd: wt, stdio: "ignore" });
      fs.writeFileSync(path.join(wt, "mid.txt"), "mid-run work\n");
      commitAll(wt, "mid-run detached commit", GIT_ID);
      execSync(`git checkout -q ${subjectBranch}`, { cwd: wt, stdio: "ignore" });
      return { passed: true };
    };
    const sessions = new SessionService(db, ptyStub(), new OrchestrationControl(), { runGate: fakeGate, syncAttachBudgetMs: GENEROUS_SYNC_BUDGET_MS });
    const pBlocker = sessions.runWorkerGate(blockerId);
    await sharedWaitUntil(
      () => sessions.snapshotGates().gates.some((g) => g.sessionId === blockerId && g.phase === "running"),
      { timeoutMs: 5000, intervalMs: 25, label: "(E) the blocker genuinely admitted" },
    );
    const pSubject = sessions.runWorkerGate(subjectId);
    await sharedWaitUntil(
      () => sessions.snapshotGates().gates.some((g) => g.sessionId === subjectId && g.phase === "queued"),
      { timeoutMs: 5000, intervalMs: 25, label: "(E) the subject genuinely queued" },
    );
    fs.writeFileSync(path.join(subjectWt, "late.txt"), "late work\n");
    commitAll(subjectWt, "late commit during queue wait", GIT_ID);
    releaseBlocker();
    const [, rSubject] = await Promise.all([pBlocker, pSubject]);
    check("(E) settles inline and passes", rSubject.settled === true && rSubject.ok === true && rSubject.value.passed === true);
    check("(E) headCurrent is false", rSubject.value.headCurrent === false);
    check("(E) headWarning names the round trip (came back / not reusable), not the understating STALE LABEL text", /came back/i.test(rSubject.value.headWarning ?? "") && !/STALE LABEL/i.test(rSubject.value.headWarning ?? "") && !/likely DOES cover/i.test(rSubject.value.headWarning ?? ""));
  }
  // ── (F) DIRECT unit cases on describeGateHeadCurrency (card 92dcd9f1): the admit-vs-settle RACY check must run BEFORE the
  //        start==settle CLEAN shortcut. A tree that moves during the QUEUE WAIT and moves back during the RUN has start == settle
  //        ≠ admit — the run executed against the ADMIT tree, so it must NOT read headCurrent:true (a reusable self-check).
  //        The DIRTY variant (an uncommitted edit made during the queue wait, reverted mid-run) writes no reflog entry, so
  //        d099087f's roundTrip cannot see it; only the stamp order can. ─────────────────────────────────────────────────────
  {
    const { SessionService: SS } = await import("../dist/sessions/service.js");
    const describe = (s, a, t, rt) => SS.prototype.describeGateHeadCurrency.call({}, s, a, t, rt);
    const T1 = "1".repeat(40), T2 = "2".repeat(40);
    const clean = (head) => ({ head, dirty: false, dirtyHash: null });
    const dirty = (head, h) => ({ head, dirty: true, dirtyHash: h });
    const racy = (r) => r.headCurrent === false && /actively running/i.test(r.headWarning ?? "") && /UNVERIFIED/i.test(r.headWarning ?? "");

    const commitShape = describe(clean(T1), clean(T2), clean(T1), false);
    check("(F1) S=T1 A=T2 T=T1 (commit moved in the queue wait, moved back mid-run) is RACY, not headCurrent:true", racy(commitShape));
    const dirtyShape = describe(clean(T1), dirty(T1, "h"), clean(T1), false);
    check("(F2) S=T1 clean, A=T1 dirty, T=T1 clean (uncommitted edit reverted mid-run) is RACY, not headCurrent:true", racy(dirtyShape));
    const commitShapeRt = describe(clean(T1), clean(T2), clean(T1), true);
    check("(F3) S=T1 A=T2 T=T1 WITH roundTrip keeps the RACY wording (roundTrip decides only where settle === admit)", racy(commitShapeRt) && !/came back/i.test(commitShapeRt.headWarning ?? ""));
    check("(F4) S=T1 A=T1 T=T1 clean, no round trip: headCurrent:true, no warning", (() => { const r = describe(clean(T1), clean(T1), clean(T1), false); return r.headCurrent === true && r.headWarning === undefined; })());
    const rt = describe(clean(T1), clean(T1), clean(T1), true);
    check("(F5) S=A=T clean WITH roundTrip: headCurrent:false, round-trip wording", rt.headCurrent === false && /came back/i.test(rt.headWarning ?? ""));
    const relabel = describe(clean(T1), clean(T2), clean(T2), false);
    check("(F6) S=T1 A=T2=T2 (queue-wait move, stable after admission) stays the benign RELABELED shape", relabel.headCurrent === false && /STALE LABEL/i.test(relabel.headWarning ?? ""));
    const relabelRt = describe(clean(T1), clean(T2), clean(T2), true);
    check("(F7) RELABELED + roundTrip reads as the round-trip wording, not STALE LABEL", relabelRt.headCurrent === false && /came back/i.test(relabelRt.headWarning ?? "") && !/STALE LABEL/i.test(relabelRt.headWarning ?? ""));
    const unknown = describe(clean(T1), clean(null), clean(T1), false);
    check("(F8) a null stamp is still UNKNOWN", unknown.headCurrent === false && /UNKNOWN/i.test(unknown.headWarning ?? ""));
    // Card 9b494e5b: a settle stamp that is DIRTY names its entries (status + path, no content) in the RACY warning.
    const dirtyAtSettle = { ...dirty(T1, "h2"), dirtyEntries: { entries: [{ status: " M", path: "src/a.ts" }, { status: "??", path: "out.log" }], truncatedCount: 3 } };
    const named = describe(dirty(T1, "h1"), dirty(T1, "h1"), dirtyAtSettle, false);
    check("(F9) a dirty settle stamp's entries are named in the RACY headWarning (bounded, with the truncation count)",
      racy(named) && /\[ M\] src\/a\.ts, \[\?\?\] out\.log, … and 3 more/.test(named.headWarning ?? ""));
    check("(F9) [control] a clean settle stamp adds no dirty note", !/\[dirty:/.test(describe(clean(T1), clean(T2), clean(T1), false).headWarning ?? ""));
  }
} finally {
  for (const [repo, wt] of worktrees) { if (wt) { try { await removeWorktree(repo, wt); } catch { /* best-effort */ } } }
  for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a settled run_gate result states plainly whether validatedHead is still the branch HEAD, distinguishing a RACY mid-run change (unverified) from a RELABELED queue-wait change (likely still covered) from the unchanged common case, on both pass and fail outcomes."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
