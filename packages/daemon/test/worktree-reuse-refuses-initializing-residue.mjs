import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 75336269 — every IN-PLACE reuser of a worker's worktree dir refuses a `locked initializing` residue (a killed
// `git worktree add`'s partial checkout), through ONE sync, git-free reader (`checkWorktreeReusable`). Record:
// docs/decisions/75336269-*.md; the createWorktree-side heal it complements: docs/decisions/009976a4-*.md.
//
// Each reuser has a leg RED without the check and GREEN with it, on a REAL git worktree whose admin record carries the
// killed-add shape (`locked` = "initializing", a leftover admin `index.lock`, a tracked file missing from the checkout):
//   (R1) resumeWorkerForManager — worker_resume of a stopped worker AND worker_unpark of a parked one: typed refusal
//        `worktree-initializing-residue`, nothing spawned, nothing mutated;
//   (R2) resume() — the sync choke point the boot / crash / wake / REST resumes all share: throws the typed refusal,
//        never marks the session dead;
//   (R3) resumeFleetOnBoot (default resume path) — counts the residue worker `failed`, resumes its healthy sibling;
//   (R4) recycleWorker — refused BEFORE `recycle_begin` (no successor row, predecessor untouched);
//   (U)  the reader itself: human lock / no lock / no .git / .git dir / malformed / escaping / oversize links, plus the
//        ONE-retry-then-transient contract on an fs error (fs.openSync fault-injected), plus the unreadable-lock
//        (a directory in place of the `locked` file) leg through every reuser being transient and self-healing;
//   (X)  cross-check: on the simulated killed checkout this sync reader and 009976a4's `listLockedInitializing`
//        (the real `git worktree list` read) agree, for residue, no lock and a human lock.
// The merge-confirm reuser is in worktree-reuse-refuses-initializing-residue-merge-confirm.mjs; the same agreement on a
// REAL killed add is in worktree-reuse-real-killed-add.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("wrir-");
requireHermeticEnv();
const tmpHome = process.env.LOOM_HOME;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome; // Windows: os.homedir() reads USERPROFILE (engine-transcript root)
process.env.HOME = sandboxHome;

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { checkWorktreeReusable, listLockedInitializing, normForCompare, WorktreeReuseRefusal, WORKTREE_ADMIN_SCAN_MAX_ENTRIES } = await import("../dist/git/worktrees.js");
const { registerCommondirTrustPinLookup, resolveTrustedToplevel } = await import("../dist/git/bounded.js");
const { literalRepoPathKey } = await import("../dist/git/repo-lock.js");
const { WakeDeferredError } = await import("../dist/orchestration/wake.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { normalizeResumeOneResult, worktreeReuseResumeReason } = await import("../dist/orchestration/resume-nudge.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const exitCbs = new Map();
const spawned = [];
function makeFakePty(sessionId) {
  return {
    pid: 4242, write: () => {}, onData: () => ({ dispose() {} }),
    onExit(cb) { exitCbs.set(sessionId, cb); return { dispose() {} }; },
    kill() { const cb = exitCbs.get(sessionId); if (cb) cb({ exitCode: 0 }); },
    resize: () => {},
  };
}
class TestPtyHost extends PtyHost {
  sweepOrphanedDescendants(_rootPid) {}
  createPty(opts) { spawned.push({ sessionId: opts.sessionId, resumeId: opts.resumeId ?? null }); return makeFakePty(opts.sessionId); }
  reapExitedDescendants(_rootPid) {} async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
}
function writeFakeTranscript(cwd, engineSessionId) {
  const engineDir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, `${engineSessionId}.jsonl`), "");
}
const quiet = async (fn) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

