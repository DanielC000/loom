import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A redirect planted in `config.worktree` is refused at every door that refuses it in `config` (decision
// f6e67afa). Both files, the same planted line, the same answer. REAL git on temp repos; no daemon.
// Run: 1) pnpm build, 2) node test/config-worktree-redirect.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("loom-cwr-home-");
requireHermeticEnv();

const wtLib = await import("../dist/git/worktrees.js");
const top = await import("../dist/git/toplevel.js");
const reader = await import("../dist/git/reader.js");
const { GitWriter } = await import("../dist/git/writer.js");
const vault = await import("../dist/vault/versioner.js");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : `  -- ${detail}`}`);
  if (!cond) failures++;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fwd = (p) => p.replace(/\\/g, "/");
const put = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const root = mkdtempManaged("loom-cwr-");
let n = 0;

function initRepo(dir, ...flags) {
  git(root, "init", "-q", ...flags, dir);
  git(dir, "config", "user.email", "cwr@loom");
  git(dir, "config", "user.name", "cwr");
  put(dir, "a.md", "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
}
/** Set `key` in `<gitDir>/config`, or in its config.worktree with the extension turned on. */
function plant(gitDir, where, key, value) {
  const config = path.join(gitDir, "config");
  if (where === "config") git(root, "config", "--file", config, key, value);
  else {
    git(root, "config", "--file", config, "extensions.worktreeConfig", "true");
    git(root, "config", "--file", path.join(gitDir, "config.worktree"), key, value);
  }
}
const other = () => { const d = path.join(root, `other-${++n}`); fs.mkdirSync(d); return d; };
const commits = (gitDir) => Number(git(root, "--git-dir", gitDir, "rev-list", "--count", "HEAD"));

/** A repo with its git data in `<host>/.git/modules/sub`, shaped like a submodule checkout. */
function submodule() {
  const host = path.join(root, `host-${++n}`);
  initRepo(host);
  const gitDir = path.join(host, ".git", "modules", "sub");
  const sub = path.join(host, "sub");
  fs.mkdirSync(path.dirname(gitDir), { recursive: true });
  initRepo(sub, `--separate-git-dir=${gitDir}`);
  plant(gitDir, "config", "core.worktree", "../../../sub");
  return { sub, gitDir };
}

for (const where of ["config", "config.worktree"]) {
  // ── the main checkout: the doors that ask git (they refused before; this pins both files) ──────────────
  const repo = path.join(root, `main-${++n}`);
  initRepo(repo);
  git(repo, "branch", "side");
  plant(path.join(repo, ".git"), where, "core.worktree", fwd(other()));
  let cut = "cut";
  try { await wtLib.createWorktree(repo, "p", `t${++n}-0000-0000-0000-000000000000`); } catch (e) { cut = e.message; }
  check(`[${where}] createWorktree refuses`, /resolves the work tree/.test(cut), cut);
  const merged = await wtLib.mergeBranch(repo, "side", "x");
  check(`[${where}] mergeBranch refuses`, merged.ok === false && /core\./.test(merged.reason ?? ""), merged.reason);
  check(`[${where}] reader.verifiedToplevel says redirected`, (await reader.verifiedToplevel(repo)).kind === "redirected");
  const made = await new GitWriter(repo).createBranch("made");
  check(`[${where}] GitWriter refuses`, made.ok === false, JSON.stringify(made));

  // ── a submodule-shaped git dir: toplevel.ts reads the file itself ──────────────────────────────────────
  const s = submodule();
  check(`[${where}] control: the unplanted submodule shape is accepted`, (await top.readDotGit(s.sub)).kind === "ok");
  const v = new vault.VaultVersioner(s.sub, 600_000);
  await v.start();
  plant(s.gitDir, where, "core.worktree", fwd(other()));
  check(`[${where}] readDotGit calls the redirected submodule foreign`, (await top.readDotGit(s.sub)).kind === "foreign");
  put(s.sub, "note.md", "n\n");
  const flushed = v.flushSync();
  check(`[${where}] the shutdown flush does not commit it`, flushed === false && commits(s.gitDir) === 1, `flushed=${flushed} commits=${commits(s.gitDir)}`);
  await v.stop();

  // ── core.bare: "is core.bare the one reason" must see a core.worktree in either file ───────────────────
  const dir = path.join(root, `ptr-${++n}`), gitDir = path.join(root, `ptr-${n}.git`);
  initRepo(dir, `--separate-git-dir=${gitDir}`);
  git(dir, "config", "core.bare", "true");
  check(`[${where}] control: core.bare alone is the one reason`, (await top.judge(top.deniedOnlyByBareSteps(gitDir))) === true);
  plant(gitDir, where, "core.worktree", fwd(other()));
  check(`[${where}] a planted core.worktree is a second reason`, (await top.judge(top.deniedOnlyByBareSteps(gitDir))) === false);

  // ── extensions.refStorage (git 2.54+ follows it; Loom refuses it whatever git runs here) ───────────────
  const rs = path.join(root, `ref-${++n}`);
  initRepo(rs);
  check(`[${where}] control: the repo is accepted`, (await top.readDotGit(rs)).kind === "ok");
  plant(path.join(rs, ".git"), where, "extensions.refStorage", "files:///elsewhere");
  check(`[${where}] a redirected ref storage is not accepted`, (await top.readDotGit(rs)).kind === "unchecked");
}

// git ignores `extensions.*` in config.worktree, so a `files` there does not take back what `config` says.
{
  const rs = path.join(root, `ref-${++n}`);
  initRepo(rs);
  plant(path.join(rs, ".git"), "config", "extensions.refStorage", "files:///elsewhere");
  plant(path.join(rs, ".git"), "config.worktree", "extensions.refStorage", "files");
  check("a redirected ref storage in config stays refused when config.worktree says files", (await top.readDotGit(rs)).kind === "unchecked");
}

// The first sparse cut MOVES these two keys into config.worktree (git's own doing): the repo is judged as before.
const cutSparse = (from) => {
  const wt = path.join(root, `wt-${++n}`);
  git(root, ...from, "worktree", "add", "-q", "--no-checkout", wt, "-b", `review-${n}`);
  git(wt, "sparse-checkout", "set", "--no-cone", "/*");
};
const holds = (file, key) => { try { return git(root, "config", "--file", file, "--get", key) !== ""; } catch { return false; } };
const movedTo = (gitDir, key) => !holds(path.join(gitDir, "config"), key) && holds(path.join(gitDir, "config.worktree"), key);
{
  const m = submodule();
  cutSparse(["-C", m.sub]);
  check("control: the cut moved core.worktree out of config", movedTo(m.gitDir, "core.worktree"));
  check("a submodule cut sparse is still accepted", (await top.readDotGit(m.sub)).kind === "ok" && (await reader.verifiedToplevel(m.sub)).kind === "repo");
  git(root, "config", "--file", path.join(m.gitDir, "config.worktree"), "core.worktree", fwd(other()));
  check("...and a redirect planted where the key now is stays foreign", (await top.readDotGit(m.sub)).kind === "foreign");
}
{
  const dir = path.join(root, `bare-${++n}`), gitDir = path.join(root, `bare-${n}.git`);
  initRepo(dir, `--separate-git-dir=${gitDir}`);
  git(dir, "config", "core.bare", "true");
  cutSparse(["--git-dir", gitDir]);
  check("control: the cut moved core.bare out of config", movedTo(gitDir, "core.bare"));
  check("core.bare in config.worktree is still the one reason", (await top.judge(top.deniedOnlyByBareSteps(gitDir))) === true);
}

// A link at config.worktree is never followed, even to a harmless local file.
{
  const l = submodule();
  git(root, "config", "--file", path.join(l.gitDir, "config"), "extensions.worktreeConfig", "true");
  const own = path.join(l.gitDir, "config.worktree");
  const target = path.join(root, `linked-${++n}`);
  // win32 makes no file links without a special right: a junction to a local folder is a link all the same.
  if (process.platform === "win32") {
    fs.mkdirSync(target);
    fs.symlinkSync(target, own, "junction");
  } else {
    fs.writeFileSync(target, "[core]\n\tbare = false\n");
    fs.symlinkSync(target, own, "file");
  }
  {
    const followed = [];
    const real = { statSync: fs.statSync, openSync: fs.openSync, readFileSync: fs.readFileSync };
    for (const [name, fn] of Object.entries(real)) {
      fs[name] = (p, ...rest) => {
        // An open with O_NOFOLLOW (the bounded reader's) does not follow; anything else on this path does.
        const flags = typeof rest[0] === "number" ? rest[0] : 0;
        if ((p === own && !(name === "openSync" && (flags & (fs.constants.O_NOFOLLOW ?? 0)) !== 0)) || p === target) followed.push(name);
        return fn(p, ...rest);
      };
    }
    let kind;
    try { kind = (await top.readDotGit(l.sub)).kind; }
    finally { Object.assign(fs, real); }
    check("a linked config.worktree is not accepted and nothing follows it", kind === "unchecked" && followed.length === 0, `${kind} ${followed.join()}`);
  }
}

// config.worktree is read bounded: one too large to take in is not judged.
{
  const o = submodule();
  git(root, "config", "--file", path.join(o.gitDir, "config"), "extensions.worktreeConfig", "true");
  put(o.gitDir, "config.worktree", `[core]\n\tbare = false\n${"# filler\n".repeat(40_000)}`);
  check("an oversized config.worktree is not accepted", (await top.readDotGit(o.sub)).kind === "unchecked");
}

// A file that is there and cannot be read refuses; git itself calls one "not set".
for (const name of ["config.worktree", "config"]) {
  const u = submodule();
  git(root, "config", "--file", path.join(u.gitDir, "config"), "extensions.worktreeConfig", "true");
  if (name === "config") fs.rmSync(path.join(u.gitDir, "config"));
  fs.mkdirSync(path.join(u.gitDir, name));
  check(`an unreadable ${name} is not accepted`, (await top.readDotGit(u.sub)).kind === "unchecked");
}
{
  const u = submodule();
  git(root, "config", "--file", path.join(u.gitDir, "config"), "extensions.worktreeConfig", "true");
  put(u.gitDir, "config.worktree", "[core\n bare");
  check("a config.worktree git cannot parse is not accepted", (await top.readDotGit(u.sub)).kind === "unchecked");
}

// git follows the includes of a config it reads on stdin, but not of one it reads by path: none is followed here.
{
  const extended = (gitDir) => git(root, "config", "--file", path.join(gitDir, "config"), "extensions.worktreeConfig", "true");
  const included = (gitDir, key, value) => {
    const file = path.join(root, `inc-${++n}`);
    git(root, "config", "--file", file, key, value);
    extended(gitDir);
    put(gitDir, "config.worktree", `[include]\n\tpath = ${fwd(file)}\n`);
  };
  const t = submodule();
  included(t.gitDir, "core.worktree", fwd(other()));
  check("an absolute include that sets core.worktree changes nothing", (await top.readDotGit(t.sub)).kind === "ok");

  const dir = path.join(root, `inc-ptr-${++n}`), gitDir = path.join(root, `inc-ptr-${n}.git`);
  initRepo(dir, `--separate-git-dir=${gitDir}`);
  included(gitDir, "core.bare", "true");
  check("an absolute include that sets core.bare changes nothing", (await top.judge(top.deniedOnlyByBareSteps(gitDir))) === false);

  const r = submodule();
  extended(r.gitDir);
  put(r.gitDir, "inc.cfg", "[core]\n\tbare = false\n");
  put(r.gitDir, "config.worktree", "[include]\n\tpath = inc.cfg\n");
  check("a relative include is not a refusal", (await top.readDotGit(r.sub)).kind === "ok");
}

// Without the extension git ignores config.worktree, and so does the judgement: a leftover file refuses nothing.
const s = submodule();
git(root, "config", "--file", path.join(s.gitDir, "config.worktree"), "core.worktree", fwd(other()));
check("a config.worktree git ignores (extension off) does not refuse", (await top.readDotGit(s.sub)).kind === "ok" && (await reader.verifiedToplevel(s.sub)).kind === "repo");

finishAndExit(failures);
