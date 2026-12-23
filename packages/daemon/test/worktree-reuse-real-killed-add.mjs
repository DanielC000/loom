import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 75336269 — the on-disk shape a REAL killed `git worktree add` leaves, and that the sync reader
// (`checkWorktreeReusable`) and 009976a4's `git worktree list` reader (`listLockedInitializing`) agree on it.
// The simulated-shape cross-check lives in worktree-reuse-refuses-initializing-residue.mjs; this is the one leg that
// does not trust our own model of "killed": a real `git worktree add` is STALLED mid-checkout (a smudge filter on one
// file that announces itself and then hangs), killed by its captured PID (+ its process tree), and the disk is read.
// Recorded in docs/decisions/75336269-*.md. Hermetic: temp repo + temp LOOM_HOME, the only process started is git
// (and the filter's own node child), both identified by the pid captured at spawn.
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { waitUntil } from "./_wait.mjs";
import { descendantPids } from "./_descendant-pids.mjs";

useOwnLoomHome("wrka-");
requireHermeticEnv();
const { checkWorktreeReusable, listLockedInitializing, normForCompare } = await import("../dist/git/worktrees.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const base = mkdtempManaged("wrka-repo-");
const repo = path.join(base, "r");
const wt = path.join(base, "wt");
const marker = path.join(base, "smudge-started");
fs.mkdirSync(repo, { recursive: true });
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(base, "nogitconfig") };
const git = (...args) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" }).toString();
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, ".gitattributes"), "slow.txt filter=slow\n");
for (const f of ["a.txt", "b.txt", "slow.txt", "z.txt"]) fs.writeFileSync(path.join(repo, f), `${f}\n`);
git("add", "-A"); git("commit", "-q", "-m", "init");
// The smudge filter: announce, then hang (until killed) — git is stalled mid-checkout with the lock already written.
const hang = path.join(base, "hang.mjs");
fs.writeFileSync(hang, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "x"); setTimeout(() => {}, 120000); process.stdin.resume();`);
git("config", "filter.slow.smudge", `node ${hang.replaceAll("\\", "/")}`);
git("config", "filter.slow.clean", "cat");

const child = spawn("git", ["worktree", "add", "-b", "killed1", wt], { cwd: repo, env: gitEnv, stdio: "ignore", detached: process.platform !== "win32" });
const exited = new Promise((resolve) => child.once("exit", resolve));
let killed = false;
try {
  await waitUntil(() => fs.existsSync(marker), { timeoutMs: 30_000, intervalMs: 50, label: "git stalled in the smudge filter" });
  check("setup: the real `git worktree add` is stalled mid-checkout (filter announced itself)", fs.existsSync(marker) && child.exitCode === null);
  // Kill by the pid captured at spawn (+ its tree on win32 / its process group on POSIX); never by name or port.
  // ORDER MATTERS: a bare `taskkill /T` can kill the hung filter BEFORE git, and git then finishes the checkout
  // (the filter is not `required`) or cleans up after itself — no killed add at all. So snapshot the descendants
  // (by the captured pid's tree only), then hard-kill them top-down: every git process dies before the filter does.
  const killTopDown = () => {
    if (process.platform !== "win32") { try { process.kill(-child.pid, "SIGKILL"); } catch { /* verified below */ } return; }
    // Creation time rides along (ms since epoch): a REUSED-pid orphan that merely names our pid as its parent is older than
    // it and is dropped by descendantPids (see descendant-pids-creation-filter.mjs) — this host runs a live fleet.
    const rows = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { \"$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())\" } }"], { encoding: "utf8" })
      .split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number)).filter((p) => p.length === 3 && p.every(Number.isFinite))
      .map(([pid, ppid, created]) => ({ pid, ppid, created }));
    const order = descendantPids(rows, child.pid);
    for (const pid of order) { try { execFileSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore" }); } catch { /* already gone */ } }
  };
  killTopDown();
  killed = true;
  await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
  check("setup: the killed git is gone (exit observed on the captured pid)", child.exitCode !== null || child.signalCode !== null);

  const linkPath = path.join(wt, ".git");
  const linkOk = fs.existsSync(linkPath);
  const admin0 = linkOk ? fs.readFileSync(linkPath, "utf8").replace(/^gitdir:\s*/, "").trim() : null;
  check("setup: the kill left a killed add behind (a `.git` link and a locked admin record — not a clean rollback or a finished add)", admin0 !== null && fs.existsSync(path.join(admin0, "locked")));
  if (admin0 === null) { console.log(`\n${failures} FAILED`); process.exit(1); }
  const link = fs.readFileSync(linkPath, "utf8");
  const admin = link.replace(/^gitdir:\s*/, "").trim();
  console.log(`      .git link: ${JSON.stringify(link)}`);
  console.log(`      admin dir entries: ${JSON.stringify(fs.readdirSync(admin).sort())}`);
  console.log(`      locked: ${JSON.stringify(fs.readFileSync(path.join(admin, "locked"), "utf8"))}`);
  console.log(`      worktree entries: ${JSON.stringify(fs.readdirSync(wt).sort())}`);
  check("on disk: the admin `locked` file says `initializing`", fs.readFileSync(path.join(admin, "locked"), "utf8").trim() === "initializing");
  check("on disk: the admin dir has a leftover `index.lock` (the half-written checkout)", fs.existsSync(path.join(admin, "index.lock")));
  check("on disk: the checkout is incomplete (a tracked file never written)", !fs.existsSync(path.join(wt, "z.txt")));
  check("on disk: the `.git` link names an admin dir directly under <common>/.git/worktrees/", /^gitdir: /.test(link) && normForCompare(path.dirname(admin)) === normForCompare(path.join(repo, ".git", "worktrees")));

  const sync = checkWorktreeReusable(wt, repo);
  const listed = (await listLockedInitializing(repo, 15_000)).map(normForCompare);
  check("the sync reader says residue on the REAL killed add", sync?.kind === "worktree-initializing-residue");
  check("009976a4's `git worktree list` reader says residue on the same dir", listed.includes(normForCompare(wt)));
  check("the two readers AGREE (so they cannot drift apart)", (sync?.kind === "worktree-initializing-residue") === listed.includes(normForCompare(wt)));
  // negative control: the main checkout is neither
  check("(control) the main checkout is not residue for either reader", !listed.includes(normForCompare(repo)));
} finally {
  // Fallback for a test that failed before the filtered kill: ONLY the captured pid, never a tree or group walk (card
  // 59157be4). The hung filter exits by its own timeout.
  if (!killed && child.exitCode === null) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
