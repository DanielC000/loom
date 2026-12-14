import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// SKILL-LIVENESS WARNING test (card 64a30c79) — a merge that lands a change under
// `packages/daemon/assets/skills/<name>/**` reaches ZERO agents at merge time: skills/inject.ts delivers
// a session's skills from the STORE (`<LOOM_HOME>/skills/<name>/SKILL.md`), never from `assets/` directly
// (see CLAUDE.md's "Caveat" section). It becomes live only at the next daemon restart (a pristine skill)
// or an explicit adopt (a customized skill, which a restart never advances). `confirmWorkerMerge` must
// surface that gap on its own return value (`skillWarning`) instead of silently reporting success.
//
// REAL git on temp repos, mirroring merge-gate-inert-diff.mjs's in-process style (SessionService driven
// directly, no live daemon, no claude). `LOOM_ASSET_SKILLS` (a store.ts test seam) points at a temp dir
// standing in for the daemon's own bundled `assets/skills/` — kept DELIBERATELY SEPARATE from the git
// repos under test, mirroring how a self-hosted daemon's `ASSET_SKILLS` is its own package dir, not the
// project repo it happens to be merging.
//
// Card 13965c93 reworded the nudge itself after a cross-project miscommunication showed the original
// text collapsed THREE separate facts into one sentence: (1) store-liveness (restart advances a pristine
// skill; a customized one needs an explicit adopt), (2) session-reach (a session already live across a
// restart only picks up the change on its OWN next resume — injectSkills runs on every resume, not just
// first spawn), and (3) `SKILL.md` is read ambiently but `references/**` is read on demand, so a
// `references/**`-only change can be live in the store AND in a session's own injected copy and still
// never get opened. Tests (F)/(G) below cover fact (3); the rest cover facts (1)/(2), unchanged from
// card 64a30c79's original coverage plus the reworded assertion text.
//
// Proves:
//   (A) NEGATIVE CONTROL — a merge that never touches assets/skills/** carries no `skillWarning` at all,
//       byte-identical to before this card (DoD-4).
//   (B) A skill name the live store has never seen (not yet seeded) reads PRISTINE — nothing to protect,
//       and it will be seeded fresh at the next restart either way.
//   (C) A PRISTINE bundled skill (store copy == shipped) — the warning must say the change is live in the
//       STORE at the next restart AND that a session only picks it up on its own next resume (DoD-1), and
//       must still be present (DoD-3: pristine is NEVER suppressed).
//   (D) A CUSTOMIZED bundled skill (store copy edited, diverges from its base) — the warning must say
//       "needs an explicit adopt", that a restart will NOT advance it, and that even after adopting a
//       session only gets it on its next resume, read from the REAL store `customized` flag, never
//       guessed (this card exists partly because an earlier draft inferred it instead).
//   (E) TWO skills touched by one merge — both must be named.
//   (F) POSITIVE CONTROL for the references/**-only flag — a diff that touches ONLY a skill's
//       `references/**` (never `SKILL.md`) gets a distinct on-demand-read clause, on top of (not instead
//       of) the store-liveness fact (DoD-2).
//   (G) NEGATIVE CONTROL for (F) — a diff that touches BOTH `SKILL.md` and `references/**` for the same
//       skill must NOT get the on-demand-read clause (SKILL.md's own ambient read makes the diff not
//       references-only), proving the flag actually discriminates rather than firing on any references/
//       touch at all.
//   (H) DELETION (card 7b677081) — a diff that DELETES `<name>/SKILL.md` must say the store copy is NOT
//       removed by a restart and that removal needs a human action, and must NOT say "live at the next
//       restart" (pristine) or "needs an explicit adopt" (customized) — proven against a store that
//       already holds a PRISTINE copy of the deleted skill, so a regression that lets this fall through to
//       the pristine arm would flip this test red.
// The landed-repo predicate (`isSkillSourceRepo`) is stubbed true here because this file's asset dir is
// deliberately a separate temp dir; the real predicate is covered by merge-skill-warning-source-repo.mjs.
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-skill-liveness-warning.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { registerForCleanup, cleanupPathSync } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-mslw-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
// The store-side "bundled asset" stand-in — see file header. Must be set BEFORE skills/store.js is first
// imported (a module-load-time const), which happens transitively via sessions/service.js below.
const ASSET_SKILLS_DIR = path.join(os.tmpdir(), `loom-mslw-assets-${Date.now()}-${process.pid}`);
fs.mkdirSync(ASSET_SKILLS_DIR, { recursive: true });
process.env.LOOM_ASSET_SKILLS = ASSET_SKILLS_DIR;

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

