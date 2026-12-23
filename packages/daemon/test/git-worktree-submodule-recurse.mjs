// Card 4f7dbb6f — a canonical git call never recurses into a submodule (`submodule.recurse=true` let a
// `reset --hard` follow the submodule's own `core.worktree` and overwrite that folder), and git's work-tree
// answer is read exactly. Real git, real daemon functions, throwaway repos + LOOM_HOME.
// Run after build: node test/git-worktree-submodule-recurse.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-wsr-h-");
requireHermeticEnv();

const BASE = fs.realpathSync.native(mkdtempManaged("loom-wsr-"));
const gitconfig = path.join(BASE, "gitconfig");
fs.writeFileSync(gitconfig, "[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n");
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { createWorktree, mergeBranch, mergeMainIntoWorktree } = await import("../dist/git/worktrees.js");
const { runBatchedMerge, describeDirtyStatus } = await import("../dist/git/batch-merge.js");
const { inProgressOpRemedy } = await import("../dist/git/in-progress-op.js");
const { GitWriter } = await import("../dist/git/writer.js");
const { canonicalGit, killableCanonicalRaw } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return "<absent>"; } };
const short = (v) => String(JSON.stringify(v ?? null)).slice(0, 600);
const OWNER = "OWNER-UNCOMMITTED\n";

/** Every planted target must sit under this run's own temp root, so no run can ever point at a real folder. */
function inBase(p) {
  const r = path.resolve(p);
  if (!r.startsWith(BASE + path.sep)) throw new Error(`refusing: ${r} is outside the temp root ${BASE}`);
  return r;
}

let seq = 0;
/** A repo with one submodule `lib` (file f.txt, "L1"). */
function makeRepo() {
  const root = path.join(BASE, `r${++seq}`);
  const lib = path.join(root, "libsrc");
  const repo = path.join(root, "main");
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", lib]);
  fs.writeFileSync(path.join(lib, "f.txt"), "L1\n");
  git(lib, "add", "-A");
  git(lib, "commit", "-qm", "L1");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
  git(repo, "submodule", "add", "-q", "../libsrc", "lib");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return { root, repo, lib, id: `${seq}` };
}
const cut = (repo, id, task = "t") => createWorktree(repo, `wsr-p-${id}`, `wsr-${task}-${id}`);
const initSub = (checkout) => git(checkout, "submodule", "update", "-q", "--init");
function publishL2(r) {
  fs.writeFileSync(path.join(r.lib, "f.txt"), "L2\n");
  git(r.lib, "commit", "-qam", "L2");
}
/** Move the pin to L2 and commit, in `checkout` (whose submodule is initialised). */
function bumpPin(checkout, subject = "chore(x): bump") {
  git(path.join(checkout, "lib"), "pull", "-q", "origin", "main");
  git(checkout, "commit", "-qam", subject);
}
/** Bring L2's objects into `checkout`'s submodule without moving it. */
const fetchSub = (checkout) => git(path.join(checkout, "lib"), "fetch", "-q", "origin");

/** The victim folder: separate from the repo, or an untracked folder inside the main checkout. */
function victimFor(r, kind) {
  const v = kind === "separate" ? path.join(r.root, "victim") : path.join(r.repo, "notes");
  fs.mkdirSync(v);
  fs.writeFileSync(path.join(v, "f.txt"), OWNER);
  return v;
}
/** `submodule.recurse` in the shared config, plus `core.worktree` in the submodule's own git dir. */
function plant(r, checkout, victim) {
  const gitDir = git(path.join(checkout, "lib"), "rev-parse", "--absolute-git-dir");
  console.log(`      [plant] ${path.relative(BASE, inBase(gitDir))}/config.worktree -> ${path.relative(BASE, inBase(victim))}`);
  git(path.join(checkout, "lib"), "config", "extensions.worktreeConfig", "true");
  execFileSync("git", ["config", "-f", path.join(gitDir, "config.worktree"), "core.worktree", inBase(victim).replaceAll("\\", "/")]);
  git(r.repo, "config", "submodule.recurse", "true");
}

