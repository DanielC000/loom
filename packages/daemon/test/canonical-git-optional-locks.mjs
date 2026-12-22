import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 1143e6c3 — a daemon READ-ONLY git call (`status`/`diff`) must never take git's OPTIONAL
// `.git/index.lock`: one killed while holding it (Windows `child.kill()` is `TerminateProcess`, so git
// cannot clean up) leaves a stale lock that blocks every later `git add`/`commit`.
//   (E1) prepareCanonicalEnv pins GIT_OPTIONAL_LOCKS=0 for an env-less call, overriding an ambient "1".
//   (E2) win32: a mixed-case ambient spelling is removed, so exactly one spelling survives.
//   (E3) readOnlyGitEnv pins it the same way and never mutates its base.
//   (B1) positive control: a RAW `git status` on a stat-dirty fixture REWRITES the index (so it took the lock).
//   (B2) canonicalGit(...).raw(["status"]) on the same fixture leaves the index bytes untouched.
//   (D0/D1/D2) porcelain `git diff` rewrites the index even with GIT_OPTIONAL_LOCKS=0 (positive control); canonicalGit's
//       diff.autoRefreshIndex=false config stops it for raw diff / diff([base]) / diffSummary([base]), output unchanged.
//   (S1) skills/assets-git-status.ts's execFileSync status (not routed through canonicalGit) leaves it untouched too.
//   (K1) positive control: a raw `git status` killed the instant its lock appears leaves the lock behind. The lock
//       window is held open by a stalling clean filter (no timing race; LOOM_TEST_K_FILTER_DELAY_MS=0 shrinks it to
//       prove K1 really fails when the kill cannot land inside the window).
//   (K2) the same status through canonicalGit's env never shows the lock at any point before it exits.
// RED/GREEN: revert git/bounded.ts's `GIT_OPTIONAL_LOCKS` pin in prepareCanonicalEnv, rebuild, re-run —
// (E1)/(E2)/(B2)/(K2) go RED. Likewise dropping `diff.autoRefreshIndex=false` from CANONICAL_GIT_CONFIG turns
// the four (D1) checks RED. `pnpm --filter @loom/daemon negative-control --help` scripts that cycle.
// Run: 1) build daemon (pnpm build), 2) node test/canonical-git-optional-locks.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-optlocks-home-");

const BOUNDED = await import("../dist/git/bounded.js");
const { prepareCanonicalEnv, readOnlyGitEnv, canonicalGit, GIT_OPTIONAL_LOCKS_KEY } = BOUNDED;

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const repo = mkdtempManaged("loom-optlocks-repo-");
const run = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).toString();
run("init", "-q");
run("config", "user.email", "ol@loom");
run("config", "user.name", "ol");
run("config", "core.autocrlf", "false");
const N = 3000;
for (let i = 0; i < N; i++) {
  const d = path.join(repo, "d" + (i % 30));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `f${i}.txt`), `x${i}\n`);
}
// tracked files under the pathspec skillAssetsGitStatus restricts its status to (a pathspec-limited status
// only refreshes matching entries, so without these S1b would pass vacuously)
const skillsDir = path.join(repo, "packages", "daemon", "assets", "skills", "demo");
fs.mkdirSync(skillsDir, { recursive: true });
for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(skillsDir, `s${i}.md`), `s${i}\n`);
run("add", "-A");
run("commit", "-q", "-m", "init");

const indexPath = path.join(repo, ".git", "index");
const lockPath = path.join(repo, ".git", "index.lock");
const indexHash = () => crypto.createHash("sha1").update(fs.readFileSync(indexPath)).digest("hex");
/** Same content, new mtimes: every index entry is stat-stale, so a plain `status` must refresh + rewrite it. */
let bump = 0;
function makeStatStale() {
  bump++;
  const t = new Date(Date.now() + bump * 5000);
  for (const d of fs.readdirSync(repo)) {
    if (!d.startsWith("d")) continue;
    for (const f of fs.readdirSync(path.join(repo, d))) fs.utimesSync(path.join(repo, d, f), t, t);
  }
  for (const f of fs.readdirSync(skillsDir)) fs.utimesSync(path.join(skillsDir, f), t, t);
}
const ambientWithout = (() => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.toUpperCase() === GIT_OPTIONAL_LOCKS_KEY) delete e[k]; return e; })();