// Asserts merge/gate behavior, never the pre-removal process reap. The real reap runs a win32 powershell
// Get-CimInstance enumeration (pty/host.ts enumerateProcessesWin32, ~1-2s under load) per worktree removal —
// pure fixed cost here since no worker-rooted process exists — so inject the SessionService seam.
const noReap = async () => ({ killedPids: [] });
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mslw@loom -c user.name=mslw";
const now = new Date().toISOString();

function seed(db, p, gateCommand) {
  db.insertProject({ id: p.projId, name: "MSLW", repoPath: p.repo, vaultPath: p.repo, config: { orchestration: { gateCommand } }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: p.agentId, projectId: p.projId, name: "t", startupPrompt: "", position: 0 });
  db.insertTask({ id: p.taskId, projectId: p.projId, title: "MSLW-TASK", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  db.insertSession({ id: p.mgrId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.repo, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });
  db.insertSession({ id: p.workerId, projectId: p.projId, agentId: p.agentId, engineSessionId: null, title: null, cwd: p.worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: p.mgrId, taskId: p.taskId, worktreePath: p.worktreePath, branch: p.branch });
}

function makeRepo(p) {
  fs.mkdirSync(p.repo, { recursive: true });
  registerForCleanup(p.repo);
  fs.writeFileSync(path.join(p.repo, "README.md"), "# mslw\n");
  execSync(`git init -q && git config user.email mslw@loom && git config user.name mslw`, { cwd: p.repo });
  commitAll(p.repo, "init", GIT_ID);
}

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const mk = (label) => ({
  projId: `mslw-${label}-proj-${sfx}`, agentId: `mslw-${label}-agent-${sfx}`, taskId: `mslw-${label}-task-${sfx}`,
  mgrId: `mslw-${label}-mgr-${sfx}`, workerId: `mslw-${label}-wkr-${sfx}`,
  repo: path.join(os.tmpdir(), `loom-mslw-${label}-${sfx}`),
});

const mkdirp = (p) => fs.mkdirSync(p, { recursive: true });

function writeSkillAssetFile(worktreePath, name, content) {
  const dir = path.join(worktreePath, "packages", "daemon", "assets", "skills", name);
  mkdirp(dir);
  fs.writeFileSync(path.join(dir, "SKILL.md"), content);
}

function writeSkillReferenceFile(worktreePath, name, relPath, content) {
  const dir = path.join(worktreePath, "packages", "daemon", "assets", "skills", name, "references");
  mkdirp(dir);
  fs.writeFileSync(path.join(dir, relPath), content);
}

const dbs = [];
const worktrees = [];
try {
  // ── (A) NEGATIVE CONTROL — a merge touching only src/ never sets skillWarning at all ────────────────
  {
    const A = mk("a");
    makeRepo(A);
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(A.repo, A.projId, A.taskId);
    A.worktreePath = worktreePath; A.branch = branch; worktrees.push(worktreePath);
    mkdirp(path.join(worktreePath, "src"));
    fs.writeFileSync(path.join(worktreePath, "src", "index.ts"), "export const x = 1;\n");
    commitAll(worktreePath, "feat: add index", GIT_ID);
    seed(db, A, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(A.mgrId, A.workerId);
    check("(A) merged:true", confirm.merged === true);
    check("(A) no skillWarning — this diff never touched assets/skills/**", confirm.skillWarning === undefined);
  }

  // ── (B) a skill name never seen by the store — reads PRISTINE (nothing to protect) ──────────────────
  {
    const B = mk("b");
    makeRepo(B);
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(B.repo, B.projId, B.taskId);
    B.worktreePath = worktreePath; B.branch = branch; worktrees.push(worktreePath);
    writeSkillAssetFile(worktreePath, "brand-new-skill", "# brand new\n");
    commitAll(worktreePath, "feat: add brand-new-skill", GIT_ID);
    seed(db, B, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(B.mgrId, B.workerId);
    check("(B) merged:true", confirm.merged === true);
    check("(B) skillWarning present, names the skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("brand-new-skill"));
    check("(B) not-yet-seeded reads pristine (next restart), not customized", /pristine/.test(confirm.skillWarning) && /restart/.test(confirm.skillWarning) && !/customized/.test(confirm.skillWarning));
  }

  // ── (C) a PRISTINE bundled skill (store copy == shipped) — "live at the next daemon restart" ────────
  {
    const C = mk("c");
    makeRepo(C);
    // Bundled asset side: the daemon's OWN shipped copy.
    mkdirp(path.join(ASSET_SKILLS_DIR, "pristine-skill"));
    fs.writeFileSync(path.join(ASSET_SKILLS_DIR, "pristine-skill", "SKILL.md"), "# pristine v1\n");
    // Store side: identical content — mine == shipped (no base file needed; store.ts treats a missing
    // base as == shipped, so mine == shipped == base ⇒ customized:false).
    mkdirp(path.join(process.env.LOOM_HOME, "skills", "pristine-skill"));
    fs.writeFileSync(path.join(process.env.LOOM_HOME, "skills", "pristine-skill", "SKILL.md"), "# pristine v1\n");

    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(C.repo, C.projId, C.taskId);
    C.worktreePath = worktreePath; C.branch = branch; worktrees.push(worktreePath);
    writeSkillAssetFile(worktreePath, "pristine-skill", "# pristine v2 (this merge's edit)\n");
    commitAll(worktreePath, "docs: update pristine-skill", GIT_ID);
    seed(db, C, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(C.mgrId, C.workerId);
    check("(C) merged:true", confirm.merged === true);
    check("(C) skillWarning names pristine-skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("pristine-skill"));
    check("(C) reads pristine — live in the store at next restart, session picks it up on next resume", /pristine-skill \(pristine — live in the skill store at the next daemon restart; a session picks it up only on its next resume\)/.test(confirm.skillWarning));
    check("(C) pristine is NEVER suppressed (DoD-3)", confirm.skillWarning !== undefined);
  }

  // ── (D) a CUSTOMIZED bundled skill (store copy diverges) — needs an explicit adopt ───────────────────
  {
    const D = mk("d");
    makeRepo(D);
    mkdirp(path.join(ASSET_SKILLS_DIR, "customized-skill"));
    fs.writeFileSync(path.join(ASSET_SKILLS_DIR, "customized-skill", "SKILL.md"), "# shipped v1\n");
    // Store side: the USER edited their copy — mine != shipped, no base recorded (base falls back to
    // shipped) ⇒ customized:true.
    mkdirp(path.join(process.env.LOOM_HOME, "skills", "customized-skill"));
    fs.writeFileSync(path.join(process.env.LOOM_HOME, "skills", "customized-skill", "SKILL.md"), "# shipped v1, plus a user edit\n");

    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(D.repo, D.projId, D.taskId);
    D.worktreePath = worktreePath; D.branch = branch; worktrees.push(worktreePath);
    writeSkillAssetFile(worktreePath, "customized-skill", "# shipped v2 (this merge's edit)\n");
    commitAll(worktreePath, "docs: update customized-skill", GIT_ID);
    seed(db, D, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(D.mgrId, D.workerId);
    check("(D) merged:true", confirm.merged === true);
    check("(D) skillWarning names customized-skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("customized-skill"));
    check("(D) reads customized — needs an explicit adopt, restart won't do it, resume needed even after", /customized-skill \(customized — needs an explicit adopt \(a restart will NOT do it\); even after adopting, a session gets it only on its next resume\)/.test(confirm.skillWarning));
  }

  // ── (E) two skills touched by ONE merge — both must be named ─────────────────────────────────────────
  {
    const E = mk("e");
    makeRepo(E);
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(E.repo, E.projId, E.taskId);
    E.worktreePath = worktreePath; E.branch = branch; worktrees.push(worktreePath);
    writeSkillAssetFile(worktreePath, "skill-one", "# one\n");
    writeSkillAssetFile(worktreePath, "skill-two", "# two\n");
    commitAll(worktreePath, "feat: add two skills", GIT_ID);
    seed(db, E, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(E.mgrId, E.workerId);
    check("(E) merged:true", confirm.merged === true);
    check("(E) both skills named", confirm.skillWarning.includes("skill-one") && confirm.skillWarning.includes("skill-two"));
  }

  // ── (F) POSITIVE CONTROL — a references/**-only diff gets a distinct on-demand-read clause (DoD-2) ────
  {
    const F = mk("f");
    makeRepo(F);
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(F.repo, F.projId, F.taskId);
    F.worktreePath = worktreePath; F.branch = branch; worktrees.push(worktreePath);
    // No SKILL.md at all here — only a references/** file, so this diff is references-only by construction.
    writeSkillReferenceFile(worktreePath, "refs-only-skill", "note.md", "# a reference note\n");
    commitAll(worktreePath, "docs: add a reference note", GIT_ID);
    seed(db, F, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(F.mgrId, F.workerId);
    check("(F) merged:true", confirm.merged === true);
    check("(F) skillWarning names refs-only-skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("refs-only-skill"));
    check("(F) flags the references/**-only, read-on-demand case", /references\/\*\*.*read on demand/.test(confirm.skillWarning));
    check("(F) still carries the store-liveness fact alongside it (not instead of it)", /pristine — live in the skill store at the next daemon restart/.test(confirm.skillWarning));
  }

  // ── (G) NEGATIVE CONTROL for (F) — SKILL.md + references/** together does NOT get the on-demand note ──
  {
    const G = mk("g");
    makeRepo(G);
    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(G.repo, G.projId, G.taskId);
    G.worktreePath = worktreePath; G.branch = branch; worktrees.push(worktreePath);
    writeSkillAssetFile(worktreePath, "mixed-skill", "# mixed\n");
    writeSkillReferenceFile(worktreePath, "mixed-skill", "note.md", "# a reference note\n");
    commitAll(worktreePath, "feat: add mixed-skill with a reference", GIT_ID);
    seed(db, G, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(G.mgrId, G.workerId);
    check("(G) merged:true", confirm.merged === true);
    check("(G) skillWarning names mixed-skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("mixed-skill"));
    check("(G) SKILL.md touched ⇒ NOT references-only, no on-demand note", !/read on demand/.test(confirm.skillWarning));
  }

  // ── (H) DELETION (card 7b677081) — SKILL.md itself was REMOVED by this diff. Neither the pristine nor
  //       the customized arm applies: a restart never removes an orphaned store dir (seed-if-absent), and
  //       there is nothing to adopt. The asset already existed on main BEFORE this merge (so its removal
  //       shows as a real `D` row), and the live store already carries a PRISTINE copy — proving the
  //       deleted arm takes PRIORITY over the pristine arm rather than falling through to it ──────────────
  {
    const H = mk("h");
    makeRepo(H);
    writeSkillAssetFile(H.repo, "doomed-skill", "# doomed v1\n");
    commitAll(H.repo, "feat: add doomed-skill", GIT_ID);
    mkdirp(path.join(process.env.LOOM_HOME, "skills", "doomed-skill"));
    fs.writeFileSync(path.join(process.env.LOOM_HOME, "skills", "doomed-skill", "SKILL.md"), "# doomed v1\n");

    const db = new Db(); dbs.push(db);
    const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
    const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, isSkillSourceRepo: () => true, runGate: async () => ({ passed: true }) });
    const { worktreePath, branch } = await createWorktree(H.repo, H.projId, H.taskId);
    H.worktreePath = worktreePath; H.branch = branch; worktrees.push(worktreePath);
    fs.rmSync(path.join(worktreePath, "packages", "daemon", "assets", "skills", "doomed-skill"), { recursive: true, force: true });
    commitAll(worktreePath, "chore(assets): unship doomed-skill", GIT_ID);
    seed(db, H, "pnpm gate");

    const confirm = await sessions.confirmWorkerMerge(H.mgrId, H.workerId);
    check("(H) merged:true", confirm.merged === true);
    check("(H) skillWarning names doomed-skill", typeof confirm.skillWarning === "string" && confirm.skillWarning.includes("doomed-skill"));
    check("(H) reads DELETED, names the human-action routes (Skills UI / retire allowlist)", /doomed-skill \(DELETED from bundled assets — the skill store copy is NOT removed by a restart; removing it needs a human action, via the Skills UI or the retire allowlist\)/.test(confirm.skillWarning));
    check("(H) NEGATIVE — never says 'live in the skill store at the next daemon restart' despite a pristine store copy existing", !/live in the skill store at the next daemon restart/.test(confirm.skillWarning));
    check("(H) NEGATIVE — never says 'needs an explicit adopt'", !/needs an explicit adopt/.test(confirm.skillWarning));
  }
} finally {
  for (const db of dbs) try { db.close(); } catch { /* ignore */ }
  for (const wt of worktrees) cleanupPathSync(wt);
  cleanupPathSync(process.env.LOOM_HOME);
  cleanupPathSync(ASSET_SKILLS_DIR);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — a merge landing packages/daemon/assets/skills/<name>/** carries a skillWarning naming the skill(s), the correct store-liveness next step read from the live store's customized flag (pristine ⇒ next restart, customized ⇒ explicit adopt, never suppressed), that a session only reflects it on its own next resume, a references/**-only diff gets a distinct on-demand-read clause, a DELETED SKILL.md gets a TRUE deletion clause instead of falling through to either arm, and a merge that never touches that prefix carries no skillWarning at all."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
