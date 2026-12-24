// Real-git fixture for the landing tests: a canonical checkout on `main`, a worker branch `loom/x`, and one
// landing through the real solo (`mergeBranch`) or batch (`runBatchedMerge`) entry point.
// Dynamic-import it after useOwnLoomHome().
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { mergeBranch } from "../dist/git/worktrees.js";
import { runBatchedMerge } from "../dist/git/batch-merge.js";

requireHermeticEnv();

// The host's own git config must not steer a case; every case sets what it is about in the repo.
const home = mkdtempManaged("cl-home-");
fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n name = t\n email = t@example.invalid\n[core]\n autocrlf = false\n");
Object.assign(process.env, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") });

export const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
/** A file's text, `<dir>` or `<none>`. */
export const read = (dir, rel) => {
  try { return fs.lstatSync(path.join(dir, rel)).isDirectory() ? "<dir>" : fs.readFileSync(path.join(dir, rel), "utf8"); } catch { return "<none>"; }
};
export const lines = (edit = {}) => Array.from({ length: 10 }, (_, i) => edit[i + 1] ?? `line${i + 1}`).join("\n") + "\n";
export const ignore = (main, pattern) => fs.appendFileSync(path.join(main, ".git", "info", "exclude"), `${pattern}\n`);
export const junction = (link, target) => fs.symlinkSync(target, link, "junction");
export const config = (...pairs) => (main) => { for (let i = 0; i < pairs.length; i += 2) g(main, "config", pairs[i], pairs[i + 1]); };
/** A repository hook (git runs it through sh on every OS). */
export const hook = (main, name, script) => fs.writeFileSync(path.join(main, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

/**
 * The trusted root a stand-in git passes `canonicalGit` for a call at `p`: the landed repository, except for
 * the second preview's own throwaway repository (`loom-rules-*`), which production trusts as itself. Pinning
 * `main` there gets the preview refused, and a refused preview refuses the landing.
 */
export const trustedFor = (p, main) => (path.basename(p).startsWith("loom-rules-") ? p : main);

/**
 * `base` = extra files of the first commit; `branch` = what the worker commits (default: a new `local.env`
 * and line 2 of `a.txt`); `mainMoves` = a commit on main after the branch was cut.
 */
export function makeRepo(c = {}) {
  const dir = mkdtempManaged("cl-");
  const main = path.join(dir, "main");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(main);
  fs.mkdirSync(outside);
  g(main, "init", "-q", "-b", "main", ...(c.format ? [`--object-format=${c.format}`] : []));
  put(main, "a.txt", lines());
  put(main, "b.txt", "base\n");
  for (const [p, t] of Object.entries(c.base ?? {})) put(main, p, t);
  g(main, "add", "-A"); g(main, "commit", "-qm", "chore: base");
  g(main, "checkout", "-qb", "loom/x");
  if (c.branch) c.branch(main); else { put(main, "local.env", "WORKER\n"); put(main, "a.txt", lines({ 2: "branch2" })); }
  g(main, "add", "-A", "-f"); g(main, "commit", "-qm", "feat: x");
  g(main, "checkout", "-q", "main");
  if (c.mainMoves) { c.mainMoves(main); g(main, "add", "-A"); g(main, "commit", "-qm", "chore: main moves"); }
  return { dir, main, outside, base: g(main, "rev-parse", "HEAD") };
}

/**
 * Set the case up and land it. `owner(main, outside)` runs just before the landing, after the batch worktree
 * was cut. `landed` is true only when the branch is reported landed; `why` is the refusal text.
 */
export async function land(mode, c = {}, repo = makeRepo(c)) {
  const { dir, main, outside, base } = repo;
  let wt;
  if (mode === "batch") {
    wt = path.join(dir, "wt");
    if (!fs.existsSync(wt)) g(main, "worktree", "add", "-q", "-b", "loom/batch", wt, base);
  }
  c.owner?.(main, outside);
  const deps = c.deps ?? {};
  let r;
  try {
    r = mode === "solo"
      ? await mergeBranch(main, "loom/x", c.title ?? "feat: x", deps)
      : await runBatchedMerge(main, wt, base, [{ workerSessionId: "w", taskId: null, branch: "loom/x", cutBaseSha: null }],
        async () => ({ passed: true }), c.pinned === false ? deps : { ...deps, expectedBaseBranch: "main" });
  } catch (e) { r = { ok: false, threw: e.message }; }
  const dropped = r.dropped?.[0];
  return {
    ...repo, result: r,
    ok: r.ok === true,
    conflict: !!(r.conflict || dropped?.conflict),
    why: r.threw ?? r.reason ?? dropped?.reason ?? "",
  };
}

/** The canonical checkout as it stands. */
export function state({ main, base }) {
  return {
    commits: Number(g(main, "rev-list", "--count", `${base}..main`)),
    merges: Number(g(main, "rev-list", "--count", "--merges", `${base}..main`)),
    landed: g(main, "diff", "--name-only", base, "main").split("\n").filter(Boolean).sort().join(","),
    staged: g(main, "diff", "--cached", "--name-only"),
    status: g(main, "status", "--porcelain"),
  };
}

/** Run `jobs` (async thunks) a few at a time. */
export async function pool(jobs, size = 4) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < jobs.length) await jobs[next++](); }));
}
