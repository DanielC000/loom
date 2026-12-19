// Checks for the git, vault and spill mutants the independent set left alive (i30 to i32, i34, i35, i37, i26, i27). i36 (the vault root itself) is
// equivalent: see its row in independent-report.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git } from "../lib/fsgit.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { own, shimOwn, S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const gitId = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const BUDGET = 48000;
/** The git-shim records whose working directory (or `-C` target) is `repo` or below it. */
const norm = (p) => fs.realpathSync(p).replaceAll("\\", "/").toLowerCase();
const inRepo = (calls, repo) => {
  const root = norm(repo);
  return calls.filter((x) => {
    const at = x.argv.indexOf("-C") >= 0 ? x.argv[x.argv.indexOf("-C") + 1] : x.cwd;
    try { const d = norm(at); return d === root || d.startsWith(`${root}/`); } catch { return false; }
  });
};

export default [
  shimOwn("git-checkout-refuses-an-upper-case-refs-prefix-before-any-git-call", "project_checkout_branch and the Lead's git_checkout refuse REFS/heads/x and Refs/heads/x with the refs/ prefix reason, leave HEAD where it was, and run no git call that names the branch", ["project_checkout_branch", "git_checkout", "A.6 #8 canonical git isolation"], async (c) => {
    const mgr = await c.manager();
    const mgrRepo = c.knownPaths.repo;
    const L = await lead(c);
    const repo = c.makeRepo();
    const proj = await L.call("project_create", { name: c.uniq("refs-case"), repoPath: repo });
    const head = () => git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    const original = head();
    c.daemon.gitShim.arm({ sub: "*", mode: "log" });
    for (const branch of ["REFS/heads/x", "Refs/heads/x"]) {
      const m = (await mgr.orch.call("project_checkout_branch", { branch })).data;
      c.check(`project_checkout_branch ${branch} is refused for the refs/ prefix`, m.ok === false && /starts with "refs\/"/.test(m.error ?? ""), JSON.stringify(m));
      const l = await L.call("git_checkout", { projectId: proj.id, branch });
      c.check(`git_checkout ${branch} is refused for the refs/ prefix`, l.ok === false && /starts with "refs\/"/.test(l.error ?? ""), JSON.stringify(l));
    }
    const seen = c.daemon.gitShim.calls();
    c.eq("no git call ran in the Lead's project repo while the refusals were answered", inRepo(seen, repo).map((x) => x.argv), []);
    c.eq("none ran in the manager's repo either", inRepo(seen, mgrRepo).map((x) => x.argv), []);
    c.eq("HEAD did not move", head(), original);
    const control = await L.call("git_checkout", { projectId: proj.id, branch: "refs/heads/x" });
    c.check("(control) the lower-case spelling is refused for the same reason", control.ok === false && /starts with "refs\/"/.test(control.error ?? ""), JSON.stringify(control));
    gitId(repo, "branch", "judge-ctl");
    const before = inRepo(c.daemon.gitShim.calls(), repo).length;
    const moved = await L.call("git_checkout", { projectId: proj.id, branch: "judge-ctl" });
    c.eq("(positive control) a valid checkout succeeds", [moved.ok, head()], [true, "judge-ctl"]);
    c.check("(positive control) and the shim logs its git calls in that repo", inRepo(c.daemon.gitShim.calls(), repo).length > before, `${before} -> ${inRepo(c.daemon.gitShim.calls(), repo).length}`);
    const mgrBefore = inRepo(c.daemon.gitShim.calls(), mgrRepo).length;
    await mgr.orch.call("project_checkout_branch", { branch: git(mgrRepo, "rev-parse", "--abbrev-ref", "HEAD") });
    c.check("(positive control) a checkout through project_checkout_branch is logged in the manager's repo", inRepo(c.daemon.gitShim.calls(), mgrRepo).length > mgrBefore, `${mgrBefore} -> ${inRepo(c.daemon.gitShim.calls(), mgrRepo).length}`);
  }),

  own("git-canonical-calls-ignore-a-replace-ref-planted-in-the-shared-repo", "a refs/replace entry planted over a worker's tip does not change the review's changed files or its own-tip subject", ["worker_merge", "A.6 #8 canonical git isolation"], async (c) => {
    const repo = c.makeRepo();
    fs.writeFileSync(path.join(repo, "shared.txt"), "orig\n");
    git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "chore(judge): base");
    const p = await c.project(undefined, { repoPath: repo });
    const mgr = await c.manager(p);
    const w = await c.worker(mgr, { title: "feat(judge): real work" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "real.txt", "real\n", "feat(judge): real work");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
    const tip = git(w.worktreePath, "rev-parse", "HEAD");
    const base = git(w.worktreePath, "rev-parse", "HEAD^");
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "fake\n", encoding: "utf8" }).trim();
    const tree = execFileSync("git", ["mktree"], { cwd: repo, input: `100644 blob ${blob}\tfake.txt\n`, encoding: "utf8" }).trim();
    const forged = gitId(repo, "commit-tree", tree, "-p", base, "-m", "forged subject");
    gitId(repo, "replace", tip, forged);
    c.eq("(setup) git itself reads the forged commit through the replace ref", [gitId(repo, "log", "-1", "--format=%s", tip), gitId(repo, "--no-replace-objects", "log", "-1", "--format=%s", tip)], ["forged subject", "feat(judge): real work"]);
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("the review's own-tip subject is the real commit's", review.ownTipSubject, "feat(judge): real work");
    const files = (review.files ?? []).map((f) => (typeof f === "string" ? f : f.file));
    c.eq("and its changed files are the real ones", [review.filesChanged, files], [1, ["real.txt"]]);
  }),

  shimOwn("git-human-rest-writes-run-every-git-call-with-prompts-off", "a human REST branch create, checkout and commit run each of their git calls under GIT_TERMINAL_PROMPT=0, with at least one call of each kind seen", ["POST /api/projects/:id/git/branch", "POST /api/projects/:id/git/checkout", "POST /api/projects/:id/git/commit"], async (c) => {
    const repo = c.makeRepo();
    gitId(repo, "config", "user.email", "judge@loom.test");
    gitId(repo, "config", "user.name", "judge");
    const p = await c.project(undefined, { repoPath: repo });
    c.daemon.gitShim.arm({ sub: "*", mode: "log" });
    const made = await c.api.post(`/api/projects/${p.id}/git/branch`, { name: "feat/prompts" });
    c.eq("the branch is created", made.json?.ok, true);
    const co = await c.api.post(`/api/projects/${p.id}/git/checkout`, { branch: "feat/prompts" });
    c.eq("the checkout succeeds", co.json?.ok, true);
    fs.writeFileSync(path.join(repo, "n.txt"), "n\n");
    const cm = await c.api.post(`/api/projects/${p.id}/git/commit`, { message: "feat(judge): prompts" });
    c.eq("the commit succeeds", cm.json?.ok, true);
    const calls = inRepo(c.daemon.gitShim.calls(), repo);
    const kinds = new Set(calls.map((x) => x.sub));
    c.check("(setup) the shim saw a branch create, a checkout and a commit in that repo", kinds.has("branch") && (kinds.has("checkout") || kinds.has("switch")) && kinds.has("commit"), JSON.stringify(calls.map((x) => x.sub)));
    c.eq("every git call in that repo during the writes ran with GIT_TERMINAL_PROMPT=0", calls.filter((x) => x.prompt !== "0").map((x) => [x.sub, x.prompt]), []);
  }),

  own("worker-merge-maps-a-multi-type-legacy-bracket-to-its-first-type", "a card titled [Bug/Docs] tidy is reviewed and landed as fix: tidy", ["worker_merge (title coercion)", "Conventional Commits safety net"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "[Bug/Docs] tidy" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "a.txt", "a\n", "wip stuff");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("the review's subject takes the first listed type", [review.rawTitle, review.commitSubject, review.coerced], ["[Bug/Docs] tidy", "fix: tidy", true]);
    await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id });
    c.eq("the landed commit carries it", git(c.knownPaths.repo, "log", "--format=%s", "-1"), "fix: tidy");
  }),

  own("worker-merge-body-lists-at-most-twenty-of-twenty-five-worker-commits", "a 25-commit worker branch lands with a squash body of exactly 20 bullet subjects, the oldest 20, and a visible omission line for the other five", ["worker_merge_confirm (squash body)"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): many commits" });
    await c.idle(w.id);
    for (let i = 1; i <= 25; i++) c.commitIn(w.worktreePath, `f${i}.txt`, `${i}\n`, `feat(judge): step ${String(i).padStart(2, "0")}`);
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    await mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const confirm = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
    c.eq("the landing merges", confirm.merged, true);
    const body = git(c.knownPaths.repo, "log", "-1", "--format=%b");
    const bullets = body.split("\n").filter((l) => l.startsWith("- feat(judge): step "));
    c.eq("exactly twenty bullets, the oldest twenty in order", bullets, Array.from({ length: 20 }, (_, i) => `- feat(judge): step ${String(i + 1).padStart(2, "0")}`));
    c.check("the other five are announced, not dropped silently", /\b5\b/.test(body.split("\n").filter((l) => !l.startsWith("- feat(judge): step ") && !/^Loom-/.test(l)).join("\n")), body);
  }),

  own("vault-write-refuses-a-sibling-directory-sharing-the-vault-name-prefix", "vault_write with a path that climbs to a sibling directory whose name starts with the vault's own is refused as a traversal while the vault does not exist yet, and writes nothing there", ["vault_write"], async (c) => {
    const L = await lead(c);
    const parent = tempDir("ljv-");
    c._cleanup.push(parent);
    const vault = path.join(parent, "vault");
    const sibling = `${vault}-sibling`;
    const proj = await L.call("project_create", { name: c.uniq("vault-sib"), repoPath: c.makeRepo(), vaultPath: vault });
    fs.rmSync(vault, { recursive: true, force: true });
    c.check("(setup) the project carries the vault path and the vault is not on disk (the root's own existence is what lets the ancestor check run)", proj?.id && !fs.existsSync(vault) && !fs.existsSync(sibling), JSON.stringify(proj).slice(0, 200));
    // A ".." segment is refused earlier (a trailing dot), so the prefix test is reached only by a path with no such segment: the sibling spelled as an
    // absolute path, which on win32 is drive-relative (no drive letter or colon, both refused too) and resolves onto the vault's own drive.
    const absolute = (p) => p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");
    for (const rel of [`${absolute(sibling)}/x.md`, `${absolute(sibling)}/deep/x.md`]) {
      const r = await L.call("vault_write", { projectId: proj.id, path: rel, content: "escaped" });
      c.eq(`the sibling as an absolute path (${rel.endsWith("/deep/x.md") ? "nested" : "direct"}) is refused by the prefix test as a traversal`, [r.ok, r.reason], [false, "traversal"]);
    }
    const dots = await L.call("vault_write", { projectId: proj.id, path: "../vault-sibling/x.md", content: "escaped" });
    c.eq("(control) the .. spelling is refused as a traversal too, by the trailing-dot segment rule and not the prefix test", [dots.ok, dots.reason], [false, "traversal"]);
    c.eq("nothing was written to the sibling", fs.existsSync(sibling), false);
    // "" reaches the root-itself line and "." is refused by the trailing-dot segment rule before it; the root-itself mutant (i36) is equivalent either way.
    for (const rel of ["", "."]) {
      const r = await L.call("vault_write", { projectId: proj.id, path: rel, content: "root" });
      c.eq(`path ${JSON.stringify(rel)} is refused as a traversal`, [r.ok, r.reason], [false, "traversal"]);
    }
    c.eq("none of the refusals created the vault or anything under it", [fs.existsSync(vault), fs.existsSync(sibling)], [false, false]);
    c.eq("(control) a path inside the vault is written", [(await L.call("vault_write", { projectId: proj.id, path: "in/x.md", content: "ok" })).ok, fs.readFileSync(path.join(vault, "in", "x.md"), "utf8")], [true, "ok"]);
  }),

  S("mcp-tasks-get-spill-boundary-is-the-inline-budget-itself", "tasks_get on a card whose title, blank line and body total exactly 48000 characters stays inline and one character more answers bodyFile", ["tasks_get"], async (c) => {
    const p = await c.project(c.uniq("edge"));
    const sess = await c.session((await c.agent(p.id)).id);
    const T = c.mcp(sess);
    await T.init();
    const title = "Edge Card";
    const make = async (extra) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "a".repeat(BUDGET - title.length - 2 + extra) })).json;
    const exact = await make(0);
    const over = await make(1);
    const got = async (id) => (await T.call("tasks_get", { id })).data;
    const a = await got(exact.id);
    c.eq("exactly the budget stays inline with no pointer", [a.body?.length, a.bodyFile, a.bodyChars], [BUDGET - title.length - 2, undefined, undefined]);
    const b = await got(over.id);
    c.eq("one character over is spilled", [b.body, typeof b.bodyFile, b.bodyChars], [undefined, "string", BUDGET + 1]);
  }),

  own("platform-project-task-get-batch-spill-names-its-row-count", "project_task_get over three cards whose rows together pass the inline budget answers a pointer with resultsFile, resultsChars and resultsCount 3, the file holding three rows", ["project_task_get"], async (c) => {
    const L = await lead(c);
    const proj = await L.call("project_create", { name: c.uniq("batch"), repoPath: c.makeRepo() });
    const ids = [];
    for (const n of ["a", "b", "c"]) ids.push((await c.api.post(`/api/projects/${proj.id}/tasks`, { title: `feat(judge): card ${n}`, body: n.repeat(20000) })).json.id);
    const r = await L.call("project_task_get", { projectId: proj.id, taskIds: ids });
    c.eq("the answer is a spill pointer", [typeof r.resultsFile, typeof r.resultsChars, Array.isArray(r)], ["string", "number", false]);
    c.eq("it names the row count", r.resultsCount, 3);
    c.eq("the file holds one row per card", fs.readFileSync(r.resultsFile, "utf8").split("\n").filter(Boolean).length, 3);
  }),
];
