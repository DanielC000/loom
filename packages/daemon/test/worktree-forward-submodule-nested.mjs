// Card 6e50f704 — a submodule inside a submodule, a submodule folder main removed, and the other texts that could
// move or remove a repository: nothing is offered that could lose a commit. Real git.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwsn-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, commit, head, advanceMain, register, service, confirm } = f;
const s0 = await import("./_submodule-fixture.mjs");
const { slash, ALLOW, who, identity, sourceRepo, withSubmodules, bumpOnMain, recordedOnMain, forward, report, blocked, GATE, stopped } = s0;
const { worktreeHoldsModuleData } = await import("../dist/git/worktrees.js");

/** `sm` holds `in` (and, with 2 levels, `in` holds `deep`), recorded on main and checked out in the worktree. */
async function nested(levels) {
  const sources = Array.from({ length: levels }, () => sourceRepo());
  if (levels === 2) { git(sources[0], `${ALLOW} submodule add -q "${slash(sources[1])}" deep`); git(sources[0], "commit -qm deep"); }
  const s = await withSubmodules();
  git(s.sources.sm, `${ALLOW} submodule add -q "${slash(sources[0])}" in`); git(s.sources.sm, "commit -qm in");
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main"); git(s.wt, `-c core.autocrlf=false ${ALLOW} submodule update --init --recursive -q`);
  who(path.join(s.sm, "in"));
  return { ...s, chain: sources };
}

for (const levels of [1, 2]) {
  const tag = levels === 1 ? "nested" : "two levels";
  const s = await nested(levels);
  // The innermost one is checked out somewhere else than recorded.
  const deepest = levels === 1 ? path.join(s.sm, "in") : path.join(s.sm, "in", "deep");
  who(deepest);
  commit(deepest, "inner-mine.txt", "mine\n");
  advanceMain(s);
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check(`(${tag}) a changed inner submodule: stop, no command, named`, stopped(r) && /a submodule inside it is changed/.test(r) && /changed inside: `in`/.test(r));
  check(`(${tag}) blocked is accepted`, (await blocked(sessions, ids)).refused !== true);
  const c = await confirm(sessions, ids);
  check(`(${tag}) the confirm keeps refusing`, c.merged === false && /Leave these paths/.test(c.detailText));
  // main does not write at `sm`, so a forward goes ahead and leaves what is inside alone.
  const inner = head(deepest);
  const fw = await forward(s);
  check(`(${tag}) the forward leaves the inner commit checked out`, fw.ok === true && head(deepest) === inner);
}

// Ordinary files changed inside a submodule that also holds an unchanged one: the commands, followed to the landing.
{
  const s = await nested(1);
  put(s.sm, "s.txt", "EDIT\n");
  advanceMain(s);
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check("(ordinary files beside an inner one) commit there by name", /changed files inside: `sm`/.test(r) && !/Leave these paths/.test(r));
  git(s.sm, "add -- s.txt"); git(s.sm, "commit -qm mine");
  const mine = head(s.sm);
  git(s.wt, "add -- sm"); git(s.wt, "commit -qm mine -- sm");
  const done = await confirm(sessions, ids);
  check(`(followed) main has its own change AND the worker's commit: ${done.reason ?? ""}`, done.merged === true && recordedOnMain(s) === mine && f.read(s.repo, "b.txt") === "MAIN-b\n");
}

// main removed a submodule that holds an inner one, both with commits found nowhere else.
{
  const s = await nested(1);
  commit(s.sm, "mine.txt", "mine\n");
  const mine = head(s.sm);
  commit(path.join(s.sm, "in"), "inner-mine.txt", "mine\n");
  const innerMine = head(path.join(s.sm, "in"));
  git(s.repo, "rm -q -f sm"); git(s.repo, "commit -qm remove");
  git(s.wt, "merge -q --no-edit main");
  const sessions = service();
  const ids = register(s, GATE);
  const r = (await report(sessions, ids)).error;
  check("(removed) stop, no command, says what moving would lose", stopped(r) && /moving the folder or removing the worktree loses them/.test(r));
  check("(removed) blocked is accepted", (await blocked(sessions, ids)).refused !== true);
  const c = await confirm(sessions, ids);
  check("(removed) the confirm keeps refusing", c.merged === false);
  check("(removed) both commits are still there", tryGit(s.sm, `cat-file -t ${mine}`) === "commit" && tryGit(path.join(s.sm, "in"), `cat-file -t ${innerMine}`) === "commit");
}

// A repository with its own `.git` directory: still no command, and nothing is said about lost commits.
{
  const s = await withSubmodules();
  const own = path.join(s.wt, "scratch");
  fs.mkdirSync(own);
  git(own, "init -qb main"); identity(own); commit(own, "x.txt", "x\n");
  const r = (await report(service(), register(s, GATE))).error;
  check("(own .git directory) stop, no command", stopped(r) && /`scratch`: a repository that HEAD does not record/.test(r) && !/exist only in this worktree/.test(r));
}
// A submodule whose git data is gone is listed file by file: it is still found.
{
  const s = await withSubmodules();
  git(s.repo, "rm -q -f sm"); git(s.repo, "commit -qm remove");
  git(s.wt, "merge -q --no-edit main");
  fs.rmSync(path.join(s.sm, ".git"), { force: true });
  put(s.sm, ".git", "gitdir: ../gone\n");
  const r = (await report(service(), register(s, GATE))).error;
  check("(git data gone) stop, no command", stopped(r) && /`sm`/.test(r));
}

// The other texts that move or remove a repository folder.
{
  const s = await withSubmodules();
  git(s.repo, "rm -q -f sm"); commit(s.repo, "sm", "now a file\n");
  const r = await forward(s);
  check(`(in the way) a repository with a .git file is not to be moved: ${r.blocked?.cause}`,
    r.blocked?.cause === "in-the-way" && /Do not move or remove a nested repository whose `\.git` is a file/.test(r.reason) && !/bundle/.test(r.reason));
  check("(retained worktree) holds a submodule's git data", worktreeHoldsModuleData(s.wt) === true);
  const plain = await f.addWorker(f.initRepo(), {});
  check("(retained worktree) a project without submodules does not", worktreeHoldsModuleData(plain.wt) === false);
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
