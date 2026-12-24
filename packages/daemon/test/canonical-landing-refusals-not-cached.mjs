import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — a refusal about the owner's checkout or the branch's signature is never cached: each
// can be resolved with the branch tip unmoved, and the next confirm must then really land.
//
// Real git through SessionService.confirmWorkerMergeTracked (only the gate command is stubbed), no claude.
// Run: build the daemon, then node test/canonical-landing-refusals-not-cached.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clr-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { createWorktree } = await import("../dist/git/worktrees.js");

// The host's own git config must not steer a case.
const home = mkdtempManaged("clr-git-");
fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n name = t\n email = t@example.invalid\n[core]\n autocrlf = false\n");
Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") });

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 600)}`); } };
const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const now = new Date().toISOString();
const ptyStub = { stop() {}, isAlive() { return false; }, enqueueStdin() { return { delivered: true }; }, getPid() { return undefined; } };

async function setup(tag, opts = {}) {
  const db = new Db();
  const ids = { project: `clr-p-${tag}`, manager: `clr-m-${tag}`, worker: `clr-w-${tag}`, task: `clr-t-${tag}` };
  const repo = mkdtempManaged(`clr-${tag}-`);
  g(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "# clr\n");
  g(repo, "add", "-A"); g(repo, "commit", "-qm", "chore: init");
  db.insertProject({ id: ids.project, name: tag, repoPath: repo, vaultPath: repo, config: { orchestration: { gateCommand: "pnpm gate" } }, createdAt: now, archivedAt: null });
  const session = (id, role, cwd, extra) => {
    db.insertAgent({ id: `agent-${id}`, projectId: ids.project, name: "t", startupPrompt: "", position: 0 });
    db.insertSession({ id, projectId: ids.project, agentId: `agent-${id}`, engineSessionId: null, title: null, cwd, processState: role === "manager" ? "live" : "exited", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, ...extra });
  };
  session(ids.manager, "manager", repo, {});
  db.insertTask({ id: ids.task, projectId: ids.project, title: "feat: clr", body: "", columnKey: "in_progress", position: 1, createdAt: now, updatedAt: now });
  const { worktreePath, branch } = await createWorktree(repo, ids.project, ids.task);
  fs.writeFileSync(path.join(worktreePath, "feature.txt"), "work\n");
  if (opts.editsReadme) fs.writeFileSync(path.join(worktreePath, "README.md"), "# branch\n");
  g(worktreePath, "add", "-A"); g(worktreePath, "commit", "-qm", "feat: clr");
  session(ids.worker, "worker", worktreePath, { parentSessionId: ids.manager, taskId: ids.task, worktreePath, branch });
  const workers = [ids.worker];
  if (opts.second) {
    db.insertTask({ id: `${ids.task}-2`, projectId: ids.project, title: "feat: clr two", body: "", columnKey: "in_progress", position: 2, createdAt: now, updatedAt: now });
    const two = await createWorktree(repo, ids.project, `${ids.task}-2`);
    fs.writeFileSync(path.join(two.worktreePath, "other.txt"), "work two\n");
    g(two.worktreePath, "add", "-A"); g(two.worktreePath, "commit", "-qm", "feat: clr two");
    session(`${ids.worker}-2`, "worker", two.worktreePath, { parentSessionId: ids.manager, taskId: `${ids.task}-2`, worktreePath: two.worktreePath, branch: two.branch });
    workers.push(`${ids.worker}-2`);
  }
  let gates = 0;
  const sessions = new SessionService(db, ptyStub, new OrchestrationControl(), { syncAttachBudgetMs: 120_000, runGate: async () => {
    if (gates++ === 0) opts.duringFirstGate?.(repo);
    return { passed: true, steps: [] };
  } });
  return { repo, db, sessions, manager: ids.manager, batch: () => sessions.mergeBatchTracked(ids.manager, workers), confirm: () => sessions.confirmWorkerMergeTracked(ids.manager, ids.worker) };
}

const commits = (repo) => Number(g(repo, "rev-list", "--count", "main"));
/** A refusal about the main checkout's content: it asks the owner and names no step that destroys or lands. */
const asksTheOwner = (first) => new RegExp(`^(?![\\s\\S]*(move or remove|commit or discard|commit\\/discard|commit your changes|stash them))[\\s\\S]*${first}[\\s\\S]*Ask the owner what becomes of it`);
const restoreReadme = (repo) => g(repo, "checkout", "-q", "--", "README.md");
const dirtyReadme = (repo) => fs.writeFileSync(path.join(repo, "README.md"), "# OWNER\n");
const CASES = {
  "an unstaged edit at a changed path": {
    setup: { editsReadme: true }, cause: dirtyReadme, fix: restoreReadme, says: asksTheOwner("CANONICAL CHECKOUT DIRTY"),
  },
  // After the admission preflights have passed: the squash itself runs into it.
  "an unstaged edit that appears during the gate": {
    setup: { editsReadme: true, duringFirstGate: dirtyReadme }, cause: () => {}, fix: restoreReadme, says: asksTheOwner("in the way of a path"),
  },
  "an untracked file of the owner's at an added path": {
    cause: (repo) => fs.writeFileSync(path.join(repo, "feature.txt"), "OWNER\n"),
    fix: (repo) => fs.rmSync(path.join(repo, "feature.txt")),
    says: /^(?![\s\S]*(move or remove|commit or discard|commit\/discard))[\s\S]*Ask the owner what becomes of it/,
  },
  "signature refused": {
    cause: (repo) => g(repo, "config", "merge.verifySignatures", "true"),
    fix: (repo) => g(repo, "config", "--unset", "merge.verifySignatures"),
    says: /A rebase changes nothing by itself/,
  },
  "the owner's file in the way": {
    cause: (repo) => { fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "feature.txt\n"); fs.writeFileSync(path.join(repo, "feature.txt"), "OWNER\n"); },
    fix: (repo) => fs.rmSync(path.join(repo, "feature.txt")),
    says: /Do not move or remove anything in the canonical checkout yourself/,
  },
  "the squash is not the preview": {
    cause: (repo) => fs.writeFileSync(path.join(repo, ".git", "hooks", "post-merge"), "#!/bin/sh\necho HOOKED > extra.txt\ngit add extra.txt\n", { mode: 0o755 }),
    fix: (repo) => { fs.rmSync(path.join(repo, ".git", "hooks", "post-merge")); g(repo, "reset", "-q", "--hard"); },
    says: /preview said this merge would produce/,
    residue: true, // the hook's staged file is left there
  },
};

for (const [name, c] of Object.entries(CASES)) {
  try {
    const t = await setup(name.replace(/[^a-z]+/g, "-"), c.setup);
    c.cause(t.repo);
    const first = await t.confirm();
    check(`${name}: refused, nothing committed, with its own text`,
      first.ok && first.value.merged === false && commits(t.repo) === 1 && c.says.test(first.value.detailText ?? first.value.reason ?? ""), first.value ?? first);
    if (c.residue) check(`${name}: the result says residue is possible`, first.value?.residuePossible === true, first.value);
    c.fix(t.repo);
    const second = await t.confirm();
    check(`${name}: once resolved, the same tip lands (the refusal was not cached)`,
      second.ok && second.value.merged === true && second.cacheHit === undefined && commits(t.repo) === 2, second.value ?? second);
  } catch (e) { check(`${name} (ran)`, false, e.stack); }
}

// A batch whose fast-forward left something behind starts no solo landing; one that left nothing still does.
for (const [what, save] of [["with a leftover", "echo OWNER SAVED > feature.txt; "], ["without a leftover", ""]]) {
  try {
    const t = await setup(`batch-${save ? "left" : "clean"}`, { second: true });
    const head = g(t.repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(t.repo, ".git", "hooks", "reference-transaction"), `#!/bin/sh\n[ "$1" = prepared ] && grep -q ' refs/heads/main$' && { ${save}exit 1; }\nexit 0\n`, { mode: 0o755 });
    const r = await t.batch();
    const value = r.value ?? {};
    const fallback = value.fallback ?? [];
    check(`batch ${what}: nothing landed (control: the fast-forward was what failed)`, r.settled === true && value.ok === false && /fast-forward failed/.test(value.reason ?? "") && g(t.repo, "rev-parse", "HEAD") === head, value);
    if (save) {
      check(`batch ${what}: every candidate is reported and none is started, with the file and the owner named`,
        value.residuePossible === true && fallback.length === 2 && fallback.every((f) => f.started === false && /feature\.txt/.test(f.reason) && /tell the owner/i.test(f.reason)), value);
      check(`batch ${what}: the checkout stays as the refusal left it`, fs.readFileSync(path.join(t.repo, "feature.txt"), "utf8") === "OWNER SAVED\n" && g(t.repo, "rev-parse", "HEAD") === head, value);
    } else {
      check(`batch ${what}: the per-branch fallback still starts`, !value.residuePossible && fallback.length === 2 && fallback.every((f) => f.started !== false), value);
    }
  } catch (e) { check(`batch ${what} (ran)`, false, e.stack); }
}

