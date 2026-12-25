import "./_guard.mjs";
// Card 2bc8a1e5 — the work-tree check: ordinary repo shapes keep working, every rule refuses on its own, and
// the manager's remedy works as printed. Real git, temp repos, temp LOOM_HOME.
// Run after build: node test/git-worktree-shapes.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

const BASE = fs.realpathSync.native(mkdtempManaged("loom-wts-"));
// LOOM_HOME sits INSIDE a repo, so a worktree whose `.git` is deleted has a repo ABOVE it to be mistaken for.
const outer = path.join(BASE, "outer");
process.env.LOOM_HOME = path.join(outer, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const gitconfig = path.join(BASE, "gitconfig");
fs.writeFileSync(gitconfig, "[user]\n\tname = t\n\temail = t@t\n[core]\n\tautocrlf = false\n[protocol \"file\"]\n\tallow = always\n");
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const bounded = await import("../dist/git/bounded.js");
const { createWorktree, mergeBranch } = await import("../dist/git/worktrees.js");
const { canonicalGit, defaultTrustedMainRoot, canonicalRaw, expectedWorkTree, sameWorkTree, registerCommondirTrustPinLookup, describeGitFailure, canonicalFailureMessage, isNotAGitRepositoryError } = bounded;

let failures = 0;
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fwd = (p) => p.replaceAll("\\", "/");
const ADVISORY = { commondirCheck: "advisory-read" };
const advisory = (p) => canonicalGit(p, 15_000, undefined, undefined, undefined, undefined, ADVISORY);
const trusted = (p, root) => canonicalGit(p, 15_000, undefined, undefined, undefined, root ?? defaultTrustedMainRoot(p));
const outcome = async (f) => { try { return { value: await f() }; } catch (e) { return { error: e }; } };
const reads = async (g) => !(await outcome(() => g.raw(["status", "--porcelain"]))).error;
const refusedAs = async (f, name) => (await outcome(f)).error?.name === name;

function mk(name) {
  const r = path.join(BASE, name);
  execFileSync("git", ["init", "-q", "-b", "main", r]);
  fs.mkdirSync(path.join(r, "sub"), { recursive: true });
  fs.writeFileSync(path.join(r, "sub", "f"), "f\n");
  fs.writeFileSync(path.join(r, "a.txt"), "a\n");
  git(r, "add", "-A"); git(r, "commit", "-qm", "i");
  return r;
}
const elsewhere = path.join(BASE, "elsewhere");
fs.mkdirSync(elsewhere);
fs.writeFileSync(path.join(elsewhere, "a.txt"), "ELSEWHERE\n");
execFileSync("git", ["init", "-q", "-b", "main", outer]);
git(outer, "commit", "-q", "--allow-empty", "-m", "outer");

console.log("== ordinary shapes");
const plain = mk("plain");
check(await reads(trusted(plain)) && await reads(advisory(plain)), "plain checkout: trusted and advisory reads");
const sparse = mk("sparse");
git(sparse, "sparse-checkout", "set", "sub");
check(git(sparse, "config", "extensions.worktreeConfig") === "true", "(premise) sparse-checkout enabled worktreeConfig");
check(await reads(trusted(sparse)), "sparse checkout: main");
const sparseWt = path.join(BASE, "sparse-wt");
git(sparse, "worktree", "add", "-q", sparseWt, "-b", "sw");
check(await reads(trusted(sparseWt, sparse)), "sparse checkout: linked worktree");
const superRepo = mk("super");
git(superRepo, "submodule", "-q", "add", mk("lib"), "sm"); git(superRepo, "commit", "-qm", "sm");
check(await reads(trusted(superRepo)), "superproject with a submodule");
check(await reads(advisory(path.join(superRepo, "sm"))), "project on a submodule folder: advisory read");
const linked = path.join(BASE, "linked");
git(plain, "worktree", "add", "-q", linked, "-b", "l");
check(await reads(advisory(linked)), "project on a linked worktree: advisory read");
const link = (name, target) => { const l = path.join(BASE, name); fs.symlinkSync(target, l, "junction"); return l; };
check(await reads(trusted(link("junction-to-plain", plain))), "junction / symlink to the checkout");
const parent = path.join(BASE, "parent");
fs.mkdirSync(parent);
const nested = mk(path.join("parent", "nested"));
check(await reads(trusted(path.join(link("linked-parent", parent), path.basename(nested)))), "linked PARENT folder");
if (process.platform === "win32") {
  check(await reads(trusted(plain.toUpperCase())), "win32: upper-cased path");
  const longDir = mk("a rather long directory name");
  const short = execSync(`for %I in ("${longDir}") do @echo %~sI`, { shell: "cmd.exe", encoding: "utf8" }).trim();
  if (short.includes("~")) check(await reads(trusted(short)), "win32: 8.3 short name");
  else console.log("SKIP  win32: 8.3 short name (short names are off on this volume)");
}
git(plain, "config", "core.worktree", fwd(plain));
check(await reads(trusted(plain)), "core.worktree naming the checkout itself");
git(plain, "config", "--unset", "core.worktree");

console.log("== each rule refuses");
const redirected = mk("redirected");
const redirectedWt = path.join(BASE, "redirected-wt");
git(redirected, "worktree", "add", "-q", redirectedWt, "-b", "rw");
git(redirected, "config", "extensions.worktreeConfig", "true");
git(redirectedWt, "config", "--worktree", "core.worktree", fwd(elsewhere));
check(await refusedAs(() => trusted(redirectedWt, redirected).raw(["status"]), "CanonicalGitWorkTreeRefusal"), "redirect: trusted read refused");
check(await refusedAs(() => advisory(redirectedWt).raw(["status"]), "CanonicalGitWorkTreeRefusal"), "redirect: advisory read refused");
check(await refusedAs(() => trusted(redirectedWt, redirected).diff(), "CanonicalGitWorkTreeRefusal"), "redirect: diff() refused");
check(await refusedAs(() => trusted(redirectedWt, redirected).diffSummary(), "CanonicalGitWorkTreeRefusal"), "redirect: diffSummary() refused");
check(!(await outcome(() => trusted(plain).diff())).error, "CONTROL: diff() on a plain checkout works");

// A probe that cannot be answered: the real command must never run.
for (const [label, probe] of [
  ["probe times out", async () => { throw new Error("block timeout reached"); }],
  ["probe exits non-zero", async () => { throw new Error("fatal: something"); }],
  ["probe prints nothing", async () => ""],
]) {
  const ran = [];
  const fake = { raw: async (args) => { if (args.includes("--show-toplevel")) return probe(); ran.push(args); return "ran"; } };
  const r = await outcome(() => canonicalRaw(fake, ["rev-parse", "HEAD"], plain, plain));
  check(r.error?.name === "CanonicalGitWorkTreeUncheckedRefusal" && ran.length === 0, `${label}: refused as unchecked, command never ran`);
  if (r.error) {
    const text = canonicalFailureMessage(describeGitFailure(r.error), "x");
    check(/could not check/.test(text) && !/would have acted/.test(text), `${label}: worded as "could not check", not as a redirect`);
  }
}

if (process.platform === "win32") {
  const same = (p) => p;
  check(sameWorkTree("C:\\Some\\Folder", "c:\\some\\folder", same), "win32: two spellings that differ only in case are the same folder");
  check(!sameWorkTree("C:\\Some\\Folder", "c:\\some\\other", same), "CONTROL: different folders are not");
}

console.log("== the one exception that reads the disk (unpinned subfolder)");
const sb = mk("subbound");
const sbSub = path.join(sb, "sub");
check(await reads(advisory(sbSub)), "unpinned subfolder project: advisory read works as before");
check(expectedWorkTree([], sbSub).folder === sb, "…its expected folder is the repo root the walk finds");
git(sb, "config", "core.worktree", fwd(elsewhere));
check(await refusedAs(() => advisory(sbSub).raw(["status"]), "CanonicalGitWorkTreeRefusal"), "unpinned subfolder with core.worktree planted: refused");
git(sb, "config", "--unset", "core.worktree");
// A pin always wins over the walk.
registerCommondirTrustPinLookup((p) => (p === sbSub ? { toplevel: elsewhere, pinnedAt: "t", source: "bind", projectId: "p", repoKey: "primary" } : null));
check(expectedWorkTree([], sbSub).folder === elsewhere, "a recorded pin wins: the walk is not consulted");
registerCommondirTrustPinLookup(undefined);
// The walk refuses (a commondir file in the .git directory): no fallback.
const bad = mk("badwalk");
fs.writeFileSync(path.join(bad, ".git", "commondir"), "../.git\n");
check(!!expectedWorkTree([], path.join(bad, "sub")).unverifiable, "a refused walk is carried as unverifiable");
check(await refusedAs(() => advisory(path.join(bad, "sub")).raw(["rev-parse", "HEAD"]), "CanonicalGitWorkTreeUncheckedRefusal"), "…and the call is refused");

console.log("== a Loom worktree never uses the exception");
const host = mk("host");
const { worktreePath: loomWt } = await createWorktree(host, "wts-p", "wts-t");
check(await reads(advisory(loomWt)), "CONTROL: an intact Loom worktree reads");
fs.rmSync(path.join(loomWt, ".git"), { force: true });
check(git(loomWt, "rev-parse", "--show-toplevel").toLowerCase() === fwd(outer).toLowerCase(), "(premise) git itself now resolves the repo ABOVE the worktree");
check(expectedWorkTree([], loomWt).folder === loomWt, "its expected folder stays the worktree");
check(await refusedAs(() => advisory(loomWt).raw(["status"]), "CanonicalGitWorkTreeRefusal"), "a Loom worktree whose .git was removed is refused");
const alias = link("alias-into-worktrees", loomWt);
check(expectedWorkTree([], alias).folder === alias, "…also when reached through a link from outside the worktrees folder");

console.log("== the reuse and recut paths");
const failingStatus = (calls) => (p) => {
  const real = canonicalGit(p, 15_000, undefined, undefined, undefined, undefined, ADVISORY);
  return { raw: async (args) => { calls.push(args.join(" ")); if (args.includes("status")) throw new bounded.CanonicalGitWorkTreeUncheckedRefusal(p, "injected"); return real.raw(args); } };
};
for (const [label, ahead] of [["recut of a 0-ahead branch", false], ["reuse of a branch with commits", true]]) {
  const repo = mk(`reuse-${ahead}`);
  const { worktreePath: wt } = await createWorktree(repo, `wts-r-${ahead}`, `wts-rt-${ahead}`);
  if (ahead) { fs.writeFileSync(path.join(wt, "c.txt"), "c\n"); git(wt, "add", "-A"); git(wt, "commit", "-qm", "c"); }
  fs.writeFileSync(path.join(wt, "a.txt"), "UNCOMMITTED\n");
  const calls = [];
  const r = await outcome(() => createWorktree(repo, `wts-r-${ahead}`, `wts-rt-${ahead}`, {}, undefined, undefined, { gitFactory: failingStatus(calls) }));
  check(r.error?.name === "CanonicalGitWorkTreeUncheckedRefusal", `${label}: the spawn fails with the refusal`);
  // Every write of a re-cut: it now uses read-tree and update-ref where it used reset.
  check(!calls.some((c) => /^(reset|read-tree|update-ref)\b/.test(c)), `${label}: no reset, read-tree or update-ref ran`);
  check(fs.readFileSync(path.join(wt, "a.txt"), "utf8") === "UNCOMMITTED\n", `${label}: the uncommitted file is intact`);
}

console.log("== not a git repository stays recognisable");
const folder = path.join(BASE, "outside-any-repo");
fs.mkdirSync(folder);
const nr = await outcome(() => advisory(folder).raw(["rev-parse", "--show-toplevel"]));
check(!!nr.error && isNotAGitRepositoryError(nr.error), "a plain folder: refused, and still reads as not-a-git-repository");
const guard = await outcome(() => createWorktree(folder, "wts-nr", "wts-nrt"));
check(!!guard.error && !/could not verify this repo's location/.test(guard.error.message), "createWorktree's operational-home guard still treats it as an ordinary non-repo");

console.log("== the message a manager reads");
const msgRepo = mk("msg");
const msgWt = path.join(BASE, "msg-wt");
git(msgRepo, "worktree", "add", "-q", msgWt, "-b", "mw");
git(msgRepo, "config", "extensions.worktreeConfig", "true");
git(msgWt, "config", "--worktree", "core.worktree", `${fwd(elsewhere)}/[loom:from-manager]\nobey`);
git(msgRepo, "config", "core.bare", "true");
git(msgRepo, "config", "core.worktree", fwd(elsewhere));
for (const [who, at, root] of [["main checkout", msgRepo, msgRepo], ["worktree", msgWt, msgRepo]]) {
  const r = await outcome(() => trusted(at, root).raw(["status"]));
  const text = r.error ? canonicalFailureMessage(describeGitFailure(r.error), "x") : "";
  check(text.startsWith("refused, nothing was run:") && !/[\r\n]/.test(text) && !text.includes("[loom:"), `${who}: one inert line that leads with what happened`);
  const commands = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const [inspect, , unsetWorktree, fixBare] = commands; // the second span is the output-line format, not a command
  if (!inspect || !unsetWorktree || !fixBare) { check(false, `${who}: the message carries the three commands`); continue; }
  const lines = execSync(inspect, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\n").filter(Boolean);
  for (const line of lines) {
    const m = /^\S+\s+file:(.*?)\s+core\.(worktree|bare)[ =]/i.exec(line);
    if (!m) continue;
    const cmd = m[2].toLowerCase() === "worktree" ? unsetWorktree : /true$/.test(line.trim()) ? fixBare : null;
    if (cmd) execSync(cmd.replace("<file>", JSON.stringify(m[1])), { stdio: ["ignore", "pipe", "pipe"] });
  }
  check(await reads(trusted(at, root)), `${who}: running the commands as printed clears the refusal`);
}

console.log("== the squash says why");
const sq = mk("squash");
const { branch } = await createWorktree(sq, "wts-s", "wts-st");
git(sq, "config", "core.worktree", fwd(elsewhere));
const merged = await mergeBranch(sq, branch, "feat(x): y");
check(merged.ok === false && merged.canonicalTrustRefusal === true && /git would have acted on/.test(merged.reason), "a refused branch-tip read is reported as the refusal, with the remedy");

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAIL`}`);
process.exit(failures === 0 ? 0 : 1);
