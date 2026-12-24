// Card 6e50f704 (+ 5c4f57d8) — what the merge confirm's union-merge may and may not do to a worker's worktree, and
// that ordinary landings still land. Real git through SessionService.confirmWorkerMergeTracked/mergeBatchTracked.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";
import { settleTracked } from "./_settle-tracked.mjs";

useOwnLoomHome("lm-fcf-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, hook, head, advanceMain, setup, addWorker, initRepo, nestedRepo, seedSubmodule, replaceSubmoduleWithFile, register, service, confirm, db } = f;

const sessions = service();
const GATE = { gateCommand: "node -e 0" };
/** Confirm `s` under a fresh project. */
const land = async (s, gate = GATE) => confirm(sessions, register(s, gate));
const landed = (label, s, r) => check(`(${label}) lands`, r.merged === true && read(s.repo, "b.txt") !== null);
/** Refused before anything changed: canonical main and the branch are where they were. */
const refused = async (label, s, why) => {
  const main = head(s.repo); const tip = head(s.wt);
  const ids = register(s, GATE);
  const r = await confirm(sessions, ids);
  check(`(${label}) refused: canonical main and the branch unmoved, worktree kept`, r.merged === false && head(s.repo) === main && head(s.wt) === tip && fs.existsSync(s.wt));
  check(`(${label}) the manager is told why: ${why}`, why.test(r.reason ?? ""));
  return { ...r, ids };
};

// ── ordinary landings ──
{
  const s = await setup(); advanceMain(s);
  const r = await land(s);
  landed("behind main", s, r);
  check("(behind main) main keeps its own change and gains the branch's", read(s.repo, "b.txt") === "MAIN-b\n" && git(s.repo, "log --format=%s -1").startsWith("test(git)"));
}
{
  const s = await setup();
  landed("caught up", s, await land(s));
}
{
  const s = await setup(); advanceMain(s); put(s.wt, "AGENTS.md", "<!-- LOOM -->\n");
  landed("codex AGENTS.md", s, await land(s));
}
{
  const s = await setup({ seed: (repo) => commit(repo, ".claude/skills/x/SKILL.md", "repo\n") });
  put(s.wt, ".claude/skills/x/SKILL.md", "loom-copy\n"); advanceMain(s);
  landed("tracked colliding skill", s, await land(s));
}
{
  const s = await setup({ seed: (repo) => commit(repo, "sparse/x.txt", "x\n") });
  git(s.wt, "sparse-checkout set --no-cone /* !/sparse/"); advanceMain(s, "sparse/x.txt", "MAIN-x\n");
  landed("sparse checkout", s, await land(s));
}
{
  const s = await setup({ seed: seedSubmodule });
  const sub = path.join(s.repo, "sub");
  commit(sub, "s2.txt", "two\n"); git(s.repo, `update-index --cacheinfo 160000,${head(sub)},sub`); git(s.repo, "commit -qm bump");
  landed("repo with a submodule", s, await land(s));
}

// ── config that would revert main ──
for (const [label, cfg] of [["mergeoptions", (s) => `config branch.${s.branch}.mergeoptions "-s ours"`], ["mergeoptions-nocommit", (s) => `config branch.${s.branch}.mergeoptions --no-commit`]]) {
  const s = await setup(); advanceMain(s); git(s.repo, cfg(s));
  const r = await land(s);
  check(`(${label}) main's change is still on main after the landing`, r.merged === true && read(s.repo, "b.txt") === "MAIN-b\n");
}

// ── ignored files: every worktree has main's newly tracked build output ──
{
  const repo = initRepo();
  const workers = [];
  for (let i = 0; i < 3; i++) workers.push(await addWorker(repo));
  ignore(workers[0], "build/");
  for (const s of workers) put(s.wt, "build/out.js", "local output\n");
  commit(repo, "build/out.js", "now tracked\n");
  for (const [i, s] of workers.entries()) {
    const r = await land(s);
    check(`(build output ${i + 1}) lands, and the result names what was overwritten`, r.merged === true && /OVERWROTE ignored file\(s\): `build\/out\.js`/.test(r.warning ?? ""));
  }
}
{
  const s = await setup();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n"); commit(s.repo, "local.env", "from-main\n");
  const r = await land(s, { gateCommand: "node -e process.exit(1)" });
  check("(overwritten, gate red) the refusal of the retained worktree names it", r.merged === false && fs.existsSync(s.wt) && /OVERWROTE ignored file\(s\): `local\.env`/.test(r.detailText ?? ""));
}

// ── nested repositories are always refused ──
{
  const s = await setup();
  ignore(s, "vendor"); nestedRepo(s, "vendor"); commit(s.repo, "vendor", "a file\n");
  const r = await refused("clone", s, /nested-repo\): `vendor`.*MOVE each one/);
  check("(clone) its content survives", read(s.wt, "vendor/v.txt") === "LOCAL-ONLY\n");
  check("(clone) the next step is not 'commit or discard'", /Have the worker do that/.test(r.detailText ?? "") && !/Commit or discard/.test(r.detailText ?? ""));
  // Guarded so that code which destroyed the clone fails the checks here rather than aborting the file.
  if (fs.existsSync(path.join(s.wt, "vendor"))) fs.renameSync(path.join(s.wt, "vendor"), path.join(s.repo, "moved-vendor"));
  const again = await confirm(sessions, r.ids).catch((e) => ({ merged: false, reason: String(e) }));
  check("(clone) once moved aside, the same confirm lands (the refusal is not cached)", again.merged === true);
}
{
  const s = await setup({ seed: seedSubmodule });
  git(s.wt, `clone -q "${path.join(s.repo, "sub").replace(/\\/g, "/")}" sub`);
  replaceSubmoduleWithFile(s);
  await refused("submodule clone", s, /nested-repo\): `sub`/);
  check("(submodule clone) it is still a repository", tryGit(path.join(s.wt, "sub"), "rev-parse HEAD") !== undefined);
}