async function scenario(name, run) {
  console.log(`\n== ${name}`);
  try { await run(); }
  catch (e) { check(false, `${name} did not throw (${String(e.message).split("\n")[0].slice(0, 300)})`); }
}

for (const pinDiffers of [false, true]) for (const kind of ["separate", "subfolder"]) {
  const tag = `victim ${kind}, pin ${pinDiffers ? "differs" : "unchanged"}`;

  await scenario(`recut reset --hard (${tag})`, async () => {
    const r = makeRepo();
    const { worktreePath: wt } = await cut(r.repo, r.id);
    initSub(wt);
    if (pinDiffers) { publishL2(r); bumpPin(r.repo); fetchSub(wt); }
    else { fs.writeFileSync(path.join(r.repo, "a.txt"), "moved\n"); git(r.repo, "commit", "-qam", "m"); }
    const victim = victimFor(r, kind);
    plant(r, wt, victim);
    try { await cut(r.repo, r.id); }
    finally { check(read(path.join(victim, "f.txt")) === OWNER, `[recut, ${tag}] the other folder's uncommitted file survives`); }
    check(git(wt, "rev-parse", "HEAD") === git(r.repo, "rev-parse", "HEAD"), `[recut, ${tag}] the worktree was re-cut onto main`);
  });

  // `submodule.lib.ignore=all` (worker-settable too) is what lets the cleanup run: without it the entry
  // `status` sees the redirected submodule as dirty and skips the reset.
  await scenario(`canonical cleanup reset --hard (${tag}, submodule.lib.ignore=all)`, async () => {
    const r = makeRepo();
    const { worktreePath: wt, branch } = await cut(r.repo, r.id);
    fs.writeFileSync(path.join(wt, "a.txt"), "worker\n");
    if (pinDiffers) { initSub(wt); publishL2(r); git(wt, "add", "a.txt"); bumpPin(wt, "feat(x): w"); fetchSub(r.repo); }
    else git(wt, "commit", "-qam", "feat(x): w");
    fs.writeFileSync(path.join(r.repo, "a.txt"), "main\n");
    git(r.repo, "commit", "-qm", "m", "a.txt");
    const victim = victimFor(r, kind);
    plant(r, r.repo, victim);
    git(r.repo, "config", "submodule.lib.ignore", "all");
    let out;
    try { out = await mergeBranch(r.repo, branch, "feat(x): y"); }
    finally { check(read(path.join(victim, "f.txt")) === OWNER, `[canonical reset, ${tag}] the other folder's uncommitted file survives`); }
    check(out.conflict === true && out.reason === undefined && read(path.join(r.repo, "a.txt")) === "main\n",
      `[canonical reset, ${tag}] the conflict was cleaned up (${short(out)})`);
  });

  await scenario(`batch rollback reset --hard (${tag})`, async () => {
    const r = makeRepo();
    const branches = [];
    for (const n of ["one", "two"]) {
      const { worktreePath: w, branch } = await cut(r.repo, r.id, n);
      fs.writeFileSync(path.join(w, "a.txt"), `${n}\n`);
      if (pinDiffers && n === "two") { initSub(w); publishL2(r); git(w, "add", "a.txt"); bumpPin(w, `feat(x): ${n}`); }
      else git(w, "commit", "-qam", `feat(x): ${n}`);
      branches.push([branch, n]);
    }
    const base = git(r.repo, "rev-parse", "HEAD");
    const { worktreePath: batch } = await cut(r.repo, r.id, "batch");
    initSub(batch);
    if (pinDiffers) fetchSub(batch);
    const victim = victimFor(r, kind);
    plant(r, batch, victim);
    const candidates = branches.map(([branch, n]) => ({ workerSessionId: n, taskId: n, branch, taskTitle: `feat(x): ${n}`, cutBaseSha: null }));
    let out;
    try { out = await runBatchedMerge(r.repo, batch, base, candidates, async () => ({ passed: true })); }
    finally { check(read(path.join(victim, "f.txt")) === OWNER, `[batch rollback, ${tag}] the other folder's uncommitted file survives`); }
    // Not `ok`: the clean-check's `status` still reads the redirected submodule (the record's read-only limit).
    check(out.dropped.length === 1 && read(path.join(batch, "a.txt")) === "one\n",
      `[batch rollback, ${tag}] the conflict was reset away (${short(out.dropped)} ${short(out.reason)})`);
    check(/expected \w+; dirty: "M lib"\)/.test(out.dropped[0]?.reason ?? ""), `[batch rollback, ${tag}] the failure names what is dirty`);
  });
}