// ---- (E) env shape --------------------------------------------------------------------------------------
{
  const e1 = prepareCanonicalEnv(undefined, repo);
  check("E1a: env-less prepareCanonicalEnv pins GIT_OPTIONAL_LOCKS=0", e1[GIT_OPTIONAL_LOCKS_KEY] === "0");
  const e1b = prepareCanonicalEnv({ ...ambientWithout, GIT_OPTIONAL_LOCKS: "1" }, repo);
  check("E1b: an explicit ambient GIT_OPTIONAL_LOCKS=1 is overridden to 0", e1b[GIT_OPTIONAL_LOCKS_KEY] === "0");
  if (process.platform === "win32") {
    const e2 = prepareCanonicalEnv({ ...ambientWithout, Git_Optional_Locks: "1" }, repo);
    const spellings = Object.keys(e2).filter((k) => k.toUpperCase() === GIT_OPTIONAL_LOCKS_KEY);
    check("E2: win32 mixed-case spelling removed, exactly one spelling survives, value 0", spellings.length === 1 && e2[spellings[0]] === "0");
  } else {
    console.log("SKIP  E2: win32-only (env names are case-insensitive there)");
  }
  const base = { ...ambientWithout, GIT_OPTIONAL_LOCKS: "1", FOO: "bar" };
  const e3 = readOnlyGitEnv(base);
  check("E3: readOnlyGitEnv pins 0, keeps other keys, never mutates base", e3[GIT_OPTIONAL_LOCKS_KEY] === "0" && e3.FOO === "bar" && base.GIT_OPTIONAL_LOCKS === "1");
}

// ---- (B) behavioural: does a status rewrite the index? ---------------------------------------------------
{
  makeStatStale();
  const before = indexHash();
  execFileSync("git", ["-C", repo, "status", "--porcelain"], { stdio: "pipe", env: ambientWithout });
  const afterRaw = indexHash();
  check("B1 (positive control): a raw `git status` on a stat-stale index REWRITES it (took the lock)", afterRaw !== before);

  makeStatStale();
  const before2 = indexHash();
  const git = canonicalGit(repo, 15_000, undefined, undefined, undefined, repo);
  await git.raw(["status", "--porcelain"]);
  check("B2: canonicalGit status on a stat-stale index leaves the index bytes untouched (took no lock)", indexHash() === before2);
}

// ---- (D) porcelain `git diff` refreshes the index too — GIT_OPTIONAL_LOCKS does NOT cover it; CANONICAL_GIT_CONFIG's
// diff.autoRefreshIndex=false does. Same index-hash technique, positive control first.
{
  const baseSha = run("rev-parse", "HEAD").trim();
  const rawDiffs = { "diff": ["diff"], "diff HEAD": ["diff", "HEAD"], "diff --stat <base>": ["diff", "--stat", baseSha] };
  for (const [name, args] of Object.entries(rawDiffs)) {
    makeStatStale();
    const before = indexHash();
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", env: { ...ambientWithout, GIT_OPTIONAL_LOCKS: "0" } });
    check(`D0 (positive control): raw \`git ${name}\` even WITH GIT_OPTIONAL_LOCKS=0 rewrites a stat-stale index`, indexHash() !== before);
  }
  const git = canonicalGit(repo, 15_000, undefined, undefined, undefined, repo);
  const viaCanonical = {
    "raw(['diff'])": () => git.raw(["diff"]),
    "raw(['diff','HEAD'])": () => git.raw(["diff", "HEAD"]),
    "diff([base])": () => git.diff([baseSha]),
    "diffSummary([base])": () => git.diffSummary([baseSha]),
  };
  for (const [name, call] of Object.entries(viaCanonical)) {
    makeStatStale();
    const before = indexHash();
    await call();
    check(`D1: canonicalGit ${name} on a stat-stale index leaves the index bytes untouched (took no lock)`, indexHash() === before);
  }
  // Output unchanged by the config: one real edit among stat-stale files → exactly that one file in the stat.
  fs.writeFileSync(path.join(repo, "d1", "f1.txt"), "CHANGED\n");
  makeStatStale();
  fs.writeFileSync(path.join(repo, "d1", "f1.txt"), "CHANGED\n");
  const summary = await git.diffSummary([baseSha]);
  check("D2: diffSummary through canonicalGit reports exactly the one real change (no stat-only phantom entries)", summary.files.length === 1 && summary.files[0].file.endsWith("f1.txt"));
  const patch = await git.diff([baseSha]);
  check("D2b: diff patch through canonicalGit carries only the real edit", patch.includes("+CHANGED") && (patch.match(/^diff --git /gm) ?? []).length === 1);
  fs.writeFileSync(path.join(repo, "d1", "f1.txt"), "x1\n");
  fs.utimesSync(path.join(repo, "d1", "f1.txt"), new Date(), new Date());
}

