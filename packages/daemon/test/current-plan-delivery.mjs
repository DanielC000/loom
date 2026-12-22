import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Opt-in per-project "current plan" file (orchestration.kickoffPlanFile) — DELIVERY half: where the block lands.
// Hermetic and claude/codex-free: a real Db + SessionService + WakeService over the shared fake-pty seam host,
// a real tmp git repo whose PLAN.md is edited in the CANONICAL checkout after the worktree cut.
//
//   (U) UNSET is byte-identical: startManager / spawnWorker prompts carry no current-plan text; with the key
//       SET, stripping the block back out yields EXACTLY the unset prompt (a fixed-string relation, not a
//       re-derivation); a caller that does not prefetch (key set, no `currentPlanBlock`) is also unchanged.
//   (O) ORDER: brief + kickoff < codescape-free here < current plan < the memory digest, with the authority
//       order stated in the block's own header.
//   (F) FRESHNESS: a plan edited (uncommitted) in the canonical checkout AFTER the worktree cut arrives fresh on
//       recycle, on unpark (plan PREPENDED into the one manager-nudge text, plan first), on worker_resume of a
//       stopped worker, and on a TIMED park wake (the block rides alone, ahead of the wake's own note); the
//       stale copy inside the worktree is never read.
//   (B) both unpark shapes: with an explicit nudge and with the default nudge text.
//   (N) NOT delivered on an ordinary worker_message; unset ⇒ the unpark nudge is exactly `[loom:from-manager] …`
//       and a timed wake enqueues no extra plan turn.
//   (R) manager recycle successor carries it; startNew injects by RESOLVED role (manager/worker yes, plain /
//       forcePlain no); a refusal (missing file) is a one-line note and NEVER blocks a spawn.
//   (C) codex parity: a codex-harness worker's createCodexPty opts carry the identical startupPrompt text.
//
// NOT COVERED: the post-ready submit() of the kickoff itself on either harness (host.ts, unchanged); the REST/
// MCP entry wiring of the async pre-read (gateway/server.ts, index.ts, mcp/*), which is a mechanical pass-through.
// Run: 1) build (turbo builds shared first), 2) node test/current-plan-delivery.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = useOwnLoomHome("cpd-");
requireHermeticEnv();
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.LOOM_CODEX_BIN = path.join(tmpHome, "no-such-codex-binary"); // loud backstop: never reach a real codex

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { createSeamHost } = await import("./_seam-host-fixture.mjs");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { WakeService } = await import("../dist/orchestration/wake.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { appendMemoryRecallToStartupPrompt } = await import("../dist/sessions/assistant-prompt.js");

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmpHome, "nogitconfig") };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" }).toString();

const capture = []; // every createPty / createCodexPty opts
const fakePty = (sessionId, exitCbs) => ({
  pid: 4242, write() {}, onData() { return { dispose() {} }; },
  onExit(cb) { exitCbs.set(sessionId, cb); return { dispose() {} }; },
  kill() { const cb = exitCbs.get(sessionId); exitCbs.delete(sessionId); cb?.({ exitCode: 0 }); }, resize() {},
});
class TestHost extends createSeamHost(PtyHost) {
  constructor(events) { super(events); this.exitCbs = new Map(); }
  createPty(opts) { capture.push({ ...opts, viaCodex: false }); return fakePty(opts.sessionId, this.exitCbs); }
  createCodexPty(opts) { capture.push({ ...opts, viaCodex: true }); return fakePty(opts.sessionId, this.exitCbs); }
}
const optsFor = (sid) => capture.filter((o) => o.sessionId === sid).pop();

function writeFakeTranscript(cwd, engineSessionId) {
  const engineDir = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(engineDir, { recursive: true });
  fs.writeFileSync(path.join(engineDir, `${engineSessionId}.jsonl`), "");
}