// ── edits: refused before the merge, not after it ──
{
  const s = await setup(); advanceMain(s); put(s.wt, "a.txt", "EDIT\n");
  const window = path.join(s.repo, "window-seen");
  hook(s, "post-index-change", `grep -q EDIT a.txt 2>/dev/null || : > '${window.replace(/\\/g, "/")}'`);
  await refused("dirty", s, /uncommitted changes: `a\.txt`/);
  check("(dirty) the edit was never off the disk", !fs.existsSync(window) && read(s.wt, "a.txt") === "EDIT\n");
}
{
  const s = await setup(); advanceMain(s);
  git(s.wt, "update-index --assume-unchanged b.txt"); put(s.wt, "b.txt", "HIDDEN\n");
  await refused("assume-unchanged", s, /assume-unchanged.*`b\.txt`/);
  check("(assume-unchanged) the edit survives", read(s.wt, "b.txt") === "HIDDEN\n");
}
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "git add -A\nexit 1"); put(s.wt, "new.txt", "NEW\n");
  await refused("restaging hook", s, /uncommitted changes: `new\.txt`/);
  check("(restaging hook) the untracked file survives", read(s.wt, "new.txt") === "NEW\n");
}
// An inert (docs-only) diff used to land past untracked leftovers when behind main: now it is refused first.
{
  const s = await setup({ ahead: false }); commit(s.wt, "note.md", "doc\n"); advanceMain(s); put(s.wt, "left.txt", "x\n");
  await refused("inert diff with leftovers", s, /uncommitted changes: `left\.txt`/);
}
// A conflict never touches the worktree.
{
  const s = await setup(); commit(s.wt, "b.txt", "WORKER\n"); advanceMain(s);
  const marker = path.join(s.repo, "index-written");
  hook(s, "post-index-change", `: > '${marker.replace(/\\/g, "/")}'`);
  await refused("conflict", s, /conflict/);
  check("(conflict) no git step wrote the index", !fs.existsSync(marker));
}

// ── a batch of three with one solo fallback ──
{
  const repo = initRepo();
  const workers = [];
  for (let i = 0; i < 3; i++) workers.push(await addWorker(repo));
  // The third branch changes b.txt and reverts it: one commit cannot be cherry-picked onto main's b.txt, but the net
  // change merges cleanly, so it falls back to a solo confirm, which union-merges and lands it.
  commit(workers[2].wt, "b.txt", "WORKER-b\n");
  commit(workers[2].wt, "b.txt", "base-b\n");
  commit(repo, "b.txt", "MAIN-b\n");
  const now = new Date().toISOString();
  db.insertProject({ id: "p-batch", name: "B", repoPath: repo, vaultPath: repo, config: { orchestration: GATE }, createdAt: now, archivedAt: null });
  db.insertAgent({ id: "a-batch", projectId: "p-batch", name: "t", startupPrompt: "", position: 0 });
  const row = { projectId: "p-batch", agentId: "a-batch", engineSessionId: null, title: null, resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null };
  db.insertSession({ ...row, id: "m-batch", cwd: repo, processState: "live", role: "manager" });
  workers.forEach((s, i) => {
    db.insertTask({ id: s.task, projectId: "p-batch", title: `test(git): batch ${i}`, body: "", columnKey: "in_progress", position: i + 1, createdAt: now, updatedAt: now });
    db.insertSession({ ...row, id: `w-batch-${i}`, cwd: s.wt, processState: "exited", role: "worker", parentSessionId: "m-batch", taskId: s.task, worktreePath: s.wt, branch: s.branch });
  });
  const settled = await settleTracked(() => sessions.mergeBatchTracked("m-batch", ["w-batch-0", "w-batch-1", "w-batch-2"]), { label: "batch", pendingOps: sessions.pendingOps, timeoutMs: 240_000 });
  console.log(`batch result: ${JSON.stringify(settled.value)}`);
  const onMain = () => ["0", "1", "2"].map((i) => db.getTask(workers[Number(i)].task).columnKey);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && onMain().some((c) => c !== "done")) await new Promise((r) => setTimeout(r, 200));
  check("(batch) there was a solo fallback", (settled.value?.fallback ?? []).length === 1);
  check("(batch) all three land, and main keeps its own change", onMain().every((c) => c === "done") && read(repo, "b.txt") === "MAIN-b\n");
}

f.finish();