// ---- (S) the non-canonicalGit read-only caller: skills/assets-git-status.ts's synchronous execFileSync status
{
  const { skillAssetsGitStatus } = await import("../dist/skills/assets-git-status.js");
  makeStatStale();
  const before = indexHash();
  const r = skillAssetsGitStatus({ repoRoot: repo, gitTimeoutMs: 30_000 });
  check("S1: skillAssetsGitStatus ran for real (available) on the fixture", r.available === true);
  check("S1b: skillAssetsGitStatus's git status leaves a stat-stale index untouched (took no lock)", indexHash() === before);
}

// ---- (K) kill inside the lock window ---------------------------------------------------------------------
/** Runs `git status` with `env`, polling for index.lock on every turn of the event loop until the child exits.
 *  `killOnSight` kills it the instant the lock appears. Resolves { seen, lockAfterExit }. */
// The lock window of a plain status on the big fixture is a few ms wide, so a poll-and-kill LOSES the race on a
// loaded runner (the release job's K1 failed twice that way). A dedicated small repo makes the window deterministic:
// a tracked file carries a `clean` filter that stalls, and git runs that filter while refreshing a stat-stale entry
// — i.e. WHILE it holds index.lock — so the lock is observable for K_FILTER_DELAY_MS no matter how slow the poller is.
const K_FILTER_DELAY_MS = Number(process.env.LOOM_TEST_K_FILTER_DELAY_MS ?? 600);
const krepo = mkdtempManaged("loom-optlocks-krepo-");
const kRun = (...a) => execFileSync("git", ["-C", krepo, ...a], { stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).toString();
const slowScript = path.join(krepo, ".git", "slow-clean.mjs").replace(/\\/g, "/");
kRun("init", "-q");
fs.writeFileSync(slowScript, `setTimeout(() => process.stdin.pipe(process.stdout), ${K_FILTER_DELAY_MS});\n`);
kRun("config", "user.email", "ol@loom");
kRun("config", "user.name", "ol");
kRun("config", "core.autocrlf", "false");
kRun("config", "filter.slow.clean", `"${process.execPath.replace(/\\/g, "/")}" "${slowScript}"`);
fs.writeFileSync(path.join(krepo, ".gitattributes"), "slow.txt filter=slow\n");
fs.writeFileSync(path.join(krepo, "slow.txt"), "a\n");
kRun("add", "-A");
kRun("commit", "-q", "-m", "init");
const kLockPath = path.join(krepo, ".git", "index.lock");
let kBump = 0;
function makeKStatStale() {
  kBump++;
  const t = new Date(Date.now() + kBump * 5000);
  fs.utimesSync(path.join(krepo, "slow.txt"), t, t);
}
// SIGKILL, not the default SIGTERM: on POSIX git's own SIGTERM handler removes its lock files, so a SIGTERM kill never
// leaves a stale lock; SIGKILL (like Windows' TerminateProcess, which child.kill() is there) cannot be handled.
function statusWatchingLock(env, killOnSight) {
  return new Promise((resolve) => {
    makeKStatStale();
    try { fs.rmSync(kLockPath, { force: true }); } catch { /* fixture lock from a previous attempt */ }
    const child = spawn("git", ["-C", krepo, "status", "--porcelain"], { env, stdio: "ignore" });
    let seen = false, exited = false;
    child.on("exit", () => {
      exited = true;
      resolve({ seen, lockAfterExit: fs.existsSync(kLockPath) });
    });
    const tick = () => {
      if (exited) return;
      if (!seen && fs.existsSync(kLockPath)) { seen = true; if (killOnSight) child.kill("SIGKILL"); }
      setImmediate(tick);
    };
    tick();
  });
}
{
  const ATTEMPTS = 25;
  let control = null;
  for (let i = 0; i < ATTEMPTS && !control; i++) {
    const r = await statusWatchingLock(ambientWithout, true);
    if (r.seen && r.lockAfterExit) control = r; // a kill that raced the exit (lock already renamed away) is not a catch
  }
  check(`K1 (positive control): a raw git status killed the instant its lock appears leaves index.lock behind (caught within ${ATTEMPTS} attempts)`, control !== null);
  try { fs.rmSync(kLockPath, { force: true }); } catch { /* fixture cleanup */ }

  const lockedEnv = prepareCanonicalEnv(undefined, krepo);
  let everSeen = false;
  const RUNS = 8;
  for (let i = 0; i < RUNS; i++) {
    const r = await statusWatchingLock(lockedEnv, true);
    if (r.seen || r.lockAfterExit) everSeen = true;
  }
  check(`K2: the same status under canonicalGit's env never shows index.lock in ${RUNS} runs (and so is never killed holding it)`, !everSeen);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
