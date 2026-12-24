// Card 6e50f704 — the 0-ahead re-cut (`reset --hard`) never destroys what it would not name: untracked and ignored
// files, nested repos and submodule clones block it. Real git through createWorktree's reuse path, asserting bytes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rcw-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, head, hasMain, advanceMain, setup, reuse, nestedRepo, seedSubmodule, replaceSubmoduleWithFile } = f;
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
/** The kickoff a respawn would compose from createWorktree's result `r`. */
const promptFor = (s, r) => composeWorkerStartupPrompt(undefined, "task", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase, undefined, undefined, r.discardedOnRecut, undefined, r.inProgress, r.recutBlocked);

const blocked = (s, r, before, label, why) => {
  check(`(${label}) not re-cut: HEAD unmoved, cut base not advanced`, head(s.wt) === before && r.cutBaseAdvanced === false);
  check(`(${label}) the result says why: ${why}`, why.test(r.staleBase?.notForwarded?.why ?? ""));
};
const fresh = (opts = {}) => setup({ ...opts, ahead: false });

// Control: a clean 0-ahead branch is re-cut; an unrelated ignored file survives; tracked edits are still discarded and named.
{
  const s = await fresh();
  ignore(s, "keep.env"); put(s.wt, "keep.env", "KEEP\n"); put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const r = await reuse(s);
  check("(control) re-cut onto main", hasMain(s) && r.cutBaseAdvanced === true && read(s.wt, "b.txt") === "MAIN-b\n");
  check("(control) a tracked edit is discarded and named", read(s.wt, "a.txt") === "base-a\n" && /a\.txt/.test(r.discardedOnRecut?.statusSummary ?? ""));
  check("(control) an unrelated ignored file survives", read(s.wt, "keep.env") === "KEEP\n");
}
for (const [label, excluded] of [["ignored", true], ["untracked", false]]) {
  const s = await fresh();
  if (excluded) ignore(s, "local.env");
  put(s.wt, "local.env", "MINE\n"); put(s.wt, "a.txt", "EDIT\n");
  commit(s.repo, "local.env", "from-main\n");
  const before = head(s.wt);
  const r = await reuse(s);
  check(`(${label}) the file survives, and so does the tracked edit`, read(s.wt, "local.env") === "MINE\n" && read(s.wt, "a.txt") === "EDIT\n");
  blocked(s, r, before, label, /`local\.env`/);
}
{
  const s = await fresh();
  ignore(s, "vendor"); nestedRepo(s, "vendor"); commit(s.repo, "vendor", "a file\n");
  const before = head(s.wt);
  const r = await reuse(s);
  check("(clone) the embedded clone survives", read(s.wt, "vendor/v.txt") === "LOCAL-ONLY\n");
  blocked(s, r, before, "clone", /\(nested-repo\): `vendor`/);
}
{
  const s = await fresh({ seed: seedSubmodule });
  git(s.wt, `clone -q "${path.join(s.repo, "sub").replace(/\\/g, "/")}" sub`);
  const sub = path.join(s.wt, "sub");
  git(sub, "checkout -qb unpushed"); git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); commit(sub, "u.txt", "U\n"); git(sub, "checkout -q main");
  replaceSubmoduleWithFile(s);
  const before = head(s.wt);
  const r = await reuse(s);
  check("(submodule) the clone and its unpushed branch survive", tryGit(sub, "log --format=%s -1 unpushed") === "c");
  blocked(s, r, before, "submodule", /\(nested-repo\): `sub`/);
}
// assume-unchanged on a path main changed: `reset --hard` refused, which used to fail the spawn.
{
  const s = await fresh();
  git(s.wt, "update-index --assume-unchanged b.txt"); put(s.wt, "b.txt", "HIDDEN\n"); advanceMain(s);
  const before = head(s.wt);
  let r; let threw = null;
  try { r = await reuse(s); } catch (e) { threw = e; }
  check("(assume) the spawn does not throw, and the edit survives", threw === null && read(s.wt, "b.txt") === "HIDDEN\n");
  if (r) blocked(s, r, before, "assume", /assume-unchanged.*`b\.txt`/);
}
{
  const s = await fresh();
  git(s.wt, "update-index --assume-unchanged a.txt"); put(s.wt, "a.txt", "HIDDEN\n"); advanceMain(s);
  const before = head(s.wt);
  const r = await reuse(s);
  check("(assume elsewhere) an edit on a path main did not change survives too", read(s.wt, "a.txt") === "HIDDEN\n");
  blocked(s, r, before, "assume elsewhere", /assume-unchanged.*`a\.txt`/);
}
// Not behind main: a 0-ahead branch is still reset (tracked edits are discarded), so a hidden edit blocks it too.
{
  const s = await fresh();
  put(s.wt, "b.txt", "EDIT\n");
  await reuse(s);
  check("(not behind, control) the reset does run: a plain tracked edit is discarded", read(s.wt, "b.txt") === "base-b\n");
  git(s.wt, "update-index --assume-unchanged a.txt"); put(s.wt, "a.txt", "HIDDEN\n");
  const r = await reuse(s);
  check("(not behind) the hidden edit survives", read(s.wt, "a.txt") === "HIDDEN\n" && r.cutBaseAdvanced === false);
}
// Loom's own AGENTS.md (marked) may be overwritten; anyone else's blocks.
{
  const { CODEX_DOCTRINE_BEGIN } = await import("../dist/pty/codex-doctrine.js");
  const s = await fresh();
  put(s.wt, "AGENTS.md", `${CODEX_DOCTRINE_BEGIN}\ndoctrine\n`); commit(s.repo, "AGENTS.md", "repo's own\n");
  const r = await reuse(s);
  check("(loom AGENTS.md) does not block the re-cut", r.cutBaseAdvanced === true && read(s.wt, "AGENTS.md") === "repo's own\n");
  const t = await fresh();
  put(t.wt, "AGENTS.md", "worker's own\n"); commit(t.repo, "AGENTS.md", "repo's own\n");
  const before = head(t.wt);
  const r2 = await reuse(t);
  check("(worker AGENTS.md) survives", read(t.wt, "AGENTS.md") === "worker's own\n");
  blocked(t, r2, before, "worker AGENTS.md", /`AGENTS\.md`/);
}