const now = new Date().toISOString();
const openDbs = [];
let n = 0;
function makeHarness({ planKey = "PLAN.md" } = {}) {
  const tag = `p${++n}`;
  const db = new Db(path.join(tmpHome, `${tag}.db`));
  openDbs.push(db);
  let sessions;
  const events = {
    onEngineSessionId(id, eng) { db.setEngineSessionId(id, eng); },
    onContextStats() {}, onRateLimited() {},
    onBusy(id, busy) { sessions.handleBusyEdge(id, busy); },
    onExit(id) { db.setProcessState(id, "exited"); db.setBusy(id, false); const e = db.getSession(id); if (e) sessions.archiveOnExit(e); },
  };
  const host = new TestHost(events);
  const origStop = host.stop.bind(host);
  host.stop = (id, mode) => origStop(id, "hard");
  sessions = new SessionService(db, host, new OrchestrationControl());
  const noteLog = []; // ordered log of every nudge-ish enqueue the wake/unpark paths make
  const origNudge = sessions.enqueueDurableNudge.bind(sessions);
  sessions.enqueueDurableNudge = (id, role, text, taskId, ctx) => { noteLog.push({ via: "nudge", id, text }); return origNudge(id, role, text, taskId, ctx); };
  const origSys = sessions.enqueueSystemNudge.bind(sessions);
  sessions.enqueueSystemNudge = (id, text, ctx) => { noteLog.push({ via: "system", id, text }); return origSys(id, text, ctx); };
  const wakes = new WakeService({ db, pty: host, resume: (id) => sessions.resumeForWake(id), enqueueDurable: (id, text, ctx) => sessions.enqueueSystemNudge(id, text, ctx) });

  const P = `cpd-${tag}`;
  const repoDir = path.join(tmpHome, `repo-${tag}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  fs.writeFileSync(path.join(repoDir, "PLAN.md"), "PLAN-V1-COMMITTED\n");
  git(repoDir, "add", "-A"); git(repoDir, "commit", "-q", "-m", "init");
  const orch = { maxConcurrentWorkers: 20, ...(planKey ? { kickoffPlanFile: planKey } : {}) };
  db.insertProject({ id: P, name: P, repoPath: repoDir, vaultPath: repoDir, config: { permission: { startupModeCycles: 0 }, orchestration: orch }, createdAt: now, archivedAt: null });
  const setPlanKey = (k) => db.setProjectConfig(P, { permission: { startupModeCycles: 0 }, orchestration: { maxConcurrentWorkers: 20, ...(k ? { kickoffPlanFile: k } : {}) } });
  const agent = (id, prompt, profileId = null) => db.insertAgent({ id: `${P}-${id}`, projectId: P, name: id, startupPrompt: prompt, position: 0, profileId });
  const prof = (id, role, harness) => db.insertProfile({ id: `${P}-${id}`, name: `${P}-${id}`, role, description: "", allowDelta: [], skills: null, model: null, icon: null, ...(harness ? { harness } : {}) });
  return { tag, db, host, sessions, wakes, noteLog, P, repoDir, agent, prof, setPlanKey };
}

const BRIEF = "WORKER_BRIEF_MARK";
const MGR = "MGR_DOCTRINE_MARK";
const HEADER_RE = (rel) => new RegExp(`\\[loom:current-plan ${rel.replace(/[.]/g, "\\.")} · mtime \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z · HEAD [0-9a-f]{8}\\]`);
const livePark = (h, id, parentId, wt, taskId) => {
  // a live, resumable, past-kickoff worker row (same recipe as worker-park-and-resume.mjs)
  fs.mkdirSync(wt, { recursive: true });
  h.db.insertTask({ id: taskId, projectId: h.P, title: taskId, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  git(h.repoDir, "branch", `loom/${taskId}`);
  h.db.insertSession({ id, projectId: h.P, agentId: `${h.P}-worker`, engineSessionId: null, title: null, cwd: wt, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: parentId, taskId, branch: `loom/${taskId}`, worktreePath: wt });
  h.host.spawn({ sessionId: id, cwd: wt, permission: { mode: "acceptEdits", allow: [], deny: [], startupModeCycles: 0 }, geometry: { cols: 120, rows: 40 }, sessionEnv: {} });
  h.host.deliverHook(id, { hook_event_name: "SessionStart", session_id: `eng-${id}` });
  writeFakeTranscript(wt, `eng-${id}`);
  h.db.incrementTurnSeq(id);
};

const worktrees = [];
try {
  // ======================= (U)(O)(R) managers: unset byte-identity, order, recycle =======================
  {
    const h = makeHarness({ planKey: null });
    h.agent("mgr", MGR);
    h.db.upsertProjectMemory(h.P, { key: "pinned-note", text: "MEMORY-NOTE-MARK", pinned: true }, 100);
    const m0 = h.sessions.startManager(`${h.P}-mgr`);
    const p0 = optsFor(m0.id).startupPrompt;
    check("(U) unset: the manager prompt has no current-plan text and still carries the memory digest", !p0.includes("[loom:current-plan") && p0.includes("MEMORY-NOTE-MARK") && p0.includes(MGR));
    h.sessions.stopSession(m0.id, "hard");

    h.setPlanKey("PLAN.md");
    const block = await h.sessions.preReadCurrentPlanBlockForAgent(`${h.P}-mgr`, "manager");
    check("(U) the async pre-read resolves a stamped block when the key is set", typeof block === "string" && HEADER_RE("PLAN.md").test(block) && block.includes("PLAN-V1-COMMITTED"));
    const mNoPre = h.sessions.startManager(`${h.P}-mgr`);
    const pNoPre = optsFor(mNoPre.id).startupPrompt;
    check("(U) key SET but a caller that does not prefetch: prompt identical to unset (documented degrade, never a sync read)", pNoPre === p0);
    h.sessions.stopSession(mNoPre.id, "hard");

    const m1 = h.sessions.startManager(`${h.P}-mgr`, undefined, { currentPlanBlock: block });
    const p1 = optsFor(m1.id).startupPrompt;
    check("(U) set: stripping the block back out yields EXACTLY the unset prompt (fixed-string relation)", p1.replace(`\n\n---\n\n${block}`, "") === p0 && p1 !== p0);
    const iBrief = p1.indexOf(MGR), iPlan = p1.indexOf("[loom:current-plan"), iMem = p1.indexOf("[loom:project-memory]");
    check("(O) manager order: brief < current plan < memory digest", iBrief >= 0 && iBrief < iPlan && iPlan < iMem);
    check("(O) the block states the authority order (limits > plan > memory) and the conflict rule", p1.includes("hard limits (the project's CLAUDE.md, your brief) > this plan > project memory notes") && p1.includes("follow the plan and name the conflict in your report"));

    // (R) manager recycle successor — the plan is re-read on recycle (edit canonical first: must be fresh)
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V2-UNCOMMITTED-MGR\n");
    const succ = await h.sessions.recycleManager(m1.id, "CONTINUE_HANDOFF");
    const ps = optsFor(succ.id).startupPrompt;
    check("(R) recycle_me successor carries the CURRENT plan (uncommitted edit), not the old one", ps.includes("PLAN-V2-UNCOMMITTED-MGR") && !ps.includes("PLAN-V1-COMMITTED") && ps.includes("CONTINUE_HANDOFF"));
    check("(R) recycle successor order: handoff < current plan < memory digest", ps.indexOf("CONTINUE_HANDOFF") < ps.indexOf("[loom:current-plan") && ps.indexOf("[loom:current-plan") < ps.indexOf("[loom:project-memory]"));
    h.sessions.stopSession(succ.id, "hard");
    try { h.sessions.stopSession(m1.id, "hard"); } catch { /* the recycled predecessor's own deferred settle may already have stopped it */ }
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V1-COMMITTED\n");
    h.setPlanKey(null);
    const mUnset = h.sessions.startManager(`${h.P}-mgr`);
    const rUnset = await h.sessions.recycleManager(mUnset.id, "UNSET_HANDOFF");
    check("(R control) unset: the recycle successor carries no current-plan text", !optsFor(rUnset.id).startupPrompt.includes("[loom:current-plan"));
    h.sessions.stopSession(rUnset.id, "hard");
  }

  // ======================= (U)(O)(F)(T)(C) workers: spawn, recycle, refusal, codex =======================
  {
    const h = makeHarness({ planKey: null });
    h.agent("worker", BRIEF);
    h.agent("mgr", MGR);
    h.db.upsertProjectMemory(h.P, { key: "pinned-note", text: "MEMORY-NOTE-MARK", pinned: true }, 100);
    const mgr = h.sessions.startManager(`${h.P}-mgr`);
    const mkTask = (id) => h.db.insertTask({ id, projectId: h.P, title: id, body: "", columnKey: "todo", position: 1, createdAt: now, updatedAt: now });
    const T0 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001", T1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0002", T2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0003";
    [T0, T1, T2].forEach(mkTask);
    const norm = (s, wt, taskId) => s.split(wt).join("<WT>").split(taskId).join("<TASK>");

    const w0 = await h.sessions.spawnWorker(mgr.id, { taskId: T0, agentId: `${h.P}-worker`, kickoffPrompt: "GO_KICKOFF" });
    worktrees.push([h.repoDir, w0.worktreePath]);
    const q0 = optsFor(w0.id).startupPrompt;
    check("(U) unset: the worker prompt has no current-plan text and still has brief + kickoff + memory", !q0.includes("[loom:current-plan") && q0.includes(BRIEF) && q0.includes("GO_KICKOFF") && q0.includes("MEMORY-NOTE-MARK"));

    h.setPlanKey("PLAN.md");
    const w1 = await h.sessions.spawnWorker(mgr.id, { taskId: T1, agentId: `${h.P}-worker`, kickoffPrompt: "GO_KICKOFF" });
    worktrees.push([h.repoDir, w1.worktreePath]);
    const q1 = optsFor(w1.id).startupPrompt;
    const iK = q1.indexOf("GO_KICKOFF"), iP = q1.indexOf("[loom:current-plan"), iM = q1.indexOf("[loom:project-memory]");
    check("(O) worker order: brief + kickoff < current plan < memory digest", q1.indexOf(BRIEF) >= 0 && iK >= 0 && iK < iP && iP < iM);
    const blockInQ1 = q1.slice(iP, q1.indexOf("\n\n---\n\n", iP) === -1 ? undefined : q1.indexOf("\n\n---\n\n", iP));
    check("(U) set: stripping the block back out yields the unset worker prompt (after normalising the per-task worktree/task ids)", norm(q1.replace(`\n\n---\n\n${blockInQ1}`, ""), w1.worktreePath, T1) === norm(q0, w0.worktreePath, T0));

    // (F) the plan edited in the CANONICAL checkout AFTER the worktree cut arrives fresh; the worktree copy stays stale
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V2-EDITED-AFTER-CUT\n");
    check("(F) precondition: the worktree's own copy still has the OLD content (cut before the edit)", fs.readFileSync(path.join(w1.worktreePath, "PLAN.md"), "utf8").includes("PLAN-V1-COMMITTED"));
    const succ = await h.sessions.recycleWorker(mgr.id, w1.id, "HANDOFF_TEXT");
    const qs = optsFor(succ.id).startupPrompt;
    check("(F) recycle successor: the plan block carries the NEW canonical content, never the stale worktree copy", qs.includes("PLAN-V2-EDITED-AFTER-CUT") && !qs.includes("PLAN-V1-COMMITTED"));
    check("(F) recycle successor order: handoff < current plan < memory digest", qs.indexOf("HANDOFF_TEXT") < qs.indexOf("[loom:current-plan") && qs.indexOf("[loom:current-plan") < qs.indexOf("[loom:project-memory]"));

    // (T) a refusal NEVER blocks a spawn: a missing plan file is a one-line note in the prompt
    h.setPlanKey("no-such-plan.md");
    const w2 = await h.sessions.spawnWorker(mgr.id, { taskId: T2, agentId: `${h.P}-worker`, kickoffPrompt: "GO_KICKOFF" });
    worktrees.push([h.repoDir, w2.worktreePath]);
    const q2 = optsFor(w2.id).startupPrompt;
    check("(T) missing plan file: the spawn SUCCEEDS and the prompt carries the one-line `unavailable: missing` note", h.db.getSession(w2.id).processState === "live" && q2.includes("[loom:current-plan no-such-plan.md unavailable: missing]"));
    h.setPlanKey("PLAN.md");

    // (C) codex parity: a codex-profile worker's createCodexPty opts carry the same plan text in the same place
    h.prof("worker-codex", "worker", "codex");
    h.agent("worker-cx", BRIEF, `${h.P}-worker-codex`);
    const T3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0004";
    mkTask(T3);
    const wc = await h.sessions.spawnWorker(mgr.id, { taskId: T3, agentId: `${h.P}-worker-cx`, kickoffPrompt: "GO_KICKOFF" });
    worktrees.push([h.repoDir, wc.worktreePath]);
    const oc = optsFor(wc.id);
    check("(C) the codex worker spawned via createCodexPty (not the claude path)", oc?.viaCodex === true);
    check("(C) codex: startupPrompt carries the same plan block, ordered kickoff < plan < memory", /\[loom:current-plan PLAN\.md · mtime/.test(oc.startupPrompt) && oc.startupPrompt.indexOf("GO_KICKOFF") < oc.startupPrompt.indexOf("[loom:current-plan") && oc.startupPrompt.indexOf("[loom:current-plan") < oc.startupPrompt.indexOf("[loom:project-memory]"));
    const planOf = (s) => { const i = s.indexOf("[loom:current-plan"); return s.slice(i, s.indexOf("\n\n---\n\n", i)); };
    check("(C) codex and claude receive the byte-identical plan block text", planOf(oc.startupPrompt) === planOf(optsFor(succ.id).startupPrompt) || planOf(oc.startupPrompt).replace(/mtime [^ ]+/, "") === planOf(optsFor(succ.id).startupPrompt).replace(/mtime [^ ]+/, ""));
    h.sessions.stopSession(mgr.id, "hard");
  }

  // ======================= (R) startNew: by RESOLVED role =======================
  {
    const h = makeHarness({ planKey: "PLAN.md" });
    h.prof("mgr", "manager"); h.prof("wrk", "worker");
    h.agent("mgrp", MGR, `${h.P}-mgr`); h.agent("wrkp", BRIEF, `${h.P}-wrk`); h.agent("plain", "PLAIN_PROMPT");
    const pre = (a, forced) => h.sessions.preReadCurrentPlanBlockForAgent(`${h.P}-${a}`, forced);
    const bMgr = await pre("mgrp"), bWrk = await pre("wrkp"), bPlain = await pre("plain");
    check("(R) pre-read by RESOLVED role: manager-profile and worker-profile agents resolve a block, a role-less agent does not", typeof bMgr === "string" && typeof bWrk === "string" && bPlain === null);
    const sMgr = h.sessions.startNew(`${h.P}-mgrp`, { currentPlanBlock: bMgr });
    check("(R) startNew on a manager-profile agent injects the block", optsFor(sMgr.id).startupPrompt.includes("[loom:current-plan PLAN.md"));
    h.sessions.stopSession(sMgr.id, "hard");
    const sWrk = h.sessions.startNew(`${h.P}-wrkp`, { currentPlanBlock: bWrk });
    check("(R) startNew on a worker-profile agent injects the block", optsFor(sWrk.id).startupPrompt.includes("[loom:current-plan PLAN.md"));
    const sPlain = h.sessions.startNew(`${h.P}-plain`, { currentPlanBlock: "SHOULD-NOT-APPEAR" });
    check("(R control) a role-less (plain) session is NEVER given a block even if one is passed", !optsFor(sPlain.id).startupPrompt.includes("SHOULD-NOT-APPEAR"));
    const sForced = h.sessions.startNew(`${h.P}-mgrp`, { forcePlain: true, currentPlanBlock: "SHOULD-NOT-APPEAR" });
    check("(R control) forcePlain on a manager agent resolves role-less ⇒ no block", !optsFor(sForced.id).startupPrompt.includes("SHOULD-NOT-APPEAR"));
    const bPlat = await h.sessions.preReadCurrentPlanBlockForPlatformSpawn(h.P, "plain");
    check("(R) the platform-spawn pre-read is null for a plain spawn", bPlat === null);
    check("(R) the platform-spawn pre-read resolves for a manager spawn (also by id prefix)", typeof (await h.sessions.preReadCurrentPlanBlockForPlatformSpawn(h.P.slice(0, 10), "manager")) === "string" || typeof (await h.sessions.preReadCurrentPlanBlockForPlatformSpawn(h.P, "manager")) === "string");
    for (const id of [sWrk.id, sPlain.id, sForced.id]) { try { h.sessions.stopSession(id, "hard"); } catch { /* best-effort */ } }
  }

  // ======================= (F)(B)(N) unpark / worker_resume / timed wake =======================
  {
    const h = makeHarness({ planKey: "PLAN.md" });
    h.agent("worker", BRIEF); h.agent("mgr", MGR);
    const mgrId = "um-mgr";
    h.db.insertSession({ id: mgrId, projectId: h.P, agentId: `${h.P}-mgr`, engineSessionId: `eng-${mgrId}`, title: null, cwd: h.repoDir, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const wtOf = (id) => path.join(tmpHome, `wt-${h.tag}-${id}`);
    const mk = (id, taskId) => { livePark(h, id, mgrId, wtOf(id), taskId); fs.writeFileSync(path.join(wtOf(id), "PLAN.md"), "PLAN-V1-STALE-IN-WORKTREE\n"); };
    const planNudges = (id) => h.noteLog.filter((e) => e.id === id && e.text.includes("[loom:current-plan"));

    // --- unpark WITH an explicit nudge: the plan is PREPENDED into that SAME text (one turn, plan first) ---
    mk("u1", "T-u1");
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V2-AFTER-CUT\n"); // canonical, UNCOMMITTED, after the worktree exists
    h.sessions.parkWorker(mgrId, "u1", { minutes: 10 });
    h.noteLog.length = 0;
    const r1 = await h.sessions.resumeWorkerForManager(mgrId, "u1", { source: "unpark", nudge: "round 2 starts now" });
    const t1 = h.noteLog.filter((e) => e.id === "u1" && e.via === "nudge");
    check("(F)(B) unpark resumed with the nudge queued, as ONE delivered text", r1.resumed === true && r1.nudgeQueued === true && t1.length === 1);
    check("(F) the unpark text carries the FRESH canonical plan (uncommitted edit), not the stale worktree copy", t1[0].text.includes("PLAN-V2-AFTER-CUT") && !t1[0].text.includes("PLAN-V1-STALE-IN-WORKTREE") && HEADER_RE("PLAN.md").test(t1[0].text));
    check("(B) `[loom:from-manager] round 2 starts now` FIRST (leading frame), the plan AFTER it, in the same text", t1[0].text.startsWith("[loom:from-manager] round 2 starts now") && t1[0].text.indexOf("[loom:from-manager] round 2 starts now") < t1[0].text.indexOf("[loom:current-plan") && t1[0].text.endsWith("[/loom:current-plan]"));
    check("(B) the manager's instruction is the ONLY line-leading `[loom:from-manager]` and the text opens with it (LEAD_TAG / done-refusal preview shape)", t1[0].text.split(/\r?\n/).filter((l) => /^\[loom:from-manager\]/.test(l)).length === 1 && /^\[loom:from-manager\] round 2/.test(t1[0].text));
    check("(B) there is NO separate second plan turn on unpark (no double delivery)", planNudges("u1").length === 1);

    // --- unpark with the DEFAULT nudge text (no opts.nudge) ---
    mk("u2", "T-u2");
    h.sessions.parkWorker(mgrId, "u2", { minutes: 10 });
    h.noteLog.length = 0;
    await h.sessions.resumeWorkerForManager(mgrId, "u2", { source: "unpark" });
    const t2 = h.noteLog.find((e) => e.id === "u2" && e.via === "nudge");
    check("(B) default-nudge shape: the default `[loom:from-manager] … resumed you from a park` text FIRST, then the plan block", !!t2 && /^\[loom:from-manager\] your manager resumed you from a park/.test(t2.text) && t2.text.indexOf("[loom:from-manager]") < t2.text.indexOf("[loom:current-plan PLAN.md"));

    // --- worker_resume of a STOPPED worker ---
    mk("u3", "T-u3");
    await h.sessions.stopWorker(mgrId, "u3", "hard");
    h.noteLog.length = 0;
    const r3 = await h.sessions.resumeWorkerForManager(mgrId, "u3", { source: "resume_tool", nudge: "pick it back up" });
    const t3 = h.noteLog.find((e) => e.id === "u3" && e.via === "nudge");
    check("(F) worker_resume of a stopped worker: plan prepended into the nudge text, fresh content", r3.resumed === true && !!t3 && t3.text.startsWith("[loom:from-manager] pick it back up") && t3.text.includes("[loom:current-plan PLAN.md") && t3.text.includes("PLAN-V2-AFTER-CUT"));

    // --- TIMED park wake: no manager nudge text exists, so the block rides ALONE ahead of the wake's own note ---
    mk("u4", "T-u4");
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V3-EDITED-WHILE-PARKED\n");
    h.sessions.parkWorker(mgrId, "u4", { minutes: 10 });
    h.noteLog.length = 0;
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    const forU4 = h.noteLog.filter((e) => e.id === "u4");
    const planTurns = forU4.filter((e) => e.text.includes("[loom:current-plan PLAN.md"));
    const iPlan = forU4.indexOf(planTurns[0]);
    check("(F) timed wake: the worker is resumed (park cleared) and got the plan block", h.host.isAlive("u4") === true && !h.db.isWorkerParked("u4") && iPlan >= 0);
    check("(F) timed wake: the block carries the content edited WHILE PARKED (no `[loom:from-manager]` in it)", planTurns[0].text.includes("PLAN-V3-EDITED-WHILE-PARKED") && !planTurns[0].text.includes("[loom:from-manager]"));
    // Card d64cb262: the wake's own note and the plan are ONE turn (note first, plan after), never two.
    check("(F)(d64cb262) timed wake: note + plan are ONE delivered text (exactly one enqueue for the worker, via the wake's own dispatch)", forU4.length === 1 && planTurns.length === 1 && planTurns[0].via === "system");
    check("(F)(d64cb262) timed wake: the wake note comes FIRST in that one text, the plan block after it", planTurns[0].text.startsWith("[loom:wake]") && planTurns[0].text.indexOf("Your scheduled wake-up") < planTurns[0].text.indexOf("[loom:current-plan PLAN.md"));

    // --- (M1) timed-wake vs a manager unpark landing DURING the plan read: no duplicate plan turn ---
    // resumeForWake captures "parked & not live" synchronously and resumes IMMEDIATELY, then awaits the plan read;
    // a manager unpark issued in that window finds the worker already live and is refused.
    mk("u8", "T-u8");
    h.sessions.parkWorker(mgrId, "u8", { minutes: 10 });
    h.noteLog.length = 0;
    const pWake = h.sessions.resumeForWake("u8"); // runs synchronously up to its (post-resume) plan read
    check("(M1) the wake resumed the worker BEFORE its plan read settled (sync capture + immediate resume)", h.host.isAlive("u8") === true && !h.db.isWorkerParked("u8"));
    const rWin = await h.sessions.resumeWorkerForManager(mgrId, "u8", { source: "unpark", nudge: "manager unpark inside the window" });
    const wakeRes8 = await pWake;
    const fu8 = h.noteLog.filter((e) => e.id === "u8");
    check("(M1) the manager unpark inside the window is REFUSED (worker already live)", rWin.resumed === false && rWin.refused === true);
    // Card d64cb262: resumeForWake no longer enqueues the plan itself — it hands the text to the WakeService on its result.
    check("(M1) exactly ONE plan text exists (on the wake result, no duplicate) and the refused unpark queued no manager nudge", typeof wakeRes8.wakePlanText === "string" && wakeRes8.wakePlanText.includes("[loom:current-plan PLAN.md") && fu8.length === 0);
    // (M1 control) a wake on a worker that is NOT parked enqueues no plan turn at all
    mk("u8b", "T-u8b");
    h.noteLog.length = 0;
    try { await h.sessions.resumeForWake("u8b"); } catch { /* a live worker's wake path may throw/no-op; only the plan turn matters */ }
    check("(M1 control) a wake for a worker that was never parked enqueues NO plan turn", h.noteLog.filter((e) => e.id === "u8b" && e.text.includes("[loom:current-plan")).length === 0);

    // --- (M2) structured refusals are evaluated AFTER every await (the plan read included) ---
    mk("u9", "T-u9");
    h.sessions.parkWorker(mgrId, "u9", { minutes: 10 });
    h.noteLog.length = 0;
    const origGate = h.sessions.hasLiveGateForSession.bind(h.sessions);
    // Observe ORDER: the plan file is opened (fs.promises.open) only when the plan read is underway; record whether
    // that had already happened at the instant the structured gate refusal check runs.
    let planOpened = false, gateSawPlanOpened = null;
    const origOpen = fs.promises.open;
    fs.promises.open = async (...a) => { if (String(a[0]).endsWith("PLAN.md")) planOpened = true; return origOpen.apply(fs.promises, a); };
    h.sessions.hasLiveGateForSession = () => { gateSawPlanOpened = planOpened; return true; }; // a gate is live when the check runs
    let r9;
    try { r9 = await h.sessions.resumeWorkerForManager(mgrId, "u9", { source: "unpark", nudge: "should be refused" }); }
    finally { h.sessions.hasLiveGateForSession = origGate; fs.promises.open = origOpen; }
    check("(M2) the structured gate refusal is evaluated AFTER the plan read (hoisted above every await it must stay adjacent to)", gateSawPlanOpened === true);
    check("(M2) a live gate refuses `merge-in-flight` and the worker is NOT resumed", r9.resumed === false && r9.reason === "merge-in-flight" && h.host.isAlive("u9") === false && h.noteLog.filter((e) => e.id === "u9").length === 0);
    // (M2 control) without the injected gate the same worker resumes normally
    const r9b = await h.sessions.resumeWorkerForManager(mgrId, "u9", { source: "unpark", nudge: "now fine" });
    check("(M2 control) the same worker resumes once no gate is live", r9b.resumed === true && h.host.isAlive("u9") === true);

    // --- (N4) recycleWorker reads the plan BEFORE the predecessor hard-stop ---
    mk("u10", "T-u10");
    const recycleP = h.sessions.recycleWorker(mgrId, "u10", "HANDOFF_N4");
    check("(N4) at the first await of recycleWorker (the plan read) the predecessor is still ALIVE and no recycle_begin is recorded", h.host.isAlive("u10") === true && !h.db.listEventsForWorker("u10").some((e) => e.kind === "recycle_begin"));
    const succ10 = await recycleP;
    check("(N4) the recycle then completes and the successor carries the plan block", !!optsFor(succ10.id)?.startupPrompt?.includes("[loom:current-plan PLAN.md"));

    // --- (N) unset: nothing changes ---
    h.setPlanKey(null);
    mk("u5", "T-u5");
    h.sessions.parkWorker(mgrId, "u5", { minutes: 10 });
    h.noteLog.length = 0;
    await h.sessions.resumeWorkerForManager(mgrId, "u5", { source: "unpark", nudge: "plain nudge" });
    const t5 = h.noteLog.filter((e) => e.id === "u5");
    check("(N) unset: the unpark text is EXACTLY `[loom:from-manager] plain nudge` (byte-identical)", t5.length === 1 && t5[0].text === "[loom:from-manager] plain nudge");
    mk("u6", "T-u6");
    h.sessions.parkWorker(mgrId, "u6", { minutes: 10 });
    h.noteLog.length = 0;
    await h.wakes.tick(new Date(Date.now() + 12 * 60000));
    check("(N) unset: a timed wake enqueues NO plan turn (only the wake's own note)", h.noteLog.filter((e) => e.id === "u6").every((e) => !e.text.includes("[loom:current-plan")) && h.noteLog.some((e) => e.id === "u6" && e.via === "system"));

    // --- refusal at unpark: still resumes, one-line note, never blocks ---
    h.setPlanKey("nope.md");
    mk("u7", "T-u7");
    h.sessions.parkWorker(mgrId, "u7", { minutes: 10 });
    h.noteLog.length = 0;
    const r7 = await h.sessions.resumeWorkerForManager(mgrId, "u7", { source: "unpark", nudge: "go" });
    const t7 = h.noteLog.find((e) => e.id === "u7" && e.via === "nudge");
    check("(T) unpark with a missing plan file still RESUMES and carries the one-line `unavailable: missing` note", r7.resumed === true && !!t7 && t7.text.startsWith("[loom:from-manager] go") && t7.text.endsWith("[loom:current-plan nope.md unavailable: missing]"));

    // --- (N) an ordinary worker_message carries NO plan ---
    h.setPlanKey("PLAN.md");
    const enq = [];
    const origEnq = h.host.enqueueStdin.bind(h.host);
    h.host.enqueueStdin = (id, text, ...rest) => { enq.push({ id, text }); return origEnq(id, text, ...rest); };
    h.sessions.messageWorker(mgrId, "u7", "just a follow-up note");
    h.host.enqueueStdin = origEnq;
    check("(N) worker_message delivers the manager's text only — no current-plan block (a message is incremental)", enq.some((e) => e.id === "u7" && e.text.includes("just a follow-up note")) && enq.every((e) => !e.text.includes("[loom:current-plan")));
  }

  // ======================= (D) card d64cb262: an UNCHANGED plan is not re-injected on resume/wake =======================
  {
    const h = makeHarness({ planKey: "PLAN.md" });
    h.agent("worker", BRIEF); h.agent("mgr", MGR);
    const mgrId = "dm-mgr";
    h.db.insertSession({ id: mgrId, projectId: h.P, agentId: `${h.P}-mgr`, engineSessionId: `eng-${mgrId}`, title: null, cwd: h.repoDir, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    const wtOf = (id) => path.join(tmpHome, `wt-${h.tag}-${id}`);
    const mk = (id, taskId) => livePark(h, id, mgrId, wtOf(id), taskId);
    const UNCHANGED_RE = /\[loom:current-plan unchanged since \d{4}-\d\d-\d\dT[\d:.]+Z\]/;
    // stop + worker_resume (the same resume core and plan path as an unpark, but with no queued-direction park refusal between cycles)
    const unpark = async (id, nudge) => { await h.sessions.stopWorker(mgrId, id, "hard"); h.noteLog.length = 0; const r = await h.sessions.resumeWorkerForManager(mgrId, id, { source: "resume_tool", nudge }); return { r, texts: h.noteLog.filter((e) => e.id === id && e.via === "nudge").map((e) => e.text) }; };

    mk("d1", "T-d1");
    // 1st resume: no record yet (a session/generation with no record) -> the FULL plan, and a record is stamped.
    const a = await unpark("d1", "round 2");
    check("(D) first resume (no record): the FULL plan block is injected", a.r.resumed === true && a.texts.length === 1 && HEADER_RE("PLAN.md").test(a.texts[0]) && a.texts[0].includes("PLAN-V1-COMMITTED") && !UNCHANGED_RE.test(a.texts[0]));
    const rec = h.db.getCurrentPlanSent("d1");
    check("(D) a (path, hash, at) record is stamped for the session", !!rec && rec.path === "PLAN.md" && /^[0-9a-f]{64}$/.test(rec.hash) && !Number.isNaN(Date.parse(rec.at)));
    // the record is DURABLE: a fresh Db handle on the same file (== a daemon restart) sees the same record
    const { Db: DbCtor } = await import("../dist/db.js");
    const reopened = new DbCtor(path.join(tmpHome, `${h.tag}.db`)); openDbs.push(reopened);
    check("(D) the record survives a reopen of the database (durable, not process-local)", JSON.stringify(reopened.getCurrentPlanSent("d1")) === JSON.stringify(rec));

    // 2nd resume, plan untouched -> the one-line marker, NOT the plan; the manager's instruction still goes first.
    const b = await unpark("d1", "round 3");
    check("(D) second resume with an UNCHANGED plan: one-line `unchanged since <ts>` marker, no plan body, no header", b.texts.length === 1 && b.texts[0].startsWith("[loom:from-manager] round 3") && UNCHANGED_RE.test(b.texts[0]) && !b.texts[0].includes("PLAN-V1-COMMITTED") && !b.texts[0].includes("[loom:current-plan PLAN.md"));
    check("(D) the marker names the ORIGINAL injection time (the record is not re-stamped by an unchanged resume)", b.texts[0].includes(`unchanged since ${rec.at}]`) && h.db.getCurrentPlanSent("d1").at === rec.at);

    // mtime/HEAD-only change (touch with same bytes) is still unchanged: the hash is over the BODY.
    const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(h.repoDir, "PLAN.md"), later, later);
    const b2 = await unpark("d1", "round 3b");
    check("(D) a bare mtime touch (same bytes) is still `unchanged`", UNCHANGED_RE.test(b2.texts[0]) && !b2.texts[0].includes("[loom:current-plan PLAN.md"));

    // edited plan -> FULL plan again with the new content, record re-stamped.
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V2-EDITED\n");
    const c = await unpark("d1", "round 4");
    check("(D) a CHANGED plan is injected in full again, with the new content", HEADER_RE("PLAN.md").test(c.texts[0]) && c.texts[0].includes("PLAN-V2-EDITED") && !UNCHANGED_RE.test(c.texts[0]));
    check("(D) the record now holds the new hash", h.db.getCurrentPlanSent("d1").hash !== rec.hash);
    // a different configured path with the same bytes is not 'unchanged' either
    fs.writeFileSync(path.join(h.repoDir, "PLAN2.md"), "PLAN-V2-EDITED\n");
    h.setPlanKey("PLAN2.md");
    const c2 = await unpark("d1", "round 4b");
    check("(D) the SAME bytes under a DIFFERENT configured path are injected in full", HEADER_RE("PLAN2.md").test(c2.texts[0]) && !UNCHANGED_RE.test(c2.texts[0]));
    h.setPlanKey("PLAN.md");
    fs.writeFileSync(path.join(h.repoDir, "PLAN.md"), "PLAN-V2-EDITED\n");

    // a DIFFERENT session (no record) with the same unchanged plan still gets the full plan.
    mk("d2", "T-d2");
    const d = await unpark("d2", "fresh session");
    check("(D) a new session with no record gets the FULL plan even though another session already saw it", HEADER_RE("PLAN.md").test(d.texts[0]) && d.texts[0].includes("PLAN-V2-EDITED"));

    // a refusal note is never 'unchanged'
    h.setPlanKey("gone.md");
    await unpark("d2", "x");
    const e1 = await unpark("d2", "y");
    check("(D) an `unavailable` note is repeated, never collapsed into `unchanged`", e1.texts[0].endsWith("[loom:current-plan gone.md unavailable: missing]") && !UNCHANGED_RE.test(e1.texts[0]));
    h.setPlanKey("PLAN.md");

    // timed wake: first the plan is changed -> full, one turn with the note; then unchanged -> the marker inside the same one turn.
    mk("d3", "T-d3");
    h.sessions.parkWorker(mgrId, "d3", { minutes: 10 }); h.noteLog.length = 0;
    await h.wakes.tick(new Date(Date.now() + 11 * 60000));
    const w1 = h.noteLog.filter((e) => e.id === "d3");
    check("(D)(2) wake #1: ONE turn, wake note then the FULL plan", w1.length === 1 && w1[0].text.startsWith("[loom:wake]") && HEADER_RE("PLAN.md").test(w1[0].text) && !!h.db.getCurrentPlanSent("d3"));
    // a second parked worker whose durable record equals d3's (same plan already seen): its wake sends the marker.
    mk("d4", "T-d4");
    h.db.setCurrentPlanSent("d4", h.db.getCurrentPlanSent("d3"));
    h.sessions.parkWorker(mgrId, "d4", { minutes: 10 }); h.noteLog.length = 0;
    await h.wakes.tick(new Date(Date.now() + 40 * 60000));
    const w2 = h.noteLog.filter((e) => e.id === "d4");
    check("(D)(2) wake #2 with an unchanged plan: still ONE turn — the wake note then the one-line marker", w2.length === 1 && w2[0].text.startsWith("[loom:wake]") && UNCHANGED_RE.test(w2[0].text) && !w2[0].text.includes("PLAN-V2-EDITED"));
  }

  // ======================= (D-codex-less) the wake plan stamp is only written once the text was handed to the delivery path =======================
  {
    const h = makeHarness({ planKey: "PLAN.md" });
    h.agent("worker", BRIEF); h.agent("mgr", MGR);
    const mgrId = "dz-mgr";
    h.db.insertSession({ id: mgrId, projectId: h.P, agentId: `${h.P}-mgr`, engineSessionId: `eng-${mgrId}`, title: null, cwd: h.repoDir, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
    livePark(h, "dz1", mgrId, path.join(tmpHome, `wt-${h.tag}-dz1`), "T-dz1");
    h.sessions.parkWorker(mgrId, "dz1", { minutes: 10 });
    const res = await h.sessions.resumeForWake("dz1");
    check("(D) resumeForWake alone stamps NO record (the WakeService stamps it after handing the text over)", typeof res.wakePlanText === "string" && h.db.getCurrentPlanSent("dz1") === null);
  }
} finally {
  for (const [repo, wt] of worktrees) { try { const { removeWorktree } = await import("../dist/git/worktrees.js"); await removeWorktree(repo, wt); } catch { /* best-effort */ } }
  for (const d of openDbs) { try { d.close(); } catch { /* best-effort */ } }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the current plan is injected at session-start boundaries only (worker kickoff/recycle/unpark/resume/timed-wake, manager kickoff/recycle, startNew by resolved role), read fresh from the canonical checkout's working tree, ordered brief+kickoff < plan < memory digest, byte-identical when unset, never blocking a spawn, never on a worker_message, and identical on the codex spawn."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