let n = 0;
function makeHarness({ bindSub = false } = {}) {
  const tag = `h${++n}`;
  const db = new Db(path.join(tmpHome, `${tag}.db`));
  let sessions;
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onContextStats() {}, onRateLimited() {},
    onBusy(id, busy) { sessions.handleBusyEdge(id, busy); },
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); const exited = db.getSession(id); if (exited) sessions.archiveOnExit(exited); },
  };
  const host = new TestPtyHost(events);
  const origStop = host.stop.bind(host);
  host.stop = (id, mode) => origStop(id, "hard");
  sessions = new SessionService(db, host, new OrchestrationControl());
  const now = new Date().toISOString();
  const P = `wrir-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# fixture\n");
  fs.writeFileSync(path.join(repoDir, "other.txt"), "other\n");
  fs.mkdirSync(path.join(repoDir, "sub"));
  fs.writeFileSync(path.join(repoDir, "sub", "f.txt"), "sub\n");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-q", "-m", "init");
  const boundPath = bindSub ? path.join(repoDir, "sub") : repoDir; // a SUBDIR-bound project has no `.git` of its own
  db.insertProject({ id: P, name: P, repoPath: boundPath, vaultPath: boundPath, config: { permission: { startupModeCycles: 0 }, orchestration: { maxConcurrentWorkers: 5 } }, createdAt: now, archivedAt: null });
  const agentId = `${P}-agent`;
  db.insertAgent({ id: agentId, projectId: P, name: "Worker", startupPrompt: "", position: 0 });
  db.insertSession({ id: `${P}-mgr`, projectId: P, agentId, engineSessionId: `eng-${P}-mgr`, title: null, cwd: repoDir, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  const mgr = `${P}-mgr`;
  /** A live worker on a REAL git worktree; `shape` = null (healthy) | "residue" | "human" (a human's lock reason). */
  const makeWorker = (id, shape = null) => {
    const taskId = `T-${id}`;
    const wt = path.join(tmpHome, `wt-${tag}-${id}`);
    const br = `loom/${taskId}`;
    git(repoDir, "worktree", "add", "-q", "-b", br, wt);
    db.insertTask({ id: taskId, projectId: P, title: taskId, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ id, projectId: P, agentId, engineSessionId: null, title: null, cwd: wt, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgr, taskId, branch: br, worktreePath: wt });
    host.spawn({ sessionId: id, cwd: wt, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
    host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
    writeFakeTranscript(wt, `eng-${id}`);
    db.incrementTurnSeq(id);
    if (shape) lockAs(repoDir, wt, shape);
    return wt;
  };
  return { db, host, sessions, P, mgr, repoDir, boundPath, now, agentId, makeWorker };
}
/** The admin dir the worktree's own `.git` link names. */
const adminOf = (wt) => fs.readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
/** Make a real worktree look like a killed add (or a human-locked one). */
function lockAs(repoDir, wt, shape) {
  const admin = adminOf(wt);
  if (shape === "residue") {
    fs.writeFileSync(path.join(admin, "locked"), "initializing\n");
    fs.writeFileSync(path.join(admin, "index.lock"), "");
    fs.rmSync(path.join(wt, "other.txt")); // a tracked file the killed checkout never wrote
  } else if (shape === "human") {
    fs.writeFileSync(path.join(admin, "locked"), "kept for a human\n");
  }
}
const unlock = (wt) => { fs.rmSync(path.join(adminOf(wt), "locked"), { recursive: true, force: true }); };
const stop = async (h, id) => { await h.sessions.stopWorker(h.mgr, id, "hard"); };
/** resumeWorkerForManager, with a throw turned into a result (so a missing check reads as a FAIL line, not a crash). */
const tryResume = (h, id, opts) => h.sessions.resumeWorkerForManager(h.mgr, id, opts).catch((e) => ({ resumed: false, refused: false, reason: `threw: ${e.message}`, message: String(e.message) }));

try {
  // ==================== (R1) resumeWorkerForManager: worker_resume + worker_unpark ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("r1-w", "residue");
    h.makeWorker("r1-ok");
    await stop(h, "r1-w"); await stop(h, "r1-ok");
    const retiredBefore = h.db.isWorkerRetirementActive("r1-w");
    spawned.length = 0;
    const r = await tryResume(h, "r1-w", { source: "resume_tool" });
    check("(R1) worker_resume on a killed-add residue is refused", r.resumed === false && r.refused === true);
    check("(R1) the reason is the TYPED kind, not prose", r.reason === "worktree-initializing-residue");
    check("(R1) the message names the dir and the remedy (worker_spawn re-dispatch)", r.message.includes(wt) && /worker_spawn/.test(r.message));
    check("(R1) nothing was spawned and nothing mutated (retirement bar untouched, still exited)", spawned.length === 0 && h.db.isWorkerRetirementActive("r1-w") === retiredBefore && h.db.getSession("r1-w").processState === "exited");
    check("(R1) the dir was not touched (still has its admin lock and the missing file stays missing)", fs.readFileSync(path.join(adminOf(wt), "locked"), "utf8").trim() === "initializing" && !fs.existsSync(path.join(wt, "other.txt")));
    // control: the SAME call on a healthy twin resumes
    const rc = await tryResume(h, "r1-ok", { source: "resume_tool" });
    check("(R1 control) a healthy worktree resumes through the same call", rc.resumed === true);

    // unpark: a parked worker whose dir turned out to be residue
    const h2 = makeHarness();
    h2.makeWorker("r1-p", "residue");
    h2.sessions.parkWorker(h2.mgr, "r1-p", { minutes: 10 });
    spawned.length = 0;
    const ru = await tryResume(h2, "r1-p", { source: "unpark" });
    check("(R1) worker_unpark on a killed-add residue is refused with the typed kind, nothing spawned", ru.resumed === false && ru.reason === "worktree-initializing-residue" && spawned.length === 0 && h2.db.isWorkerParked("r1-p") === true);
  }

  // ==================== (R2) resume() — the sync choke point ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("r2-w", "residue");
    h.makeWorker("r2-ok");
    h.host.stop("r2-w", "hard"); h.host.stop("r2-ok", "hard");
    let err = null;
    try { h.sessions.resume("r2-w"); } catch (e) { err = e; }
    check("(R2) resume() throws a typed WorktreeReuseRefusal for the residue", err instanceof WorktreeReuseRefusal && err.kind === "worktree-initializing-residue" && err.transient === false);
    check("(R2) it names the dir", !!err && err.message.includes(wt));
    check("(R2) the session is NOT marked dead (resumability unchanged) and nothing was spawned", h.db.getSession("r2-w").resumability === "resumable" && !h.host.isAlive("r2-w"));
    let okErr = null;
    try { h.sessions.resume("r2-ok"); } catch (e) { okErr = e; }
    check("(R2 control) a healthy worktree resumes through the same call", okErr === null && h.host.isAlive("r2-ok"));
    // a human lock (any reason but git's own `initializing`) is NEVER mistaken for residue
    const h3 = makeHarness();
    h3.makeWorker("r2-h", "human");
    h3.host.stop("r2-h", "hard");
    let humanErr = null;
    try { h3.sessions.resume("r2-h"); } catch (e) { humanErr = e; }
    check("(R2 control) a human-locked worktree is not refused", humanErr === null && h3.host.isAlive("r2-h"));
  }

  // ==================== (R3) boot: resumeFleetOnBoot's default path counts it failed ====================
  {
    const h = makeHarness();
    h.makeWorker("r3-bad", "residue");
    h.makeWorker("r3-good");
    h.host.stop("r3-bad", "hard"); h.host.stop("r3-good", "hard");
    const intent = { reason: "deploy", managerSessionId: h.mgr, requestedAt: h.now, resume: ["r3-bad", "r3-good"].map((sessionId) => ({ sessionId, role: "worker", parentSessionId: h.mgr })) };
    const res = await quiet(() => h.sessions.resumeFleetOnBoot(intent, { deployStaleness: { stale: false, signals: [] } }));
    check("(R3) the residue worker lands in `failed`", res.failed.includes("r3-bad"));
    check("(R3) its healthy sibling still resumes (one bad dir does not stop the fleet)", res.resumed.includes("r3-good") && h.host.isAlive("r3-good"));
    check("(R3) the residue worker was not spawned and stays resumable", !h.host.isAlive("r3-bad") && h.db.getSession("r3-bad").resumability === "resumable");
  }

  // ==================== (R4) recycleWorker ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("r4-w", "residue");
    let err = null;
    try { await h.sessions.recycleWorker(h.mgr, "r4-w", "handoff"); } catch (e) { err = e; }
    check("(R4) recycleWorker on a killed-add residue throws the typed refusal", err instanceof WorktreeReuseRefusal && err.kind === "worktree-initializing-residue" && /^worker_recycle:/.test(err.message) && err.message.includes(wt));
    check("(R4) refused BEFORE `recycle_begin`: no event, no successor row, predecessor still live", !h.db.listEventsForWorker("r4-w").some((e) => e.kind === "recycle_begin") && h.db.hasSuccessor("r4-w") === false && h.db.listChildSessions(h.mgr).length === 1 && h.host.isAlive("r4-w"));
    const h2 = makeHarness();
    h2.makeWorker("r4-ok");
    let okErr = null;
    try { await quiet(() => h2.sessions.recycleWorker(h2.mgr, "r4-ok", "handoff")); } catch (e) { okErr = e; }
    check("(R4 control) a healthy worktree is not refused by the check (recycle proceeds past it)", !(okErr instanceof WorktreeReuseRefusal) && h2.db.listEventsForWorker("r4-ok").some((e) => e.kind === "recycle_begin"));
  }

  // ==================== (U) the reader itself ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("u-w");
    const repo = h.repoDir;
    const admin = adminOf(wt); // captured BEFORE any link tampering below
    const adminLocked = () => path.join(admin, "locked");
    const link = path.join(wt, ".git");
    const goodLink = fs.readFileSync(link, "utf8");
    // git writes the link read-only/hidden on Windows (a plain overwrite is EPERM): replace the file instead.
    const setLink = (content) => { fs.rmSync(link, { recursive: true, force: true }); fs.writeFileSync(link, content); };
    check("(U) healthy worktree: null", checkWorktreeReusable(wt, repo) === null);
    fs.writeFileSync(adminLocked(), "initializing");
    check("(U) `initializing` with no trailing newline is residue too", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    fs.writeFileSync(adminLocked(), "initializing\n");
    check("(U) `initializing\\n` is residue", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    fs.writeFileSync(adminLocked(), "initializing now\n");
    check("(U) a human reason that merely STARTS with initializing is not residue", checkWorktreeReusable(wt, repo) === null);
    fs.writeFileSync(adminLocked(), "");
    check("(U) a lock with no reason is not residue", checkWorktreeReusable(wt, repo) === null);
    fs.writeFileSync(adminLocked(), "x".repeat(4096));
    check("(U) an oversized lock file is not git's own marker (null, bounded read)", checkWorktreeReusable(wt, repo) === null);
    fs.rmSync(adminLocked());
    check("(U) no lock file: null", checkWorktreeReusable(wt, repo) === null);

    // TRUSTED-SIDE scan: the dir's own `.git` link is worker-writable and is NEVER read, so no tampering with it can hide a residue
    fs.writeFileSync(adminLocked(), "initializing\n");
    check("(U) setup: the record says initializing and the pristine link finds it", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    const sibling = h.makeWorker("u-sib");
    setLink(`gitdir: ${adminOf(sibling)}\n`);
    check("(U) a link REPOINTED at a healthy sibling's admin dir still reads residue (the sibling-repoint dodge)", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    setLink("gitdir: garbage\n");
    check("(U) a garbage link still reads residue", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    setLink("gitdir: " + "a".repeat(5000) + "\n");
    check("(U) an oversized link still reads residue", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    fs.rmSync(link, { recursive: true, force: true });
    check("(U) a MISSING link still reads residue (the missing-link shape)", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    fs.mkdirSync(link);
    check("(U) a `.git` DIRECTORY still reads residue", checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    fs.rmSync(link, { recursive: true });
    fs.rmSync(adminLocked());
    check("(U) the same tampered dir with the lock removed is fine (the verdict comes from the admin record alone)", checkWorktreeReusable(wt, repo) === null);
    setLink(goodLink);
    // a dir no admin entry names is "fine", whatever its own link claims (bare-dir fixtures, a forged link to a locked entry)
    const bare = path.join(tmpHome, "bare-dir"); fs.mkdirSync(bare);
    check("(U) a bare dir (no admin entry names it) is fine", checkWorktreeReusable(bare, repo) === null);
    fs.writeFileSync(adminLocked(), "initializing\n");
    fs.writeFileSync(path.join(bare, ".git"), `gitdir: ${admin}\n`);
    check("(U) a bare dir whose forged `.git` points at a locked entry is STILL fine (only the entry's own gitdir names a dir)", checkWorktreeReusable(bare, repo) === null);
    fs.rmSync(adminLocked());
    check("(U) the repo's `.git` not being a directory (unverifiable layout) is not a refusal", checkWorktreeReusable(wt, path.join(tmpHome, "no-such-repo")) === null);
    // over the entry cap the read is `unreadable` (transient), never silently fine
    const crowded = path.join(tmpHome, "crowded"); fs.mkdirSync(path.join(crowded, ".git", "worktrees"), { recursive: true });
    for (let i = 0; i <= WORKTREE_ADMIN_SCAN_MAX_ENTRIES; i++) fs.mkdirSync(path.join(crowded, ".git", "worktrees", `e${i}`));
    const over = checkWorktreeReusable(bare, crowded);
    check("(U) more admin entries than the scan cap is the TRANSIENT unreadable kind, not 'fine'", over?.kind === "worktree-lock-state-unreadable" && over.transient === true);

    // the unreadable lock (a directory where the `locked` file should be): TRANSIENT through every reuser, self-healing
    fs.mkdirSync(adminLocked());
    const unreadable = checkWorktreeReusable(wt, repo);
    check("(U) an unreadable lock state is the TRANSIENT kind", unreadable?.kind === "worktree-lock-state-unreadable" && unreadable.transient === true && /transient: retry/.test(unreadable.message));
    h.host.stop("u-w", "hard");
    let e1 = null; try { h.sessions.resume("u-w"); } catch (e) { e1 = e; }
    check("(U) resume() throws the transient kind and does NOT mark the session dead", e1 instanceof WorktreeReuseRefusal && e1.transient === true && h.db.getSession("u-w").resumability === "resumable");
    await stop(h, "u-w");
    const rr = await tryResume(h, "u-w", { source: "resume_tool" });
    check("(U) worker_resume reports the transient typed reason", rr.resumed === false && rr.reason === "worktree-lock-state-unreadable");
    fs.rmSync(adminLocked(), { recursive: true });
    const rr2 = await tryResume(h, "u-w", { source: "resume_tool" });
    check("(U) once the condition clears the SAME call succeeds (a transient failure never refuses a healthy resume forever)", rr2.resumed === true);

    // one retry, then transient: fault-inject the `locked` open (a human's lock file must exist for the open to be reached)
    fs.writeFileSync(adminLocked(), "kept for a human\n");
    const realOpen = fs.openSync; let lockedOpens = 0; let failFirst = 1;
    fs.openSync = (p, ...a) => {
      if (String(p).endsWith(`${path.sep}locked`) || String(p).endsWith("/locked")) { lockedOpens++; if (failFirst > 0) { failFirst--; throw Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" }); } }
      return realOpen(p, ...a);
    };
    try {
      lockedOpens = 0; failFirst = 1;
      check("(U) ONE slow read is retried and a healthy dir is not refused", checkWorktreeReusable(wt, repo) === null && lockedOpens === 2);
      lockedOpens = 0; failFirst = 99;
      const twice = checkWorktreeReusable(wt, repo);
      check("(U) two failing reads (exactly ONE retry) end in the transient refusal", twice?.kind === "worktree-lock-state-unreadable" && lockedOpens === 2);
    } finally { fs.openSync = realOpen; }
  }

  // ==================== (S) a SUBDIR-bound project must not fail open ====================
  {
    const h = makeHarness({ bindSub: true });
    const wt = h.makeWorker("s-w", "residue");
    h.makeWorker("s-ok");
    const pinMap = new Map();
    registerCommondirTrustPinLookup((p) => pinMap.get(literalRepoPathKey(p)) ?? null);
    const top = resolveTrustedToplevel(h.boundPath);
    pinMap.set(literalRepoPathKey(h.boundPath), { toplevel: top.toplevel, pinnedAt: h.now, source: "bind", projectId: h.P, repoKey: "primary" });
    check("(S) setup: the bound path is a SUBDIR with no `.git` of its own, pinned to the repo toplevel", !fs.existsSync(path.join(h.boundPath, ".git")) && top.ok === true);
    check("(S) the reader resolves the repo root and finds the residue", checkWorktreeReusable(wt, h.boundPath)?.kind === "worktree-initializing-residue");
    const listed = (await listLockedInitializing(h.boundPath, 15_000)).map(normForCompare);
    check("(S) cross-check: `git worktree list` run from the subdir agrees", listed.includes(normForCompare(wt)));
    h.host.stop("s-w", "hard"); h.host.stop("s-ok", "hard");
    let err = null; try { h.sessions.resume("s-w"); } catch (e) { err = e; }
    check("(S) resume() on the subdir-bound project refuses the residue", err instanceof WorktreeReuseRefusal && err.kind === "worktree-initializing-residue");
    let okErr = null; try { h.sessions.resume("s-ok"); } catch (e) { okErr = e; }
    check("(S control) its healthy twin resumes", okErr === null && h.host.isAlive("s-ok"));
    pinMap.clear();
  }

  // ==================== (F) forkSession + a fork's later resume ====================
  {
    const h = makeHarness();
    const wtBad = h.makeWorker("f-bad", "residue");
    const wtOk = h.makeWorker("f-ok");
    const rowsBefore = h.db.listChildSessions(h.mgr).length; spawned.length = 0;
    let err = null; try { h.sessions.forkSession("f-bad"); } catch (e) { err = e; }
    check("(F) forking a worker whose worktree is a killed add's residue throws the typed refusal", err instanceof WorktreeReuseRefusal && err.kind === "worktree-initializing-residue" && err.message.includes(wtBad));
    check("(F) it is refused BEFORE a row is minted or a pty spawned", h.db.listChildSessions(h.mgr).length === rowsBefore && spawned.length === 0);
    let fork = null; let forkErr = null;
    try { fork = await quiet(() => h.sessions.forkSession("f-ok")); } catch (e) { forkErr = e; }
    check("(F control) a healthy worker forks", fork !== null && forkErr === null && fork.role === "worker");
    check("(F) setup: the fork row keeps role worker with NO worktreePath but runs in the source's worktree", !!fork && !fork.worktreePath && path.resolve(fork.cwd) === path.resolve(wtOk));
    if (fork) {
      h.host.deliverHook(fork.id, { hook_event_name: "SessionStart", session_id: `eng-${fork.id}` });
      writeFakeTranscript(wtOk, `eng-${fork.id}`);
      h.host.stop(fork.id, "hard");
      lockAs(h.repoDir, wtOk, "residue"); // the SOURCE's worktree turns out to be a killed add's residue after the fork was minted
      let rerr = null; try { h.sessions.resume(fork.id); } catch (e) { rerr = e; }
      check("(F) a later resume() of the FORK (no worktreePath) is refused too: the guard keys on worktreePath ?? cwd", rerr instanceof WorktreeReuseRefusal && rerr.kind === "worktree-initializing-residue");
    }
  }

  // ==================== (W) the worker_unpark timed wake defers on a TRANSIENT refusal ====================
  {
    const h = makeHarness();
    h.makeWorker("w-t"); h.makeWorker("w-p", "residue");
    h.sessions.parkWorker(h.mgr, "w-t", { minutes: 10 }); h.sessions.parkWorker(h.mgr, "w-p", { minutes: 10 });
    const lockDir = path.join(adminOf(h.db.getSession("w-t").worktreePath), "locked");
    fs.mkdirSync(lockDir); // unreadable lock state: transient
    const t = await Promise.resolve().then(() => h.sessions.resumeForWake("w-t")).catch((e) => e);
    check("(W) a TRANSIENT refusal at the timed wake DEFERS it (WakeDeferredError: re-inserted, never dropped)", t instanceof WakeDeferredError);
    const p = await Promise.resolve().then(() => h.sessions.resumeForWake("w-p")).catch((e) => e);
    check("(W) a PERMANENT residue refusal is not deferred (it drops, naming the typed refusal)", p instanceof WorktreeReuseRefusal && !(p instanceof WakeDeferredError));
  }

  // ==================== (N) a PERSISTENT unreadable refusal at the timed wake tells the manager once per episode ====================
  {
    const h = makeHarness();
    h.makeWorker("n-w");
    const notices = [];
    const realNudge = h.sessions.enqueueDurableNudge.bind(h.sessions);
    h.sessions.enqueueDurableNudge = (id, role, text, ...rest) => { notices.push({ id, text }); return realNudge(id, role, text, ...rest); };
    const said = () => notices.filter((x) => x.id === h.mgr && x.text.startsWith("[loom:park-wake-deferred] parked worker n-w"));
    const events = () => h.db.listEventsForWorker("n-w").filter((e) => e.kind === "worker_park_wake_deferred" && e.detail?.phase === "worktree_unreadable");
    const wake = () => Promise.resolve().then(() => h.sessions.resumeForWake("n-w")).catch((e) => e);
    h.sessions.parkWorker(h.mgr, "n-w", { minutes: 10 });
    const lockDir = path.join(adminOf(h.db.getSession("n-w").worktreePath), "locked");
    fs.mkdirSync(lockDir);
    const ticks = [await wake(), await wake(), await wake()];
    check("(N) every tick still defers", ticks.every((t) => t instanceof WakeDeferredError));
    check("(N) exactly ONE manager notice and ONE event across three ticks", said().length === 1 && events().length === 1);
    check("(N) the notice says why", /lock state/.test(said()[0]?.text ?? ""));
    fs.rmSync(lockDir, { recursive: true });
    await wake();
    check("(N) setup: once it clears the wake resumes the worker", h.host.isAlive("n-w"));
    h.sessions.parkWorker(h.mgr, "n-w", { minutes: 10 });
    fs.mkdirSync(lockDir);
    await wake();
    check("(N) a NEW episode notifies again", said().length === 2 && events().length === 2);
  }

  // ==================== (P) one unreadable admin entry does not refuse every worktree of the repo ====================
  {
    const h = makeHarness();
    const repo = h.repoDir;
    h.makeWorker("a-sib"); // sorts BEFORE the targets
    const wtOk = h.makeWorker("m-ok");
    const wtBad = h.makeWorker("m-bad", "residue");
    h.makeWorker("z-sib"); // sorts AFTER them
    const bare = path.join(tmpHome, "bare-p"); fs.mkdirSync(bare);
    const realOpen = fs.openSync;
    let broken = new Set();
    let hits = 0;
    fs.openSync = (p, ...a) => {
      const s = String(p).replaceAll("\\", "/");
      if ([...broken].some((name) => s.endsWith(`/worktrees/${name}/gitdir`))) { hits++; throw Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" }); }
      return realOpen(p, ...a);
    };
    try {
      for (const id of ["a-sib", "z-sib"]) {
        broken = new Set([path.basename(h.db.getSession(id).worktreePath)]); hits = 0;
        check(`(P) unreadable sibling ${id}: a healthy dir reads fine`, checkWorktreeReusable(wtOk, repo) === null && hits > 0);
        check(`(P) unreadable sibling ${id}: the residue dir is still refused as residue`, checkWorktreeReusable(wtBad, repo)?.kind === "worktree-initializing-residue");
      }
      check("(P) a dir NO entry matched is still the transient refusal (the unreadable one may be its own)", checkWorktreeReusable(bare, repo)?.kind === "worktree-lock-state-unreadable");
      broken = new Set([path.basename(wtOk)]);
      check("(P) the dir's OWN entry being unreadable is the transient refusal", checkWorktreeReusable(wtOk, repo)?.kind === "worktree-lock-state-unreadable");
      broken = new Set([path.basename(h.db.getSession("a-sib").worktreePath)]);
      h.host.stop("m-ok", "hard");
      let err = null; try { h.sessions.resume("m-ok"); } catch (e) { err = e; }
      check("(P) resume() of the healthy worker succeeds beside the bad entry", err === null && h.host.isAlive("m-ok"));
    } finally { fs.openSync = realOpen; }
  }

  // ==================== (Q) a RELATIVE back-pointer (worktree.useRelativePaths) is resolved against its entry dir ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("q-w", "residue");
    const admin = adminOf(wt);
    const relative = path.relative(admin, path.join(wt, ".git")).replaceAll("\\", "/");
    fs.writeFileSync(path.join(admin, "gitdir"), `${relative}\n`);
    check("(Q) setup: the pointer is relative", !path.isAbsolute(relative) && relative.startsWith("../"));
    check("(Q) real residue behind a relative pointer is still refused", checkWorktreeReusable(wt, h.repoDir)?.kind === "worktree-initializing-residue");
    unlock(wt);
    check("(Q control) without the lock it is fine", checkWorktreeReusable(wt, h.repoDir) === null);
  }

  // ==================== (H) REST: the refusal is an honest 409 on resume, fork and restore ====================
  {
    const h = makeHarness();
    const wt = h.makeWorker("h-bad", "residue");
    h.makeWorker("h-locked");
    const lockedDir = path.join(adminOf(h.db.getSession("h-locked").worktreePath), "locked");
    h.host.stop("h-bad", "hard"); h.host.stop("h-locked", "hard");
    fs.mkdirSync(lockedDir); // unreadable lock state: the transient kind maps the same way
    const stub = {};
    const app = await buildServer({ db: h.db, pty: h.host, sessions: h.sessions, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
    try {
      const post = (url) => app.inject({ method: "POST", url });
      const err = (r) => { try { return JSON.parse(r.body).error; } catch { return ""; } };
      for (const route of ["resume", "fork", "restore"]) {
        const r = await post(`/api/sessions/h-bad/${route}`);
        check(`(H) ${route} on a residue worktree ⇒ 409 with the reason (got ${r.statusCode})`, r.statusCode === 409 && err(r).includes(wt) && /killed git worktree add/.test(err(r)));
      }
      for (const route of ["resume", "fork"]) {
        const r = await post(`/api/sessions/h-locked/${route}`);
        check(`(H) ${route} on an unreadable lock state ⇒ 409 saying retry (got ${r.statusCode})`, r.statusCode === 409 && /transient: retry/.test(err(r)));
      }
    } finally { await app.close(); }
  }

  // ==================== (M) boot / crash recovery report the KIND as a static, path-free reason ====================
  {
    for (const kind of ["worktree-initializing-residue", "worktree-lock-state-unreadable"]) {
      const reason = worktreeReuseResumeReason(kind);
      const norm = normalizeResumeOneResult({ ok: false, reason });
      check(`(M) ${kind}: the static reason survives the allowlist (not "unexpected error")`, norm.reason === reason && !/unexpected error/.test(norm.reason));
      check(`(M) ${kind}: the reason names no path`, !/[\\/]/.test(reason) && !/[A-Za-z]:/.test(reason));
    }
    const pathy = normalizeResumeOneResult({ ok: false, reason: `C:\\x\\y is the residue of a killed git worktree add` });
    check("(M control) the raw, path-bearing message is NOT allowlisted (it would be masked)", /unexpected error/.test(pathy.reason));
  }

  // ==================== (I) the in-place resume dry run (80c113f7) refuses before it would stop a live worker ====================
  {
    const h = makeHarness();
    h.makeWorker("i-bad", "residue"); h.makeWorker("i-ok");
    const bad = h.sessions.resumeInPlaceRefusal(h.db.getSession("i-bad"));
    const ok = h.sessions.resumeInPlaceRefusal(h.db.getSession("i-ok"));
    check("(I) the dry run names the residue", typeof bad === "string" && /killed git worktree add/.test(bad));
    check("(I control) a healthy worker has no such refusal", !(typeof ok === "string" && /killed git worktree add/.test(ok)));
    let err = null; try { await h.sessions.resumeWorkerInPlace("i-bad", "T-i-bad", "nudge"); } catch (e) { err = e; }
    check("(I) resumeWorkerInPlace refuses with `not stopped` and the live worker keeps its process", !!err && /not stopped/.test(err.message) && h.host.isAlive("i-bad"));
  }

  // ==================== (X) cross-check with 009976a4's `git worktree list` reader ====================
  {
    const h = makeHarness();
    const repo = h.repoDir;
    const wtRes = h.makeWorker("x-res", "residue");
    const wtOk = h.makeWorker("x-ok");
    const wtHuman = h.makeWorker("x-human", "human");
    const listed = (await listLockedInitializing(repo, 15_000)).map(normForCompare);
    const agree = (wt) => listed.includes(normForCompare(wt)) === (checkWorktreeReusable(wt, repo)?.kind === "worktree-initializing-residue");
    check("(X) the killed-add shape: BOTH readers say residue", listed.includes(normForCompare(wtRes)) && checkWorktreeReusable(wtRes, repo)?.kind === "worktree-initializing-residue");
    check("(X) a healthy worktree: BOTH readers say fine", !listed.includes(normForCompare(wtOk)) && checkWorktreeReusable(wtOk, repo) === null && agree(wtOk));
    check("(X) a human-locked worktree: BOTH readers say not-residue", !listed.includes(normForCompare(wtHuman)) && checkWorktreeReusable(wtHuman, repo) === null && agree(wtHuman));
    check("(X) the agreement holds for every fixture", agree(wtRes) && agree(wtOk) && agree(wtHuman));
    unlock(wtRes);
    check("(X) after the lock is removed BOTH readers flip together", !(await listLockedInitializing(repo, 15_000)).map(normForCompare).includes(normForCompare(wtRes)) && checkWorktreeReusable(wtRes, repo) === null);
  }
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