// A manager's cancel while the landing is writing: a running merge is not cancellable, and it completes.
try {
  const t = await setup("cancel");
  const started = path.join(t.repo, ".git", "landing-started");
  const release = path.join(t.repo, ".git", "landing-release");
  // Bounded on its own, so that a failing row cannot leave the hook waiting for ever.
  fs.writeFileSync(path.join(t.repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\n: > .git/landing-started\nn=0\nwhile [ ! -e .git/landing-release ] && [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done\n", { mode: 0o755 });
  const landing = t.confirm();
  for (let i = 0; i < 1200 && !fs.existsSync(started); i++) await new Promise((r) => setTimeout(r, 100));
  const opId = t.db.listEvents(t.manager).find((e) => e.kind === "merge_landing_started")?.detail?.opId;
  const cancel = opId ? await t.sessions.cancelGateOp(t.manager, opId, { scope: { kind: "project" } }) : undefined;
  fs.writeFileSync(release, "");
  const done = await landing;
  check("(control) the cancel was made while the commit was running", fs.existsSync(started) && !!opId, { opId });
  check("a manager's cancel mid-landing cancels nothing, and the landing completes",
    cancel?.outcome !== "cancelled" && done.ok && done.value.merged === true && commits(t.repo) === 2 && g(t.repo, "status", "--porcelain") === "", { cancel, done: done.value ?? done });
} catch (e) { check("cancel mid-landing (ran)", false, e.stack); }

// A save during a failing commit hook is moved aside: the refusal says so, and never that the checkout is
// untouched or that a rebase would help.
try {
  const t = await setup("owner-save");
  fs.writeFileSync(path.join(t.repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho OWNER SAVED > feature.txt\nsleep 1\nexit 1\n", { mode: 0o755 });
  const r = await t.confirm();
  const text = r.value?.detailText ?? "";
  check("a save during the hook: flagged, with the file, the folder and the owner named",
    r.ok && r.value.merged === false && r.value.residuePossible === true && /may be the owner's was moved aside: `feature\.txt`[^.]*loom-undone\/u-/.test(text) && /Tell the owner/.test(text), r.value ?? r);
  check("a save during the hook: never \"untouched\", never \"Re-task a rebase\"", text !== "" && !/untouched|Re-task a rebase/.test(text), { text });
} catch (e) { check("save during the hook (ran)", false, e.stack); }

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
