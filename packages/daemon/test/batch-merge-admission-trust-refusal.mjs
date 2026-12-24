import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 89c4c950 — history/design: docs/decisions/89c4c950-batch-admission-trust-refusal-short-circuit.md.
//   (A) a real commondir-trust-pin mismatch at the admission-time read ⇒ the gate command is NEVER
//       invoked (0 calls — not stubbed-but-uncounted), no per-candidate fallback starts, the durable
//       pending_gate_ops row records a "skipped" verdict (never "pass"/"fail"), and the result carries
//       the SAME `canonicalTrustRefusal:true` shape the end-of-gate arm produces — discriminated from a
//       forfeit by asserting NO `batch_merge_forfeited` event was filed.
//   (B) regression control — an ordinary admission-time FORFEIT (main moved, no trust condition) still
//       behaves exactly as before this card: the batch's own gate is still never invoked, but BOTH
//       candidates' own solo fallback IS started and a `batch_merge_forfeited` event IS filed.
// Hermetic, no daemon. Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/batch-merge-admission-trust-refusal.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempManaged, registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
import { awaitTrackedSettle } from "./_settle-tracked-monotonic.mjs";

useOwnLoomHome("loom-bmatr-home-");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { registerCommondirTrustPinLookup, canonicalGit, CanonicalGitWorkingTreeListingRefusal } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=bmatr@loom -c user.name=bmatr";
const now = new Date().toISOString();
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const dbs = [];
const worktrees = [];

function makeRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# bmatr\n");
  execSync(`git init -q && git config user.email bmatr@loom && git config user.name bmatr`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}

async function cutBranch(repo, projId, label, file, content) {
  const taskId = `bmatr-task-${label}-${sfx}`;
  const { worktreePath, branch } = await createWorktree(repo, projId, taskId);
  fs.writeFileSync(path.join(worktreePath, file), content);
  commitAll(worktreePath, `${label}`, GIT_ID);
  return { taskId, branch, worktreePath };
}

function setupBatchProject(label) {
  const projId = `bmatr-${label}-proj-${sfx}`, agentId = `bmatr-${label}-agent-${sfx}`, mgrId = `bmatr-${label}-mgr-${sfx}`;
  const repo = path.join(os.tmpdir(), `loom-bmatr-${label}-${sfx}`);
  return { projId, agentId, mgrId, repo };
}

