// Card 6e50f704 — the advice for staged changes, followed to the letter up to the landing: no staged version and no
// file on disk is lost, and nobody is stuck. The whole mixed set is staged at once: a path git no longer has in the
// index, a version that is not on disk, and marks that stop `git diff` from looking. Real git.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fsa-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, head, hasMain, advanceMain, setup, reuse } = f;

const whyOf = (r) => { const b = r.staleBase?.notForwarded; return b ? `${b.why} ${b.remedy}` : r.reason ?? ""; };
const run = (via, s) => (via === "confirm" ? f.mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch) : reuse(s));
/** git with its arguments as they are: a path may hold a space. */
const exec = (s, ...args) => execFileSync("git", args, { cwd: s.wt, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const stage = (s, file, body) => { put(s.wt, file, body); exec(s, "add", "--", file); };
const nul = (s, ...args) => exec(s, ...args).split("\0").filter(Boolean);

const TRACKED = ["mm.txt", "ed.txt", "sp ace.txt", "del.txt", "ren.txt"];
const seed = (dir) => (repo) => { for (const name of TRACKED) commit(repo, dir + name, `tracked ${name}\none\ntwo\nthree\n`); };
const renamed = "tracked ren.txt\none\ntwo\nthree\nSTAGED-ren\n";
/**
 * MM, AD, staged new, staged edit, a path with a space, a staged delete and a rename, all at once. Returns the
 * versions only the index held, and the files whose disk version must stay.
 */
const mixed = (s, dir, mark) => {
  stage(s, `${dir}mm.txt`, "STAGED-mm\n");
  stage(s, `${dir}ad.txt`, "STAGED-ad\n");
  stage(s, `${dir}new.txt`, "STAGED-new\n");
  stage(s, `${dir}ed.txt`, "STAGED-ed\n");
  stage(s, `${dir}sp ace.txt`, "STAGED-sp\n");
  exec(s, "rm", "-q", "--", `${dir}del.txt`);
  exec(s, "mv", "--", `${dir}ren.txt`, `${dir}ren2.txt`);
  stage(s, `${dir}ren2.txt`, renamed);
  if (mark) exec(s, "update-index", `--${mark}`, "--", ...["mm.txt", "ad.txt", "new.txt", "ed.txt", "sp ace.txt", "ren2.txt"].map((n) => dir + n));
  put(s.wt, `${dir}mm.txt`, "DISK-mm\n");
  put(s.wt, `${dir}sp ace.txt`, "DISK-sp\n");
  fs.rmSync(path.join(s.wt, `${dir}ad.txt`));
  return {
    staged: ["STAGED-mm\n", "STAGED-ad\n", "STAGED-new\n", "STAGED-ed\n", "STAGED-sp\n", renamed],
    disk: { [`${dir}mm.txt`]: "DISK-mm\n", [`${dir}sp ace.txt`]: "DISK-sp\n", [`${dir}new.txt`]: "STAGED-new\n", [`${dir}ed.txt`]: "STAGED-ed\n", [`${dir}ren2.txt`]: renamed },
  };
};

const stagedPaths = (s) => nul(s, "diff", "--cached", "--name-only", "--no-renames", "-z");

/**
 * What the staged-changes text says to do: commit everything staged. A text that names the paths is followed too, so
 * that what it costs shows.
 */
const followStaged = (s, why) => {
  if (/`git diff --cached --stat`/.test(why)) exec(s, "diff", "--cached", "--stat");
  if (/plain `git commit` \(no path, no -a\)/.test(why)) return void exec(s, "commit", "-qm", "staged");
  if (/`git commit -- <paths?>`|commit it by name/.test(why)) return void exec(s, "commit", "-qm", "by name", "--", ...stagedPaths(s));
  throw new Error("the text offers no commit");
};

/** The later texts: clear a mark when told to, then commit what is left by name. */
const followLater = (s, why) => {
  for (const [tag, flag] of [["assume-unchanged", "--no-assume-unchanged"], ["skip-worktree", "--no-skip-worktree"]]) {
    if (!why.includes(`update-index ${flag}`)) continue;
    const marked = nul(s, "ls-files", "-v", "-z").filter((r) => (tag === "skip-worktree" ? /^[Ss]/ : /^[a-z]/).test(r)).map((r) => r.slice(2));
    if (marked.length > 0) exec(s, "update-index", flag, "--", ...marked);
  }
  const paths = nul(s, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all").map((e) => e.slice(3));
  if (paths.length === 0) return;
  exec(s, "add", "-A", "--", ...paths);
  exec(s, "commit", "-qm", "by name", "--", ...paths);
};

/** True when a commit of the branch holds exactly `body`. */
const committed = (s, body) => {
  const blob = execFileSync("git", ["hash-object", "--stdin"], { cwd: s.wt, input: body, encoding: "utf8" }).trim();
  return exec(s, "log", "--format=%H", `--find-object=${blob}`, "HEAD").trim() !== "";
};

/** `prepare` stages the worker's changes and returns what only the index held, and the disk files that must stay. */
async function row(tag, via, seedRepo, prepare) {
  const s = await setup({ seed: seedRepo });
  const want = prepare(s);
  advanceMain(s);
  const before = head(s.wt);
  let why = whyOf(await run(via, s));
  check(`(${tag}) refused for what is staged: ${why.slice(0, 100)}`, head(s.wt) === before && /Staged: /.test(why));
  check(`(${tag}) names no command that unstages, restores or resets`, !/git (restore|reset|rm|checkout|switch|stash|clean|update-index)|unstage/i.test(why));
  check(`(${tag}) says when to stop and report`, /leave the index as it is and call worker_report with status blocked/.test(why) && /if the commit fails/.test(why));
  let failed = null;
  try {
    followStaged(s, why);
    for (let i = 0; i < 4 && !hasMain(s); i++) {
      why = whyOf(await run(via, s));
      if (!hasMain(s)) followLater(s, why);
    }
  } catch (e) { failed = String(e.stderr || e.message).trim().split("\n")[0]; }
  check(`(${tag}, followed) lands, nobody stuck: ${failed ?? why.slice(0, 100)}`, !failed && hasMain(s));
  const lost = want.staged.filter((v) => !committed(s, v));
  check(`(${tag}, followed) every staged version is in HEAD: ${JSON.stringify(lost)}`, lost.length === 0);
  const gone = Object.entries(want.disk).filter(([file, body]) => read(s.wt, file) !== body && !committed(s, body)).map(([file]) => file);
  check(`(${tag}, followed) no disk version is lost: ${JSON.stringify(gone)}`, gone.length === 0);
}

for (const via of ["forward", "confirm"]) {
  for (const mark of [null, "assume-unchanged", "skip-worktree"]) await row(`${mark ?? "no mark"}, ${via}`, via, seed(""), (s) => mixed(s, "", mark));
  await row(`below .claude/skills, ${via}`, via, seed(".claude/skills/k/"), (s) => mixed(s, ".claude/skills/k/", "skip-worktree"));
}

// ── paths where unstaging one takes another with it: the plain commit keeps every staged version ──────
const onDisk = (s, file) => put(s.wt, file, `DISK ${file}\n`);
for (const [label, via, seedRepo, prepare] of [
  ["a file staged as a folder", "forward", (repo) => commit(repo, "d", "tracked\n"), (s) => {
    exec(s, "rm", "-q", "--", "d"); stage(s, "d/x", "STAGED-x\n"); onDisk(s, "d/x");
    return { staged: ["STAGED-x\n"], disk: { "d/x": "DISK d/x\n" } };
  }],
  ["a folder staged as a file", "confirm", (repo) => commit(repo, "e/y", "tracked\n"), (s) => {
    exec(s, "rm", "-q", "-r", "--", "e"); stage(s, "e", "STAGED-e\n"); onDisk(s, "e");
    return { staged: ["STAGED-e\n"], disk: { e: "DISK e\n" } };
  }],
  ["a name that is also a pattern", "forward", (repo) => { commit(repo, "a1.txt", "tracked\n"); commit(repo, "a[1].txt", "tracked br\n"); }, (s) => {
    stage(s, "a[1].txt", "STAGED-br\n"); stage(s, "a1.txt", "STAGED-one\n"); onDisk(s, "a1.txt");
    return { staged: ["STAGED-br\n", "STAGED-one\n"], disk: { "a1.txt": "DISK a1.txt\n", "a[1].txt": "STAGED-br\n" } };
  }],
]) await row(`${label}, ${via}`, via, seedRepo, prepare);
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