// `reset --hard` also restores every tracked path the worker changed or removed, whether or not main moved.
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? r.recutBlocked?.why ?? "";
for (const moved of [false, true]) {
  const label = moved ? "main moved" : "main unmoved";
  {
    const s = await fresh({ seed: (repo) => commit(repo, "vendor", "tracked\n") });
    ignore(s, "*.env");
    fs.rmSync(path.join(s.wt, "vendor"));
    put(s.wt, "vendor/untracked.txt", "UNTRACKED\n"); put(s.wt, "vendor/secret.env", "SECRET\n"); nestedRepo(s, "vendor/inner");
    if (moved) advanceMain(s);
    const before = head(s.wt);
    const r = await reuse(s);
    check(`(file became folder, ${label}) untracked, ignored and nested content survive`,
      read(s.wt, "vendor/untracked.txt") === "UNTRACKED\n" && read(s.wt, "vendor/secret.env") === "SECRET\n" && read(s.wt, "vendor/inner/v.txt") === "LOCAL-ONLY\n");
    check(`(file became folder, ${label}) not reset, and the result says why`, head(s.wt) === before && r.cutBaseAdvanced === false && /\(nested-repo\): `vendor`/.test(whyOf(r)));
  }
  {
    const s = await fresh({ seed: (repo) => commit(repo, "vendor", "tracked\n") });
    ignore(s, "vendor"); git(s.wt, "rm -q --cached vendor"); put(s.wt, "vendor", "LOCAL EDIT\n");
    if (moved) advanceMain(s);
    const r = await reuse(s);
    check(`(untracked and ignored by hand, ${label}) the local edit survives`, read(s.wt, "vendor") === "LOCAL EDIT\n");
    check(`(untracked and ignored by hand, ${label}) the result names it`, r.cutBaseAdvanced === false && /\(ignored-file\): `vendor`/.test(whyOf(r)));
    if (!moved) check("(not behind) the worker's kickoff says the worktree was not reset", /did not reset this worktree/.test(promptFor(s, r)) && /`vendor`/.test(promptFor(s, r)));
  }
}
// The status that names what the reset discards fails (killed, timed out): no reset. Only that one call is failed.
{
  const { canonicalGit } = await import("../dist/git/bounded.js");
  const CAPTURE = "-c core.quotePath=false status --porcelain -z";
  for (const [label, fail, moved] of [["capture works", false, true], ["capture fails, main moved", true, true], ["capture fails, main unmoved", true, false]]) {
    const s = await fresh();
    put(s.wt, "a.txt", "EDIT\n");
    if (moved) advanceMain(s);
    const before = head(s.wt);
    let calls = 0;
    const gitFactory = (p, ms) => {
      const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
      return { raw: (a) => (a.join(" ") === CAPTURE && ++calls === 1 && fail ? Promise.reject(new Error("simulated status timeout")) : real.raw(a)) };
    };
    const r = await f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory });
    check(`(${label}) the capture call was made`, calls >= 1);
    if (!fail) {
      check(`(${label}) the edit is discarded and named`, read(s.wt, "a.txt") === "base-a\n" && /a\.txt/.test(r.discardedOnRecut?.statusSummary ?? "") && r.cutBaseAdvanced === true);
      continue;
    }
    check(`(${label}) the tracked edit survives byte for byte`, read(s.wt, "a.txt") === "EDIT\n");
    check(`(${label}) not re-cut, nothing reported as discarded`, head(s.wt) === before && r.cutBaseAdvanced === false && r.discardedOnRecut === undefined);
    check(`(${label}) the result names the cause`, /could not be read: simulated status timeout/.test(whyOf(r)));
    check(`(${label}) the kickoff names it too`, /could not be read: simulated status timeout/.test(promptFor(s, r)));
  }
}
// Git config must not make the reset reach into a submodule.
{
  const s = await fresh({ seed: (repo) => {
    const sub = path.join(repo, ".git", "sub-src");
    fs.mkdirSync(sub);
    git(sub, "init -qb main"); git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); git(sub, "config core.autocrlf false");
    commit(sub, "s.txt", "sub\n", "s");
    git(repo, `-c protocol.file.allow=always submodule add -q "${sub.replace(/\\/g, "/")}" sm`);
    git(repo, "commit -qm sm");
  } });
  git(s.wt, "-c protocol.file.allow=always submodule update --init -q");
  git(s.repo, "config submodule.recurse true");
  put(s.wt, "sm/s.txt", "SUB EDIT\n"); advanceMain(s);
  await reuse(s);
  check("(submodule.recurse) an edit inside a submodule survives the re-cut", read(s.wt, "sm/s.txt") === "SUB EDIT\n" && hasMain(s));
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
