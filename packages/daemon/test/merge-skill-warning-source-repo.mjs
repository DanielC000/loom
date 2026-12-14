import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// SKILL-LIVENESS WARNING — landed-repo predicate test (card 1cc2e86d). The warning ("skill change(s) not yet
// live for any agent … at the next daemon restart") is only true for the repo this daemon seeds its skill
// store from (`seedGlobalSkills()` reads `ASSET_SKILLS`, exposed as `bundledSkillAssetsDir()`). A registered
// secondary repo that merely CARRIES a copy of `packages/daemon/assets/skills/**` (e.g. a read-only reference
// sync) must land silently: a restart makes nothing live from it.
//
// REAL predicate (no `isSkillSourceRepo` seam): `LOOM_ASSET_SKILLS` points INSIDE the source repo, exactly the
// shape production has (`<repo>/packages/daemon/assets/skills`). One project, primary repo = SOURCE, secondary
// repo "ref" = the non-source copy.
//
// Proves:
//   (P) the predicate itself: true for the source repo, false for the reference repo and for a missing path.
//   (S) POSITIVE — the same skill-path change landing in the SOURCE repo still yields `skillWarning`.
//   (R) the same change landing in the registered NON-source repo yields NO `skillWarning` (and the async
//       `[loom:merge-done]` echo reads only `outcome.value.skillWarning`, so it has nothing to echo).
// Run: 1) build daemon (pnpm build), 2) node packages/daemon/test/merge-skill-warning-source-repo.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { registerForCleanup, cleanupPathSync } from "./_tmp-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-mswsr-home-${sfx}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const SRC_REPO = path.join(os.tmpdir(), `loom-mswsr-src-${sfx}`);
const REF_REPO = path.join(os.tmpdir(), `loom-mswsr-ref-${sfx}`);
// Must be set BEFORE skills/store.js is first imported (a module-load-time const).
process.env.LOOM_ASSET_SKILLS = path.join(SRC_REPO, "packages", "daemon", "assets", "skills");

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");
const { isSkillSourceRepo } = await import("../dist/skills/store.js");

const noReap = async () => ({ killedPids: [] });
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mswsr@loom -c user.name=mswsr";
const now = new Date().toISOString();
const mkdirp = (p) => fs.mkdirSync(p, { recursive: true });

function makeRepo(repo) {
  mkdirp(repo);
  registerForCleanup(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "# mswsr\n");
  mkdirp(path.join(repo, "packages", "daemon", "assets", "skills", "base-skill"));
  fs.writeFileSync(path.join(repo, "packages", "daemon", "assets", "skills", "base-skill", "SKILL.md"), "# base v1\n");
  execSync(`git init -q && git config user.email mswsr@loom && git config user.name mswsr`, { cwd: repo });
  commitAll(repo, "init", GIT_ID);
}

const dbs = [];
const worktrees = [];
try {
  makeRepo(SRC_REPO);
  makeRepo(REF_REPO);

  check("(P) isSkillSourceRepo(source repo) is true", isSkillSourceRepo(SRC_REPO) === true);
  check("(P) isSkillSourceRepo(reference repo carrying the same path) is false", isSkillSourceRepo(REF_REPO) === false);
  check("(P) isSkillSourceRepo(missing path) fails closed (false)", isSkillSourceRepo(path.join(os.tmpdir(), `loom-mswsr-nope-${sfx}`)) === false);

  const db = new Db(); dbs.push(db);
  const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() {} };
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { reapWorktreeProcesses: noReap, runGate: async () => ({ passed: true }) });
  const projId = `mswsr-proj-${sfx}`, agentId = `mswsr-agent-${sfx}`, mgrId = `mswsr-mgr-${sfx}`;
  db.insertProject({ id: projId, name: "MSWSR", repoPath: SRC_REPO, vaultPath: SRC_REPO, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  db.updateProject(projId, { repos: [{ key: "ref", path: REF_REPO }] });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({ id: mgrId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: SRC_REPO, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager" });

  async function landSkillChange(label, repo, repoKey) {
    const taskId = `mswsr-${label}-task-${sfx}`, workerId = `mswsr-${label}-wkr-${sfx}`;
    const { worktreePath, branch } = await createWorktree(repo, projId, taskId, {}, repoKey);
    worktrees.push(worktreePath);
    fs.writeFileSync(path.join(worktreePath, "packages", "daemon", "assets", "skills", "base-skill", "SKILL.md"), `# base v2 (${label})\n`);
    commitAll(worktreePath, `docs: update base-skill (${label})`, GIT_ID);
    db.insertTask({ id: taskId, projectId: projId, title: `MSWSR-${label}`, body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
    db.insertSession({ id: workerId, projectId: projId, agentId, engineSessionId: null, title: null, cwd: worktreePath, processState: "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", parentSessionId: mgrId, taskId, worktreePath, branch, ...(repoKey ? { repoKey } : {}) });
    return sessions.confirmWorkerMerge(mgrId, workerId);
  }

  // ── (R) the same change in the registered NON-source repo: no warning ───────────────────────────────
  const r = await landSkillChange("r", REF_REPO, "ref");
  check("(R) merged:true in the reference repo", r.merged === true);
  check("(R) NO skillWarning for a skill-path change landing in a non-source repo", r.skillWarning === undefined);
  check("(R) the change really landed in the reference repo (not vacuous)", fs.readFileSync(path.join(REF_REPO, "packages", "daemon", "assets", "skills", "base-skill", "SKILL.md"), "utf8").includes("(r)"));

  // ── (S) the same change in the SOURCE repo: still warns ─────────────────────────────────────────────
  const s = await landSkillChange("s", SRC_REPO, null);
  check("(S) merged:true in the source repo", s.merged === true);
  check("(S) skillWarning still present and names the skill", typeof s.skillWarning === "string" && s.skillWarning.includes("base-skill"));
} finally {
  for (const d of dbs) try { d.close(); } catch { /* ignore */ }
  for (const wt of worktrees) cleanupPathSync(wt);
  cleanupPathSync(process.env.LOOM_HOME);
  cleanupPathSync(SRC_REPO);
  cleanupPathSync(REF_REPO);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the skill-liveness warning fires only for the repo the daemon seeds skills from; a non-source repo carrying the same path lands silently."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