await scenario("both canonical runners carry the option", async () => {
  const r = makeRepo();
  git(r.repo, "config", "submodule.recurse", "true");
  const args = ["config", "--get", "submodule.recurse"];
  const viaFactory = (await canonicalGit(r.repo, 30_000).raw(args)).trim();
  check(viaFactory === "false", `canonicalGit() sees submodule.recurse=false over the repo's own true (got ${viaFactory})`);
  const viaKillable = (await killableCanonicalRaw(r.repo, args, 30_000, "git config (test)")).trim();
  check(viaKillable === "false", `killableCanonicalRaw() sees submodule.recurse=false over the repo's own true (got ${viaKillable})`);
  // No `diff.ignoreSubmodules`: uncommitted work inside a submodule must still show before a removal.
  fs.writeFileSync(path.join(r.repo, "lib", "f.txt"), "uncommitted\n");
  const status = (await killableCanonicalRaw(r.repo, ["status", "--porcelain"], 30_000, "git status (test)")).trim();
  check(status === "M lib", `canonical status still reports a submodule's uncommitted work (got ${JSON.stringify(status)})`);
});

await scenario("texts that offer a work-tree rewrite turn recursion off", async () => {
  for (const [op, commands] of [["merge", ["merge --abort"]], ["cherry-pick", ["cherry-pick --abort"]], ["revert", ["revert --abort"]],
    ["sequencer", ["cherry-pick --abort", "revert --abort"]], ["bisect", ["bisect reset"]]]) {
    const text = inProgressOpRemedy({ state: "in-progress", ops: [op] });
    check(commands.every((c) => text.includes(`\`git -c submodule.recurse=false ${c}\``)) && !/`git (merge|cherry-pick|revert) --abort|`git bisect|matching `--abort/.test(text),
      `[remedy] ${op}: ${commands.join(" + ")} carries the option`);
  }
  for (const op of ["merge", "rebase", "cherry-pick", "revert", "sequencer", "bisect"]) {
    check(!/\.Use/.test(inProgressOpRemedy({ state: "in-progress", ops: [op] })), `[remedy] ${op}: sentences are separated`);
  }
  const listed = describeDirtyStatus(Array.from({ length: 12 }, (_, i) => ` M [loom:x]${i}`).join("\n"));
  check(!/[[\]\n]/.test(listed) && listed.endsWith("… and 2 more") && listed.includes("loom:x"),
    `[dirty list] bounded and inert (${listed.slice(0, 80)})`);
});

// An ordinary project with a submodule: recurse unset behaves as before this card, and true behaves as unset.
for (const recurse of [false, true]) {
  const tag = `submodule.recurse ${recurse ? "=true" : "unset"}`;
  const make = () => { const r = makeRepo(); if (recurse) git(r.repo, "config", "submodule.recurse", "true"); return r; };
  const state = (d) => `${git(d, "status", "--porcelain")}|${read(path.join(d, "lib", "f.txt")).trim()}`;
  const isState = (d, want, label) => check(state(d) === want, `[ordinary, ${tag}] ${label} (${JSON.stringify(state(d))})`);

  for (const objects of [true, false]) await scenario(`ordinary: recut over a pin change, objects ${objects ? "present" : "absent"} (${tag})`, async () => {
    const r = make();
    const { worktreePath: wt } = await cut(r.repo, r.id);
    initSub(wt); publishL2(r); bumpPin(r.repo);
    if (objects) fetchSub(wt);
    await cut(r.repo, r.id);
    check(git(wt, "rev-parse", "HEAD") === git(r.repo, "rev-parse", "HEAD"), `[ordinary, ${tag}] recut moved HEAD (objects ${objects})`);
    isState(wt, "M lib|L1", `recut leaves the submodule where it was (objects ${objects})`);
  });

  await scenario(`ordinary: forward merge of a pin change (${tag})`, async () => {
    const r = make();
    const { worktreePath: wt, branch } = await cut(r.repo, r.id);
    initSub(wt);
    fs.writeFileSync(path.join(wt, "w.txt"), "w\n");
    git(wt, "add", "w.txt"); git(wt, "commit", "-qm", "feat(x): w");
    publishL2(r); bumpPin(r.repo); fetchSub(wt);
    const out = await mergeMainIntoWorktree(r.repo, wt, {}, undefined, branch);
    check(out.ok === true, `[ordinary, ${tag}] forward merge ok`);
    isState(wt, "M lib|L1", "forward merge leaves the submodule where it was");
  });

  await scenario(`ordinary: landing a pin change (${tag})`, async () => {
    const r = make();
    const { worktreePath: wt, branch } = await cut(r.repo, r.id);
    initSub(wt); publishL2(r); bumpPin(wt, "feat(x): bump"); fetchSub(r.repo);
    const out = await mergeBranch(r.repo, branch, "feat(x): bump");
    check(out.ok === true, `[ordinary, ${tag}] landing ok (${short(out)})`);
    isState(r.repo, "M lib|L1", "landing leaves the submodule where it was");
  });

  await scenario(`ordinary: GitWriter checkout over a pin change and back (${tag})`, async () => {
    const r = make();
    git(r.repo, "branch", "old");
    publishL2(r); bumpPin(r.repo);
    const writer = new GitWriter(r.repo);
    check((await writer.checkout("old")).ok === true, `[ordinary, ${tag}] checkout old ok`);
    isState(r.repo, "M lib|L2", "checkout leaves the submodule where it was");
    check((await writer.checkout("main")).ok === true, `[ordinary, ${tag}] checkout back ok`);
    isState(r.repo, "|L2", "back on main the tree is clean");
  });
}

await scenario("a hook that updates submodules itself still works", async () => {
  const r = makeRepo();
  git(r.repo, "config", "submodule.recurse", "true");
  const { worktreePath: wt, branch } = await cut(r.repo, r.id);
  initSub(wt); publishL2(r); bumpPin(wt, "feat(x): bump"); fetchSub(r.repo);
  const seen = path.join(r.root, "hook-saw");
  fs.writeFileSync(path.join(r.repo, ".git", "hooks", "post-commit"),
    `#!/bin/sh\nprintf '%s' "$GIT_CONFIG_PARAMETERS" > '${inBase(seen).replaceAll("\\", "/")}'\ngit submodule update --init\n`, { mode: 0o755 });
  const out = await mergeBranch(r.repo, branch, "feat(x): bump");
  check(out.ok === true, `[hook] landing ok (${short(out)})`);
  check(/submodule\.recurse'?='?false/.test(read(seen)), "[hook] the hook ran and inherited the option");
  check(read(path.join(r.repo, "lib", "f.txt")) === "L2\n" && git(r.repo, "status", "--porcelain") === "",
    "[hook] its own `git submodule update --init` updated the submodule");
});

/** A plain repo (no submodule) with a branch `w` one commit ahead, made without any daemon call. */
function makePlain(name) {
  const root = path.join(BASE, `p${++seq}`);
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "init");
  git(repo, "checkout", "-qb", "w");
  fs.writeFileSync(path.join(repo, "w.txt"), "w\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "feat(x): w");
  git(repo, "checkout", "-q", "main");
  return { root, repo };
}
const nameRefusal = (out) => out.ok === false && /not valid UTF-8, or cannot be told apart/.test(out.reason ?? "");

await scenario("a repo whose real path holds a literal U+FFFD is refused", async () => {
  const { repo } = makePlain("m\uFFFD");
  const out = await mergeBranch(repo, "w", "feat(x): y");
  check(nameRefusal(out), `[U+FFFD] refused, naming the folder's name (${short(out)})`);
  check(!/--unset core\.worktree/.test(out.reason ?? ""), "[U+FFFD] the refusal offers no core.worktree remedy");
  check(!fs.existsSync(path.join(repo, "w.txt")), "[U+FFFD] nothing landed");
});

if (process.platform === "win32") {
  console.log("\nSKIP  carriage return in a folder name: Windows cannot create such a name");
  console.log("SKIP  a folder name that is not valid UTF-8: Windows cannot create such a name");
} else {
  await scenario("core.worktree = <worktree>\\r is a redirect", async () => {
    const r = makeRepo();
    const { worktreePath: wt } = await cut(r.repo, r.id);
    fs.writeFileSync(path.join(r.repo, "a.txt"), "moved\n");
    git(r.repo, "commit", "-qam", "m");
    const victim = `${wt}\r`;
    // Beside the worktree, so under this run's own LOOM_HOME sibling rather than BASE.
    if (!victim.startsWith(`${fs.realpathSync.native(process.env.LOOM_HOME)}-worktrees${path.sep}`)) throw new Error(`refusing: ${victim} is outside this run's worktrees`);
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "a.txt"), OWNER);
    git(r.repo, "config", "extensions.worktreeConfig", "true");
    const gitDir = git(wt, "rev-parse", "--absolute-git-dir");
    fs.writeFileSync(path.join(inBase(gitDir), "config.worktree"), `[core]\n\tworktree = "${victim}"\n`);
    let threw = "";
    try { await cut(r.repo, r.id); } catch (e) { threw = String(e.message); }
    check(read(path.join(victim, "a.txt")) === OWNER, "[CR] the other folder's uncommitted file survives");
    check(/git would have acted on "[^"]*\\r" instead of/.test(threw), `[CR] the recut is refused (${JSON.stringify(threw.slice(0, 200))})`);
  });

  await scenario("core.worktree = <repo>\\n is a redirect", async () => {
    const { repo } = makePlain("main");
    const other = `${inBase(repo)}\n`;
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "a.txt"), "base\n");
    git(repo, "config", "core.worktree", inBase(other));
    const out = await mergeBranch(repo, "w", "feat(x): y");
    check(!fs.existsSync(path.join(other, "w.txt")), "[LF] nothing written into the other folder");
    check(out.ok === false && /git would have acted on "[^"]*\\n" instead of/.test(out.reason ?? ""), `[LF] refused (${short(out)})`);
  });

  await scenario("a folder name that is not valid UTF-8 does not pass for one with U+FFFD", async () => {
    const { root, repo } = makePlain("m\uFFFD");
    const other = Buffer.concat([Buffer.from(path.join(inBase(root), "m")), Buffer.from([0xff])]);
    const inOther = (n) => Buffer.concat([other, Buffer.from(`/${n}`)]);
    fs.mkdirSync(other);
    fs.writeFileSync(inOther("a.txt"), "base\n");
    fs.appendFileSync(path.join(repo, ".git", "config"), Buffer.concat([Buffer.from("[core]\n\tworktree = \""), other, Buffer.from("\"\n")]));
    const out = await mergeBranch(repo, "w", "feat(x): y");
    check(!fs.existsSync(inOther("w.txt")), "[non-UTF-8] nothing written into the other folder");
    check(nameRefusal(out), `[non-UTF-8] refused (${short(out)})`);
  });
}

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