async function seedTwoWorkers(db, P) {
  makeRepo(P.repo);
  db.insertProject({ id: P.projId, name: `BMATR-${P.projId}`, repoPath: P.repo, vaultPath: P.repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: P.agentId, projectId: P.projId, name: "dev", startupPrompt: "", position: 0 });
  db.insertSession({ id: P.mgrId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: P.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const a = await cutBranch(P.repo, P.projId, `${P.projId}-a`, "feature-a.txt", "work a\n");
  const b = await cutBranch(P.repo, P.projId, `${P.projId}-b`, "feature-b.txt", "work b\n");
  const wA = `${P.projId}-wkr-a`, wB = `${P.projId}-wkr-b`;
  for (const [wId, w] of [[wA, a], [wB, b]]) {
    db.insertTask({ id: w.taskId, projectId: P.projId, title: `feat(test): ${w.taskId}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ id: wId, projectId: P.projId, agentId: P.agentId, engineSessionId: null, title: null, cwd: w.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: P.mgrId, taskId: w.taskId, worktreePath: w.worktreePath, branch: w.branch });
  }
  return { wA, wB, worktreePaths: [a.worktreePath, b.worktreePath] };
}

// The root a stand-in git passes `canonicalGit` for a call at `p`: the landed repository, except for the rule
// check's own throwaway repository, which production trusts as itself.
const trustedFor = (p, mainRoot) => (path.basename(p).startsWith("loom-rules-") ? p : mainRoot);
const isAdmissionRead = (P, p, args) => p === P.repo && args.length === 4
  && args[0] === "rev-parse" && args[1] === "HEAD" && args[2] === "--symbolic-full-name" && args[3] === "HEAD";

/** A stand-in git in which the calls `refuses(p, args)` picks meet a pin that does not match, or throw the error it returns. */
function faultingFactory(P, refuses) {
  let lookupArmed = false;
  registerCommondirTrustPinLookup((_p) => (lookupArmed
    ? { toplevel: "C:\\fake\\pinned", pinnedAt: "2026-01-01T00:00:00.000Z", source: "bind", projectId: "p", repoKey: "r" }
    : null));
  return (p, ms) => ({
    async raw(args) {
      const picked = refuses(p, args);
      if (picked instanceof Error) throw picked;
      lookupArmed = picked;
      try {
        return await canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, P.repo)).raw(args);
      } finally {
        lookupArmed = false;
      }
    },
  });
}

/** Two workers in a fresh project, landed by one batch (or `solo`: the first one confirmed) over a faulting git. */
async function faulted(label, refuses, solo = false, prepare = undefined) {
  const P = setupBatchProject(label);
  const db = new Db(); dbs.push(db);
  const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
  const { wA, wB, worktreePaths } = await seedTwoWorkers(db, P);
  worktrees.push(...worktreePaths);
  prepare?.(P, worktreePaths);
  const head = execSync("git rev-parse HEAD", { cwd: P.repo }).toString().trim();
  const factory = faultingFactory(P, (p, args) => refuses(P, p, args));
  const gateCalls = [];
  const runGate = async (_gate, worktreePath) => { gateCalls.push(worktreePath); return { passed: true, steps: [] }; };
  const factories = solo === "both" ? { batchFfGitFactory: factory, soloMergeGitFactory: factory } : solo ? { soloMergeGitFactory: factory } : { batchFfGitFactory: factory };
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { runGate, ...factories });
  const r = await awaitTrackedSettle(() => (solo === true ? sessions.confirmWorkerMergeTracked(P.mgrId, wA) : sessions.mergeBatchTracked(P.mgrId, [wA, wB])), { label, timeoutMs: 240_000, pendingOps: sessions.pendingOps });
  // Any fallback confirm the batch did not wait for has settled before the checkout is looked at.
  for (const op of sessions.pendingOps.listByManager(P.mgrId, "merge")) await sessions.pendingOps.awaitSettleByOpId(op.opId, 240_000);
  registerCommondirTrustPinLookup(undefined);
  const value = r.value ?? {};
  const row = value.opId ? db.listPendingGateOps().find((x) => x.opId === value.opId) : undefined;
  const dropEvents = db.listEventsSince(0, 100000).filter((e) => e.kind === "batch_merge_dropped" && e.managerSessionId === P.mgrId);
  return { P, value, row, gateCalls, dropEvents, moved: execSync("git rev-parse HEAD", { cwd: P.repo }).toString().trim() !== head };
}

/** The repository asks for signed commits, and both branch tips carry a signature it trusts (SSH, ssh-keygen). */
function signedTips(P, worktreePaths) {
  const keys = mkdtempManaged("bmatr-k-");
  const key = path.join(keys, "trusted");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "trusted", "-f", key], { stdio: "pipe" });
  const allowed = path.join(keys, "allowed");
  fs.writeFileSync(allowed, `bmatr@loom ${fs.readFileSync(`${key}.pub`, "utf8")}`);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(P.repo, "config", "gpg.format", "ssh");
  git(P.repo, "config", "gpg.ssh.allowedSignersFile", allowed);
  for (const wt of worktreePaths) git(wt, "-c", `user.signingkey=${key}`, "commit", "--amend", "--no-edit", "-qS");
  git(P.repo, "config", "merge.verifySignatures", "true");
}

/** What a batch refused during assembly must look like, with `picked` candidates picked until then. */
function checkAssemblyRefusal(tag, t, picked) {
  const { value, row, gateCalls, moved } = t;
  check(`${tag} canonicalTrustRefusal:true, ok:false, nothing landed and main did not move`, value.ok === false && value.canonicalTrustRefusal === true && value.landed?.length === 0 && !moved);
  check(`${tag} no gate ran at all`, gateCalls.length === 0);
  check(`${tag} no per-branch fallback: both candidates reported, neither started`, value.fallback?.length === 2 && value.fallback.every((f) => f.started === false));
  check(`${tag} the row is "skipped" under its own skipReason, batchBranchCount ${picked}, batchLanded:false`, row?.verdict === "skipped" && row?.verdictPayload?.skipReason === "canonical-trust-refusal-at-assembly" && row?.verdictPayload?.batchBranchCount === picked && row?.verdictPayload?.batchLanded === false);
  check(`${tag} neither the reason nor the row claims a throwaway repository or a worker_merge_confirm`, !/throwaway repository|worker_merge_confirm/.test(`${value.reason} ${row?.verdictPayload?.reason}`));
  check(`${tag} the refused candidate is not recorded as dropped (no batch_merge_dropped event)`, t.dropEvents.length === 0);
}

try {
  // ── (A) ADMISSION-TIME TRUST REFUSAL — a real commondir-trust-pin mismatch at the admission read ────
  {
    console.log("\n— (A) admission-time trust refusal: a real commondir-trust-pin mismatch —");
    const P = setupBatchProject("trustrefusal");
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const { wA, wB, worktreePaths } = await seedTwoWorkers(db, P);
    worktrees.push(...worktreePaths);

    // Mirrors merge-confirm-verdict-cache-union-merge-refusal.mjs's own (B1) isolation technique: the
    // lookup is GLOBAL, so it is armed ONLY around a call targeting the canonical repo directly — never a
    // batch-worktree-targeting assembly call — isolating the fault to exactly the admission-time read.
    // Armed only from the admission read on: since card cb762c4b assembly reads the main checkout too (rows (C)-(G)).
    let admissionReached = false;
    const factory = faultingFactory(P, (p, args) => {
      if (isAdmissionRead(P, p, args)) admissionReached = true;
      return admissionReached && p === P.repo;
    });
    let gateCalls = 0;
    const fakeGate = async () => { gateCalls++; return { passed: true, steps: [] }; };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { runGate: fakeGate, batchFfGitFactory: factory });

    const r = await awaitTrackedSettle(() => sessions.mergeBatchTracked(P.mgrId, [wA, wB]), { label: "(A) admission-trust-refusal batch", timeoutMs: 240_000, pendingOps: sessions.pendingOps });
    registerCommondirTrustPinLookup(undefined);

    check("(A) settled ok (mergeBatchTracked itself never rejects)", r.settled === true && r.ok === true);
    const value = r.value;
    check("(A) batch outcome is ok:false", !!value && value.ok === false);
    check("(A) carries its OWN distinct flag, canonicalTrustRefusal:true", value?.canonicalTrustRefusal === true);
    check("(A) carries NO forfeited/quarantined/indexLockPresent/branchDiverted/unverified/batchHeadMoved flag", !value?.forfeited && !value?.quarantined && !value?.indexLockPresent && !value?.branchDiverted && !value?.unverified && !value?.batchHeadMoved);
    check("(A) nothing landed", Array.isArray(value?.landed) && value.landed.length === 0);
    check("(A) THE DISCRIMINATING CHECK: the real gate command was NEVER invoked (0 calls, not merely uncounted)", gateCalls === 0);
    check("(A) NO per-candidate fallback was started (same no-fallback posture as quarantined) — both candidates are reported, neither started (length check guards against a vacuous every() on an empty array)", Array.isArray(value?.fallback) && value.fallback.length === 2 && value.fallback.every((f) => f.started === false));

    const opId = value?.opId;
    check("(A) a build_gate tombstone opId was minted", typeof opId === "string" && opId.length > 0);
    if (opId) {
      const st = sessions.gateStatus(opId);
      check("(A) gate_status(opId) settles (never lingers running/queued)", st?.state === "settled");
      const row = db.listPendingGateOps().find((x) => x.opId === opId);
      check("(A) the durable row's verdict kind is \"skipped\" (the gate genuinely never ran — never \"fail\")", row?.verdict === "skipped");
      check("(A) the verdict's skipReason names the admission trust refusal specifically", row?.verdictPayload?.skipReason === "canonical-trust-refusal-at-admission");
      check("(A) batchBranchCount survives as the REAL assembled count (2), never falsified to 0", row?.verdictPayload?.batchBranchCount === 2);
      check("(A) batchLanded:false — the separate, later fact that nothing actually landed", row?.verdictPayload?.batchLanded === false);
    }

    const forfeitEvent = db.getLatestEventForManagerByKind(P.mgrId, "batch_merge_forfeited");
    check("(A) THE DISCRIMINATING CHECK: NO batch_merge_forfeited event was filed (this is a trust refusal, never a forfeit)", !forfeitEvent);
  }

  // ── (B) REGRESSION CONTROL — an ordinary admission-time FORFEIT still behaves exactly as before ─────
  {
    console.log("\n— (B) regression control: an ordinary admission-time forfeit (main moved) —");
    const P = setupBatchProject("forfeitctrl");
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const { wA, wB, worktreePaths } = await seedTwoWorkers(db, P);
    worktrees.push(...worktreePaths);

    const state = { fired: 0 };
    const factory = (repoPath, blockTimeoutMs) => ({
      raw: async (args) => {
        const real = canonicalGit(repoPath, blockTimeoutMs, undefined, undefined, undefined, trustedFor(repoPath, P.repo));
        if (isAdmissionRead(P, repoPath, args) && state.fired === 0) {
          state.fired++;
          fs.writeFileSync(path.join(P.repo, "concurrent-main-advance.txt"), "someone else landed before admission\n");
          commitAll(P.repo, "concurrent landing before admission", GIT_ID);
          return real.raw(args);
        }
        return real.raw(args);
      },
    });
    const gateCalls = [];
    const fakeGate = async (_gate, worktreePath) => { gateCalls.push(worktreePath); return { passed: true, steps: [] }; };
    // A fallback confirm the batch could not wait for keeps running after the batch has settled, and may not have
    // reached its gate yet. Held here so that happens every time, not only on a loaded host: the second
    // candidate's forward of main (before its gate) waits until the batch result is in.
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    let firstForwarded;
    const unionMergeGitFactory = (p, ms) => ({
      async raw(args) {
        if (worktreePaths.includes(p)) {
          firstForwarded ??= p;
          if (p !== firstForwarded) await released;
        }
        return canonicalGit(p, ms, undefined, undefined, undefined, P.repo).raw(args);
      },
    });
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { runGate: fakeGate, batchFfGitFactory: factory, unionMergeGitFactory });

    const r = await awaitTrackedSettle(() => sessions.mergeBatchTracked(P.mgrId, [wA, wB]), { label: "(B) admission-forfeit-control batch", timeoutMs: 240_000, pendingOps: sessions.pendingOps });
    check(`(B) (control) the batch settled before the held fallback reached its gate (${gateCalls.length} gate call(s) then)`, gateCalls.length < 2);
    release();
    // The count below is read once every fallback confirm has settled.
    for (const op of sessions.pendingOps.listByManager(P.mgrId, "merge")) await sessions.pendingOps.awaitSettleByOpId(op.opId, 240_000);

    check("(B) settled ok", r.settled === true && r.ok === true);
    const value = r.value;
    // `MergeBatchResult` (the top-level return) has no `forfeited` boolean of its own — that field lives
    // only on the internal `RunBatchedMergeResult` (batch-merge.ts). The forfeit's own public shape is
    // the generic `!result.ok` fallback-with-reason return, discriminated by its reason text and the TWO
    // started:true fallback candidates (unlike (A)'s trust refusal, which starts none).
    check("(B) batch outcome is ok:false, reason names the forfeit (canonical main advanced)", !!value && value.ok === false && typeof value.reason === "string" && value.reason.includes("canonical main advanced"));
    check("(B) carries NO canonicalTrustRefusal flag (this is an ordinary forfeit)", !value?.canonicalTrustRefusal);
    check("(B) BOTH candidates' own solo fallback was started (unlike (A)'s no-fallback trust refusal)", Array.isArray(value?.fallback) && value.fallback.length === 2 && value.fallback.every((f) => f.started === true));
    // Unlike (A)'s trust refusal (no-fallback), a forfeit DOES start a per-candidate solo fallback
    // (unchanged by this card) — each candidate's own confirm re-gates via this SAME `this.runGate` stub,
    // so `gateCalls` here counts THOSE two solo gates, never the batch's own (which never spawns).
    check(`(B) THE DISCRIMINATING CHECK: the BATCH's own gate command was never invoked — only the two candidates' own solo fallback confirms ran (never a batch-* worktree); ${gateCalls.length} gate call(s), want 2`, gateCalls.length === 2 && gateCalls.every((wt) => wt === worktreePaths[0] || wt === worktreePaths[1]));

    const opId = value?.opId;
    if (opId) {
      const row = db.listPendingGateOps().find((x) => x.opId === opId);
      check("(B) the durable row's verdict kind is still \"skipped\" with the FORFEIT skipReason, unchanged by this card", row?.verdict === "skipped" && row?.verdictPayload?.skipReason === "forfeited-at-admission");
    }
    const forfeitEvent = db.getLatestEventForManagerByKind(P.mgrId, "batch_merge_forfeited");
    check("(B) a batch_merge_forfeited event WAS filed (unchanged forfeit behavior)", !!forfeitEvent && forfeitEvent.detail?.opId === opId);
  }

  // ── (C)-(G) a refusal during ASSEMBLY, where the branch's two checks call the canonical repository ──
  {
    console.log("\n— (C) refused at the signature check, first candidate —");
    checkAssemblyRefusal("(C)", await faulted("sigfirst", (P, p) => p === P.repo), 0);
  }
  {
    console.log("\n— (D) refused at the rule check's git init, second candidate, the first already picked —");
    let inits = 0;
    const t = await faulted("initsecond", (P, p, args) => p === P.repo && args[0] === "init" && ++inits >= 2);
    check("(D) (control) the second init was reached", inits === 2);
    checkAssemblyRefusal("(D)", t, 1);
  }
  {
    console.log("\n— (E) refused, and the batch worktree's rollback refused too —");
    let refused = false, batchWorktree;
    const t = await faulted("rollback", (P, p, args) => {
      if (p === P.repo && args[0] === "init") return (refused = true);
      if (refused && p !== P.repo && args[0] === "reset") { batchWorktree = p; return true; }
      return false;
    });
    check("(E) (control) the rollback's reset was reached", !!batchWorktree);
    // The op removes the batch worktree, so Loom's own sentence names no folder; a quoted refusal still may.
    check("(E) the reason keeps ROLLBACK FAILED, and Loom's own sentence names no batch worktree folder", /ROLLBACK FAILED — the batch worktree may hold residue: /.test(t.value.reason ?? ""));
    checkAssemblyRefusal("(E)", t, 0);
  }
  {
    console.log("\n— (F) refused in the rule check's own throwaway repository: only that candidate drops —");
    let fired = 0;
    const t = await faulted("helper", (_P, p) => path.basename(p).startsWith("loom-rules-") && ++fired === 1);
    check("(F) (control) the helper call was reached", fired >= 1);
    check("(F) the batch goes on: no canonicalTrustRefusal, one candidate lands behind the batch gate", !t.value.canonicalTrustRefusal && t.value.ok === true && t.value.landed?.length === 1);
    check("(F) the other is handed to its own confirm, and its reason names the throwaway repository", t.value.fallback?.length === 1 && t.value.fallback[0].started === true && /Loom's own throwaway repository/.test(t.value.fallback[0].reason));
  }
  {
    console.log("\n— (H) refused, and the rollback's reset ends in a kill nobody confirmed: it stays a quarantine —");
    let refused = false, killed = false;
    const t = await faulted("quarantine", (P, p, args) => {
      if (p === P.repo && args[0] === "init") return (refused = true);
      if (refused && p !== P.repo && args[0] === "reset") {
        killed = true;
        return new Error("git reset --hard (batch land rollback) exceeded 500ms, killed, but did not die within 500ms — giving up (hung git child?)");
      }
      return false;
    });
    check("(H) (control) the rollback's reset was reached", killed);
    check("(H) the batch is a quarantine, not a trust refusal", t.value.quarantined === true && !t.value.canonicalTrustRefusal);
    check("(H) no gate and no per-branch fallback", t.gateCalls.length === 0 && t.value.fallback?.length === 2 && t.value.fallback.every((f) => f.started === false));
  }
  {
    console.log("\n— (I) signatures asked for, only verify-commit refused: the batch ends and no solo gate runs —");
    let fired = 0;
    const t = await faulted("verify", (P, p, args) => p === P.repo && args[0] === "verify-commit" && ++fired > 0, false, signedTips);
    check("(I) (control) verify-commit was reached", fired > 0);
    checkAssemblyRefusal("(I)", t, 0);
  }
  {
    console.log("\n— (J) a caller bug at the git init (the listing refusal) drops one candidate and does not end the batch —");
    let fired = 0;
    const t = await faulted("listing", (P, p, args) => (p === P.repo && args[0] === "init" && ++fired === 1 ? new CanonicalGitWorkingTreeListingRefusal("injected: a working-tree name listing") : false));
    check("(J) (control) the init was reached", fired >= 1);
    check("(J) the batch goes on: no canonicalTrustRefusal, one candidate lands", !t.value.canonicalTrustRefusal && t.value.ok === true && t.value.landed?.length === 1);
    check("(J) the other is dropped by name and handed to its own confirm", t.dropEvents.length === 1 && t.value.fallback?.length === 1 && t.value.fallback[0].started === true);
  }
  // The read of the checked-out branch fails (no refusal): it never counts as "checked". (K) batch, with the solo
  // fallbacks over the same failing git; (L) a solo landing's own preview.
  const branchReadFails = (seen) => (P, p, args) => (p === P.repo && args[0] === "rev-parse" && args[1] === "--symbolic-full-name"
    ? new Error(`git rev-parse --symbolic-full-name HEAD timed out (call ${++seen.reads})`) : false);
  {
    console.log("\n— (K) the signature check's read of the checked-out branch fails in a batch —");
    const seen = { reads: 0 };
    const t = await faulted("sigread", branchReadFails(seen), "both");
    check("(K) (control) the read was reached", seen.reads >= 2);
    check("(K) main did not move and the batch landed nothing", !t.moved && t.value.landed?.length === 0 && !t.value.canonicalTrustRefusal);
    check("(K) both candidates are dropped, each naming the read", t.dropEvents.length === 2 && t.dropEvents.every((e) => /could not check the branch's signature: .*rev-parse --symbolic-full-name HEAD timed out/.test(e.detail?.reason ?? "")));
  }
  {
    console.log("\n— (L) the same read fails in a solo landing's preview —");
    const seen = { reads: 0 };
    const t = await faulted("previewread", branchReadFails(seen), true);
    check("(L) (control) the read was reached", seen.reads >= 1);
    check("(L) not merged, main did not move", t.value.merged === false && !t.moved);
    check("(L) the reason says nothing was changed and names the read", /nothing was changed: .*rev-parse --symbolic-full-name HEAD timed out/.test(t.value.reason ?? ""));
  }
  for (const [what, hits] of [["signature check", (args) => args.includes("merge.verifySignatures")], ["rule check's git init", (args) => args[0] === "init"]]) {
    console.log(`\n— (G) solo landing, refused at the ${what} —`);
    let fired = 0;
    const t = await faulted(what === "signature check" ? "solosig" : "soloinit", (P, p, args) => p === P.repo && hits(args) && ++fired > 0, true);
    check(`(G) ${what} (control) the call was reached`, fired > 0);
    check(`(G) ${what}: canonicalTrustRefusal:true, not merged, main did not move`, t.value.canonicalTrustRefusal === true && t.value.merged === false && !t.moved);
  }
} finally {
  for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  registerCommondirTrustPinLookup(undefined);
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
