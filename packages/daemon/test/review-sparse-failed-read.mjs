import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A read that fails ONCE and succeeds the next time (decision f6e67afa). For each judgement the k-th read is failed, for
// every k, and what is then said is held against what is said without the failure. REAL git on temp repos; no daemon.
// Run: 1) pnpm build, 2) node test/review-sparse-failed-read.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-rsf-home-");
requireHermeticEnv();

const { readNotOnDisk, restoreFullTree } = await import("../dist/git/review-sparse.js");
const { sparseRestoreInput } = await import("../dist/git/worktrees.js");
const { CanonicalGitWorktreeIdentityRefusal, CanonicalGitCommondirRefusal } = await import("../dist/git/bounded.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : `  -- ${detail}`}`);
  if (!cond) failures++;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
const root = mkdtempManaged("loom-rsf-");
// Node loads its rimraf on the first `rmSync`, and keeps the `fs` functions that stand at that moment. Loaded here, it
// keeps the real ones, not a guard of `failingReads`.
fs.writeFileSync(path.join(root, "warm"), "");
fs.rmSync(path.join(root, "warm"), { force: true });
let n = 0;
const slash = (p) => p.replace(/\\/g, "/");
const marker = (w) => path.join(w.gitDir, "loom-review-sparse");
const point = (file, value) => { fs.rmSync(file); fs.writeFileSync(file, `gitdir: ${slash(value)}\n`); };
// git is run for real, but in place of Loom's own way of calling it: so the k-th read is one of the JUDGEMENT's reads,
// not one of the many each git call makes before it starts.
const gitFactory = (dir) => ({ raw: async (args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) });
const ask = (w) => readNotOnDisk({ repoPath: w.repo, worktreePath: w.wt, refTimeoutMs: 30_000, gitFactory });
const restore = (w) => restoreFullTree({ ...sparseRestoreInput(w.repo, w.wt), gitFactory });

function newRepo() {
  const repo = path.join(root, `repo-${++n}`);
  git(root, "init", "-q", repo);
  git(repo, "config", "user.email", "rsf@loom");
  git(repo, "config", "user.name", "rsf");
  git(repo, "config", "core.autocrlf", "false");
  put(repo, "src/a.txt", "a\n");
  put(repo, "evidence/1.log", "old\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  return repo;
}
function beside(repo) {
  const wt = path.join(root, `wt-${++n}`);
  git(repo, "worktree", "add", "-q", wt, "-b", `b-${n}`);
  return { repo, wt, pointer: path.join(wt, ".git"), gitDir: path.resolve(wt, git(wt, "rev-parse", "--git-dir")) };
}
/** Leave the evidence off disk again and mark the folder, as the cut does. */
function cutAgain(w) {
  // git cannot run in a folder whose `.git` was made a directory: only the marker is put back there.
  if (!fs.lstatSync(w.pointer).isDirectory()) git(w.wt, "sparse-checkout", "set", "--no-cone", "/*", "!/evidence/");
  fs.writeFileSync(marker(w), "cut\n");
}
function sparseWorld(repo = newRepo()) {
  const w = beside(repo);
  cutAgain(w);
  return w;
}
/** Loom's side of the path spelled through a junction, which only the parent's real path joins to git's. */
function linked(w) {
  const link = path.join(root, `via-${++n}`);
  fs.symlinkSync(path.dirname(w.wt), link, process.platform === "win32" ? "junction" : "dir");
  return { ...w, wt: path.join(link, path.basename(w.wt)), link };
}
const full = (w) => fs.existsSync(path.join(w.wt, "evidence/1.log"));

// ── failing a read ───────────────────────────────────────────────────────────────────────────────────────
const ROOTS = [...new Set([root, fs.realpathSync.native(root)].map((p) => slash(p).toLowerCase()))];
const inWorld = (p) => typeof p === "string" && ROOTS.some((r) => slash(p).toLowerCase().startsWith(r));
const denied = () => Object.assign(new Error("denied for this row"), { code: "EPERM" });

/** `work` with every read of a path under the temp root passed to `fails(name, path)`; true fails that one read. */
async function failingReads(fails, work) {
  const names = ["lstatSync", "statSync", "openSync", "readFileSync", "readdirSync", "readSync", "fstatSync"];
  const real = Object.fromEntries(names.map((k) => [k, fs[k]]));
  const native = fs.realpathSync.native;
  const fds = new Map();
  const guard = (name, fn) => (p, ...rest) => {
    const file = name === "readSync" || name === "fstatSync" ? fds.get(p) : p;
    // A write is no read: what is written beside the judgement is another matter.
    const writes = name === "openSync" && typeof rest[0] === "string" && /[wa]/.test(rest[0]);
    if (inWorld(file) && !writes && fails(name, file)) throw denied();
    const got = fn(p, ...rest);
    if (name === "openSync") { if (inWorld(p) && !writes) fds.set(got, p); else fds.delete(got); }
    return got;
  };
  for (const k of names) fs[k] = guard(k, real[k]);
  fs.realpathSync.native = guard("realpath", native);
  try { return await work(); }
  finally {
    Object.assign(fs, real);
    fs.realpathSync.native = native;
  }
}
/** The nth read `name` of `file` fails, once; `n` of 0: every one. */
const nth = (name, file, count, work) => {
  let seen = 0;
  return failingReads((op, p) => op === name && path.resolve(p) === path.resolve(file) && (++seen === count || count === 0), work);
};

const RECIPE = /rename this folder aside|delete |sparse-checkout/;
const recipe = (why) => RECIPE.test(why ?? "");
const begunTold = (told) => told !== null && (told.unfinished !== undefined && told.unfinished !== false || told.kind === "unfinished");

// ── the k-th read fails once ─────────────────────────────────────────────────────────────────────────────
const STATES = {
  "a healthy folder with a staged version": () => {
    const w = sparseWorld();
    put(w.wt, "src/staged.txt", "staged\n");
    git(w.wt, "add", "src/staged.txt");
    return { w };
  },
  "an unfinished restore with a cut-off file": () => {
    const w = sparseWorld();
    git(w.wt, "sparse-checkout", "disable");
    fs.writeFileSync(marker(w), "restoring\n[\"evidence/1.log\"]");
    put(w.wt, "evidence/1.log", "o");
    return { w, unfinished: true };
  },
  ".git gone": () => {
    const w = sparseWorld();
    fs.rmSync(w.pointer);
    return { w };
  },
  ".git leading to another sparse folder's entry": () => {
    const b = sparseWorld();
    const w = sparseWorld(b.repo);
    point(w.pointer, b.gitDir);
    return { w };
  },
  "a .git directory beside its own marked entry": () => {
    const w = sparseWorld();
    fs.rmSync(w.pointer);
    fs.mkdirSync(w.pointer);
    return { w };
  },
  "its own marked entry naming another folder": () => {
    const w = sparseWorld();
    fs.writeFileSync(path.join(w.gitDir, "gitdir"), `${slash(path.join(root, "elsewhere", ".git"))}\n`);
    return { w };
  },
};
for (const [state, make] of Object.entries(STATES)) {
  for (const spelled of ["as git spells it", "through a junction"]) {
    const made = make();
    const w = spelled === "through a junction" ? linked(made.w) : made.w;
    const name = `${state}, ${spelled}`;
    for (const [who, judge] of [["the kickoff", ask], ["the restore", restore]]) {
      let counter = 0;
      const base = await failingReads(() => { counter++; return false; }, () => judge(w));
      const count = counter;
      const rearm = (got) => { if (who === "the restore" && got?.ok === true) cutAgain(made.w); };
      rearm(base);
      const same = (got) => JSON.stringify(got) === JSON.stringify(base);
      const wrong = [];
      let differing = 0;
      for (let k = 1; k <= count; k++) {
        let seen = 0, failed = "";
        const got = await failingReads((op, p) => (++seen === k ? ((failed = `${op} ${path.basename(path.dirname(p))}/${path.basename(p)}`), true) : false), () => judge(w));
        if (!same(got)) differing++;
        const why = got?.why;
        const bad = !same(got) && recipe(why) ? "a recipe"
          : made.unfinished && who === "the kickoff" && !begunTold(got) ? "the unfinished restore is not told"
          : who === "the restore" && got.ok === true && !full(made.w) ? "ok with a file missing"
          : who === "the restore" && made.unfinished && got.ok === true ? "ok although a file is cut off"
          : who === "the kickoff" && got === null && !full(made.w) ? "nothing told with a file missing"
          : null;
        if (bad) wrong.push(`k=${k} (${failed}): ${bad}: ${JSON.stringify(got).slice(0, 200)}`);
        rearm(got);
      }
      console.log(`      ${name} / ${who}: ${count} k, ${differing} answers differ from the one without a failure`);
      check(`${name}: ${who} with the k-th read failed once, for every k`, count > 0 && wrong.length === 0, `${wrong.length}: ${wrong.slice(0, 3).join(" ;; ")}`);
    }
  }
}

// ── review 9, by name ────────────────────────────────────────────────────────────────────────────────────
for (const spelled of ["as git spells it", "through a junction"]) {
  const made = STATES["an unfinished restore with a cut-off file"]().w;
  const w = spelled === "through a junction" ? linked(made) : made;
  const [op, file] = spelled === "through a junction" ? ["realpath", w.link] : ["openSync", path.join(w.gitDir, "gitdir")];
  const told = await nth(op, file, 1, () => ask(w));
  check(`B1a, ${spelled}: one failed ${op} of ${path.basename(file)} loses no warning of a cut-off file`,
    begunTold(told) && /begun to put files back|marker file cannot be read/.test(told.why ?? "begun to put files back"), JSON.stringify(told));
}
{
  const { w } = STATES["a healthy folder with a staged version"]();
  const got = await nth("openSync", path.join(w.gitDir, "gitdir"), 2, async () => ({ done: await restore(w) }));
  check("B1b: the second read of the own back-pointer failing prints no way out for a healthy folder",
    !recipe(got.done.why) && (got.done.ok !== true || full(w)), JSON.stringify(got));
}
for (const [what, op, file, count] of [
  ["one denied open of .git", "openSync", (w) => w.pointer, 1],
  ["one failed realpath of the git folder's parent", "realpath", (w) => path.dirname(w.gitDir), 1],
  ["the second failed realpath of it", "realpath", (w) => path.dirname(w.gitDir), 2],
  ["a realpath of it that fails every time", "realpath", (w) => path.dirname(w.gitDir), 0],
  ["an lstat of .git that fails every time", "lstatSync", (w) => w.pointer, 0],
]) {
  const { w } = STATES["a healthy folder with a staged version"]();
  const done = await nth(op, file(w), count, () => restore(w));
  const told = await nth(op, file(w), count, () => ask(w));
  check(`B2: ${what} on a healthy folder is "try again once", with no way out`,
    done.ok === false && !recipe(done.why) && /Try again once/.test(done.why) && (told === null ? false : !recipe(told.why)), JSON.stringify({ done, told }));
}

// ── the other points of review 9 ─────────────────────────────────────────────────────────────────────────
const zero = (w) => fs.writeFileSync(path.join(w.gitDir, "gitdir"), "\0".repeat(64));
const restoring = (w) => fs.writeFileSync(marker(w), "restoring\n[\"evidence/1.log\"]");
/** The files of the markers opened while `work` ran. */
async function markersOpened(work) {
  const open = fs.openSync;
  const opened = new Set();
  fs.openSync = (p, ...rest) => {
    if (typeof p === "string" && p.endsWith("loom-review-sparse")) opened.add(path.resolve(p));
    return open(p, ...rest);
  };
  try { return { value: await work(), opened: [...opened] }; } finally { fs.openSync = open; }
}
const failingGit = (w, error) => () => ({ raw: async () => { throw error; } });
{
  const w = sparseWorld();
  for (const x of [sparseWorld(w.repo), sparseWorld(w.repo), sparseWorld(w.repo)]) { restoring(x); zero(x); }
  const { value, opened } = await markersOpened(() => restoreFullTree({ ...sparseRestoreInput(w.repo, w.wt), gitFactory: failingGit(w, new CanonicalGitWorktreeIdentityRefusal("another identity")) }));
  check("S1: a sound sparse folder opens its own marker and no other, and strangers' notes do not speak",
    opened.length === 1 && opened[0] === path.resolve(marker(w)) && /Loom changed nothing/.test(value.why), `${opened.length} ${value.why?.slice(0, 400)}`);
}
{
  const b = sparseWorld();
  const a = sparseWorld(b.repo);
  restoring(a);
  fs.writeFileSync(path.join(a.gitDir, "gitdir"), `${slash(b.pointer)}\n`);
  const done = await restore(a);
  check("S2: .git leads to a marked entry that names another folder and says a restore began: 'may have begun'",
    done.ok === false && /Loom may have begun to put files back/.test(done.why) && !/changed nothing/.test(done.why), done.why);
}
{
  const w = sparseWorld();
  git(w.wt, "sparse-checkout", "disable");
  restoring(w);
  zero(w);
  const told = await ask(w);
  const text = composeWorkerStartupPrompt("", "K", "/wt", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, told);
  check("'may have begun' is told at the kickoff, to the worker too", told?.unfinished === "may" && /may not have finished/.test(text) && /CUT OFF/.test(text), `${JSON.stringify(told)} ${text}`);
  const done = await restore(w);
  check("S4: the reason for the worker holds no step, and says that files may be cut off",
    done.ok === false && /may have begun/.test(done.reason) && !/rename|delete|`git|change nothing|Try again/.test(done.reason), done.reason);
}
{
  const w = sparseWorld();
  const plain = new CanonicalGitCommondirRefusal(`"${w.pointer}" does not resolve to an existing directory.`);
  const found = new CanonicalGitCommondirRefusal(`"x" carries its own "commondir" file.`);
  const said = async (error) => (await readNotOnDisk({ repoPath: w.repo, worktreePath: w.wt, refTimeoutMs: 30_000, gitFactory: failingGit(w, error) }))?.why ?? "";
  const without = await said(plain), with_ = await said(found);
  check("S4: the sentence about a planted pointer is left out where none was found", !/commondir pointer|planted/.test(without) && /Do not retry/.test(without), without);
  check("S4: ...and passed on where one was", /remove the planted commondir pointer/.test(with_), with_);
  check("M4: one full stop after the reason", with_ !== "" && !/\.\./.test(with_.replace(/\.\.\./g, "")) && !/\.\./.test(without), `${with_} ${without}`);
}
{
  const w = sparseWorld();
  zero(w);
  const gone = await ask(w);
  fs.writeFileSync(path.join(w.gitDir, "gitdir"), `${slash(w.pointer)}\n`);
  const told = await nth("openSync", w.pointer, 0, () => ask(w));
  check("M2: the kickoff's text says to look again with the next recycle, not to try again", /Look again with the next recycle/.test(told?.why ?? "") && !/Try again once/.test(told.why) && !/Try again once/.test(gone?.why ?? ""), JSON.stringify(told));
}
{
  const held = sparseWorld();
  const stuck = sparseWorld(held.repo);
  zero(held);
  const locks = () => ({ raw: async (args) => {
    if (args[0] !== "sparse-checkout") return gitFactory(stuck.wt).raw(args);
    fs.writeFileSync(path.join(stuck.gitDir, "index.lock"), "");
    throw new Error("fatal: Unable to create index.lock");
  } });
  const done = await restoreFullTree({ ...sparseRestoreInput(stuck.repo, stuck.wt), gitFactory: locks });
  check("M3: beside 'change nothing' no step stands", done.ok === false && /change nothing/.test(done.why) && !/delete |and retry/.test(done.why), done.why);
}

// ── card ba4a3a35: a listing of tracked files that holds no file is no answer, and the marker stays ──────
{
  /** Real git, except that the `k`-th `ls-files -v` exits 0 with nothing. */
  const silentListing = (w, k) => {
    let listed = 0;
    return () => ({ raw: async (args) => (args[0] === "ls-files" && args[1] === "-v" && ++listed === k ? "" : gitFactory(w.wt).raw(args)) });
  };
  const w = sparseWorld();
  const unasked = await readNotOnDisk({ repoPath: w.repo, worktreePath: w.wt, refTimeoutMs: 30_000, gitFactory: silentListing(w, 1) });
  check("silent listing, the warning: no answer, never 'nothing is left out'",
    unasked?.state === "unknown" && unasked.kind === "no-answer" && /git listed no file/.test(unasked.why), JSON.stringify(unasked));
  for (const [when, k] of [["before", 1], ["after", 2]]) {
    const held = sparseWorld();
    const done = await restoreFullTree({ ...sparseRestoreInput(held.repo, held.wt), gitFactory: silentListing(held, k) });
    check(`silent listing ${when} the write: the restore is refused and the marker stays`,
      done.ok === false && /git listed no file/.test(done.why) && fs.existsSync(marker(held)), JSON.stringify(done));
    check(`silent listing ${when} the write, control: asked again with git alive, the folder is restored`,
      (await restore(held)).ok === true && !fs.existsSync(marker(held)) && fs.existsSync(path.join(held.wt, "evidence/1.log")));
  }
}

// ── review 10, by name: one damage and one failed read, and nothing turns into "ok" ──────────────────────
{
  const asDirectory = () => {
    const w = sparseWorld();
    fs.rmSync(w.pointer);
    fs.mkdirSync(w.pointer);
    return w;
  };
  const apart = () => {
    const w = sparseWorld();
    fs.writeFileSync(path.join(w.gitDir, "gitdir"), `${slash(path.join(root, "elsewhere", ".git"))}\n`);
    return w;
  };
  const junction = linked(asDirectory());
  for (const [what, w, op, file] of [
    ["(a) a .git directory, the own back-pointer fails", asDirectory(), "openSync", (w) => path.join(w.gitDir, "gitdir")],
    ["(a) a .git directory through a junction, the parent's realpath fails", junction, "realpath", (w) => w.link],
    ["(b) a .git directory, the main checkout's .git cannot be looked at", asDirectory(), "statSync", (w) => path.join(w.repo, ".git")],
    ["(c) .git leads to the own marked entry, which names another folder, and its marker cannot be looked at", apart(), "lstatSync", (w) => marker(w)],
  ]) {
    const sound = await restore(w);
    const done = await nth(op, file(w), 1, () => restore(w));
    const told = await nth(op, file(w), 1, () => ask(w));
    // No way out appears that was not there without the failure.
    // (b) is not a doubt: where the disk cannot tell the root git is asked, and the answer is the one without the failure.
    check(`B2 ${what}: refused and told, another try asked for or the same answer`,
      sound.ok === false && done.ok === false && told !== null && (done.why === sound.why ? what.startsWith("(b)") : !recipe(done.why) && /Try again once/.test(done.why)), JSON.stringify({ done, told }));
  }
}
{
  const w = sparseWorld();
  const said = async (text) => (await readNotOnDisk({ repoPath: w.repo, worktreePath: w.wt, refTimeoutMs: 30_000, gitFactory: failingGit(w, new CanonicalGitCommondirRefusal(text)) }))?.why ?? "";
  const unread = await said(`"${w.pointer}" is a .git FILE that cannot be read (unreadable), so its gitdir pointer cannot be verified.`);
  check("S2: a refusal that says something cannot be read asks for another try, and not 'do not retry'", /^Look again with the next recycle/.test(unread) && !/Do not retry|do not retry/.test(unread), unread);
  const closed = await said(`cannot be compared because "${w.pointer}" cannot be opened as a bounded regular file (unreadable)`);
  check("review 11 S1: so does one that says something cannot be opened", /^Look again with the next recycle/.test(closed) && !/Do not retry|do not retry/.test(closed), closed);
  fs.writeFileSync(marker(w), "restoring\n[\"evidence/1.log\"]");
  fs.rmSync(w.pointer);
  const unreadMarker = await nth("openSync", marker(w), 1, () => restore(w));
  check("review 11 S2: a marker's text that cannot be read still says that files may be cut off",
    unreadMarker.ok === false && /may have begun/.test(unreadMarker.why) && /may have begun/.test(unreadMarker.reason), JSON.stringify(unreadMarker));
  fs.writeFileSync(w.pointer, `gitdir: ${slash(w.gitDir)}\n`);
  const found = await said(`"x" carries its own "commondir" file.`);
  check("S3: the words 'nothing changed' are cut out of a passed-on refusal beside an earlier write",
    found.startsWith("canonical repo redirected — refusing: \"x\" carries its own \"commondir\" file. A worker-plantable") && !/nothing changed/.test(found), found);
}

// ── the disk changes while the picture is taken ──────────────────────────────────────────────────────────
/** `change` run once, just before the first `name` of `file`: what stands before it was read at an earlier moment. */
function changing(name, file, change, work) {
  let done = false;
  return failingReads((op, p) => {
    if (!done && op === name && path.resolve(p) === path.resolve(file)) { done = true; change(); }
    return false;
  }, work);
}
for (const [what, name, file, change] of [
  ["its entry is pruned after the listing, before .git is read", "openSync", (w) => w.pointer, (w) => fs.rmSync(w.gitDir, { recursive: true })],
  ["its .git goes between the lstat and the read", "openSync", (w) => w.pointer, (w) => fs.rmSync(w.pointer)],
  [".git comes to name an entry made after the listing", "openSync", (w) => w.pointer, (w) => point(w.pointer, beside(w.repo).gitDir)],
]) {
  const w = sparseWorld();
  const done = await changing(name, file(w), () => change(w), () => restore(w));
  check(`changed while looking, ${what}: no way out, try again`, done.ok === false && !recipe(done.why) && /Try again once/.test(done.why), JSON.stringify(done));
}
{
  // The marker goes (a restore beside it) after it was seen and before it is asked: in a folder that gets a way out.
  const w = sparseWorld();
  fs.rmSync(w.pointer);
  const done = await changing("openSync", marker(w), () => fs.rmSync(marker(w)), () => restore(w));
  check("changed while looking, the marker goes before it is asked: no way out", done.ok === false && !recipe(done.why) && /Try again once/.test(done.why), JSON.stringify(done));
}

{
  // `git worktree prune` removes the whole `worktrees` folder with its last entry.
  const w = sparseWorld();
  const done = await changing("openSync", w.pointer, () => fs.rmSync(path.dirname(w.gitDir), { recursive: true }), () => restore(w));
  check("changed while looking, git's worktrees folder goes with its last entry: no way out, try again", done.ok === false && !recipe(done.why) && /Try again once/.test(done.why), JSON.stringify(done));
}

// ── review 11: two entries name one folder, one as Loom spells it, one by its real path ────────────────────
/** Loom spells the folder through a junction, its own entry too; a second entry names it by its real path. */
function twoSpellings() {
  const own = sparseWorld();
  const w = linked(own);
  const second = beside(own.repo);
  fs.writeFileSync(path.join(own.gitDir, "gitdir"), `${slash(path.join(w.wt, ".git"))}\n`);
  fs.writeFileSync(path.join(second.gitDir, "gitdir"), `${slash(path.join(fs.realpathSync.native(own.wt), ".git"))}\n`);
  return { w, second };
}
for (const [what, damage] of [
  ["own entry marked, a second one names the folder too", () => {}],
  ["own entry unmarked, the second one marked and a restore begun", (w, second) => {
    fs.rmSync(marker(w));
    restoring(second);
    fs.rmSync(path.join(w.wt, "evidence"), { recursive: true, force: true });
  }],
  [".git gone, one marked and one unmarked entry name the folder", (w) => fs.rmSync(w.pointer)],
]) {
  const { w, second } = twoSpellings();
  damage(w, second);
  const sound = await restore(w);
  const done = await nth("realpath", w.link, 1, () => restore(w));
  const told = await nth("realpath", w.link, 1, () => ask(w));
  check(`review 11, ${what}: one failed real path of the parent is "try again once", with no way out`,
    sound.ok === false && done.ok === false && /Try again once/.test(done.why) && !recipe(done.why) && !full(w) && told !== null && !recipe(told.why),
    JSON.stringify({ sound, done, told }));
}
// The name is compared before the parent: an entry of another name needs no real path to say no, also where the
// parent's real path fails every time.
for (const marked of [false, true]) {
  const repo = newRepo();
  const [w, other] = marked ? [sparseWorld(repo), beside(repo)] : [beside(repo), sparseWorld(repo)];
  fs.writeFileSync(path.join(w.gitDir, "gitdir"), `${slash(w.pointer)}\n`);
  const told = await nth("realpath", path.dirname(w.wt), 0, () => ask(w));
  const done = await nth("realpath", path.dirname(w.wt), 0, () => restore(w));
  check(marked
    ? "a parent that never resolves: a marked folder beside another worktree is restored"
    : "a parent that never resolves: an ordinary folder beside another folder's marked entry is left alone",
  done.ok === true && (marked ? full(w) && told?.state === "missing" : told === null) && other.gitDir !== w.gitDir,
  JSON.stringify({ done, told }));
}

{
  const w = beside(newRepo());
  const done = await nth("lstatSync", marker(w), 1, () => restore(w));
  check("review 11 S2, control: one failed look for an ordinary folder's marker claims no cut-off files",
    done.ok === false && /Try again once/.test(done.why) && !/cut off/.test(done.why), JSON.stringify(done));
  // Every time: the open begins with the same look, so the marker is never seen and never read.
  const lasting = await nth("lstatSync", marker(w), 0, () => restore(w));
  const told = await nth("lstatSync", marker(w), 0, () => ask(w));
  check("review 12 S1: a marker nobody ever saw claims nothing, also where the look fails for good",
    lasting.ok === false && !/cut off/.test(lasting.why) && !/cut off/.test(lasting.reason) && !/cut off/.test(told?.why ?? "cut off"), JSON.stringify({ lasting, told }));
}

// ── a repository on a mapped network drive: git writes the share's name, Loom spells the drive letter ──────
// Windows only: elsewhere `//server/share` is a plain path and one folder has no drive letter beside a share name.
if (process.platform !== "win32") console.log("SKIP  mapped drive: a share and its drive letter exist on Windows only");
else {
  const SHARE = "//loom-unc.invalid/share";
  /** `work` with the temp root standing for the share: its real path is the share's, and the share's paths read it. */
  async function mapped(work) {
    const names = ["lstatSync", "statSync", "openSync", "readFileSync", "readdirSync"];
    const real = Object.fromEntries(names.map((k) => [k, fs[k]]));
    const native = fs.realpathSync.native;
    const local = (p) => (typeof p === "string" && slash(p).startsWith(SHARE) ? path.join(root, slash(p).slice(SHARE.length)) : p);
    for (const k of names) fs[k] = (p, ...rest) => real[k](local(p), ...rest);
    fs.realpathSync.native = (p, ...rest) => {
      const got = native(local(p), ...rest);
      return inWorld(got) ? `\\\\loom-unc.invalid\\share\\${path.relative(fs.realpathSync(root), got)}` : got;
    };
    try { return await work(); }
    finally {
      Object.assign(fs, real);
      fs.realpathSync.native = native;
    }
  }
  const shared = (p) => `${SHARE}/${slash(path.relative(root, p))}`;
  const w = sparseWorld();
  point(w.pointer, shared(w.gitDir));
  fs.writeFileSync(path.join(w.gitDir, "gitdir"), `${shared(w.pointer)}\n`);
  const listing = { gitFactory: () => ({ raw: async (args) => (args[1] === "-v" ? "S evidence/1.log\0H src/a.txt\0" : "") }) };
  const asked = () => readNotOnDisk({ repoPath: w.repo, worktreePath: w.wt, refTimeoutMs: 30_000, ...listing });
  const restored = () => restoreFullTree({ ...sparseRestoreInput(w.repo, w.wt), ...listing });
  const onceAtMain = (work) => mapped(() => nth("realpath", w.repo, 1, work));
  const sound = await mapped(asked);
  check("mapped drive, control: a healthy folder is asked and answers", sound?.state === "missing", JSON.stringify(sound));
  const done = await onceAtMain(restored);
  const told = await onceAtMain(asked);
  check("mapped drive: one failed real path of the main checkout is 'try again once', with no way out",
    done.ok === false && !recipe(done.why) && /Try again once/.test(done.why) && !recipe(told?.why), JSON.stringify({ done, told }));
  point(w.pointer, "//other.invalid/share/x");
  const foreign = await mapped(restored);
  check("mapped drive, control: a pointer that is really on another share stays 'no', with the way out",
    foreign.ok === false && /another share|own share/.test(foreign.why) && recipe(foreign.why), foreign.why);
}

// ── the judgement's module reads nothing ─────────────────────────────────────────────────────────────────
{
  const module = new URL("../dist/git/review-verdict.js", import.meta.url);
  const built = fs.existsSync(module) ? fs.readFileSync(module, "utf8") : "";
  const from = [...built.matchAll(/^\s*(?:import|export)\b[^\n]*?from\s+"([^"]+)"|\bimport\(\s*"([^"]+)"|\brequire\(\s*"([^"]+)"/gm)].map((m) => m[1] ?? m[2] ?? m[3]);
  check("review-verdict imports node:path and nothing else", from.join() === "node:path", from.join());
}

// ── everything after the picture is a function of the picture ────────────────────────────────────────────
{
  const admin = await import("../dist/git/worktree-admin.js");
  const verdicts = await import("../dist/git/review-verdict.js").catch(() => null);
  const w = sparseWorld();
  const other = sparseWorld(w.repo);
  fs.rmSync(w.pointer);
  zero(other);
  const picture = admin.takePicture?.(w.repo, w.wt, path.dirname(w.gitDir), { notice: true });
  let said = null;
  const touched = [];
  if (picture && verdicts) {
    await failingReads((op, p) => (touched.push(`${op} ${p}`), true), () => {
      const verdict = verdicts.classify(picture);
      const earlier = verdicts.earlierWrite(picture);
      said = [verdict.kind, verdicts.secondFolder(picture), verdicts.askedMarkers(picture), verdicts.advise(picture, verdict.state, earlier.wrote, verdict.again).text];
    });
  }
  check("verdict, second folder, earlier write and texts read nothing: every read fails and none is made", said?.[0] === "refused" && touched.length === 0, `${JSON.stringify(said)?.slice(0, 200)} ${touched.slice(0, 3).join(" | ")}`);
  // ...and a refused restore reads the disk no more than finding the git folder and taking the picture do.
  const reads = async (work) => { let count = 0; await failingReads(() => (count++, false), work); return count; };
  const root_ = path.dirname(w.gitDir);
  const found = await reads(() => admin.adminRootOnDisk(w.repo));
  const taken = await reads(() => admin.takePicture?.(w.repo, w.wt, root_));
  const whole = await reads(() => restore(w));
  check("a refused restore makes no read beyond the picture's: nothing is asked a second time", taken > 0 && whole === found + taken, `find=${found} picture=${taken} restore=${whole}`);
}

finishAndExit(failures);
