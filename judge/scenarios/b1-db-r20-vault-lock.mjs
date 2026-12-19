// DB B1 round 20: the idle-vault stale index-lock alert and its clear half (TS test vault-lock-stale-alert, parts B/F through the daemon's own vault push-status ticker).
// The TS test drives the watcher tick in process. Here the daemon runs with LOOM_VAULT_PUSH_CHECK_INTERVAL_MS=1500 (each tick also spawns a git rev-parse per vault; 300 ms was tried first and went red once on each of two hosts, cause not proven) and no vault is ever written after the restart, so no auto-committer commit attempt exists: every event below comes from the ticker (reference index.ts:1882-1890, vault/versioner.ts:2153-2169).
// The anchor of every absence read: a tick visits every vault path, so B's `cleared` event (filed by a tick that began after A's and C's locks were in place) proves a tick ran after them. A tick that visited A or C before that event cannot make the read vacuous.
// PLANTED: the lock files and their mtimes (a lock the ticker cannot tell from a killed git child's).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const HOUR = 60 * 60 * 1000;
const KINDS = "/api/orchestration/events?kinds=vault_index_lock_stale,vault_index_lock_cleared";
const CAVEAT = "Make sure no editor or git GUI is actually mid-operation on this repo before removing the lock.";

/** A wait that never throws: the assertions after it read the state and fail by label. */
const quietly = async (fn, what) => { try { await waitFor(fn, { what, timeoutMs: 45000, intervalMs: 250 }); } catch { /* read by the checks that follow */ } };

async function vaultProject(c, label, { vault = c.makeRepo(), gitDir = path.join(vault, ".git"), writes = true } = {}) {
  const created = await c.api.post("/api/projects", { name: c.uniq(label), vaultPath: vault });
  c.status(`(setup) the ${label} vault-only project is created`, created, 201);
  if (writes) {
    const w = await c.api.post(`/api/projects/${created.json.id}/vault/file`, { path: "note.md", content: `# ${label}\n` });
    c.eq(`(setup) the first write commits to the ${label} vault, a repository of its own`, w.json?.committed, true);
  }
  return { id: created.json.id, vault, gitDir, lock: path.join(gitDir, "index.lock") };
}

/** A linked worktree of a fresh repository, whose `.git` is a pointer file to a private git dir elsewhere. */
function worktreeVault(c) {
  const parent = tempDir("ljw-");
  c._cleanup.push(parent);
  const vault = path.join(parent, "wt");
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", vault], { cwd: c.makeRepo(), stdio: "ignore" });
  const pointer = fs.readFileSync(path.join(vault, ".git"), "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
  return { vault, gitDir: path.resolve(vault, pointer?.[1] ?? "no-pointer") };
}

/**
 * Plants a lock whose mtime is `ageMs` old. The restarted daemon's own git (the vault auto-committer starting up, still running when the restart returns) can hold `index.lock` for a moment, so an exclusive create that finds one is retried until that git is done (the same shape as b1-fsgit-r4-vault.mjs); a lock still there after 15 s is a real leftover and throws.
 * The planted file is read back: a lock that is gone, or younger than asked, throws here with its own message instead of showing later as a missing event.
 */
async function plant(p, ageMs) {
  for (let attempt = 0; ; attempt++) {
    try { fs.writeFileSync(p.lock, "", { flag: "wx" }); break; }
    catch (e) { if (e.code !== "EEXIST" || attempt >= 60) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(p.lock, when, when);
  const age = Date.now() - fs.statSync(p.lock).mtimeMs;
  if (age < ageMs - 1000) throw new Error(`the planted lock ${p.lock} reads ${age} ms old, not ${ageMs} ms: something rewrote it`);
}

export default [
  own("vault-ticker-files-one-stale-lock-event-per-lock-for-an-idle-vault-and-one-cleared-event-when-it-goes-and-never-removes-a-lock-or-flags-a-fresh-one", "an idle vault with an old index lock gets one stale-lock event from the ticker, a fresh lock none, a lock that is still there no cleared event, and a removed lock one cleared event after which a new old lock files a second stale event", ["daemon boot (vault push-status ticker)", "GET /api/orchestration/events"], async (c) => {
    const a = await vaultProject(c, "ticka");
    const b = await vaultProject(c, "tickb");
    const fresh = await vaultProject(c, "tickc");
    c.daemon.extraEnv.LOOM_VAULT_PUSH_CHECK_INTERVAL_MS = "1500";
    await c.daemon.restart();
    const of = async (p, kind) => ((await c.api.get(KINDS)).json ?? []).filter((e) => e.kind === kind && e.detail?.projectId === p.id);
    c.eq("(S setup) no stale or cleared event exists for any of the three projects before a lock does", [(await of(a, "vault_index_lock_stale")).length, (await of(a, "vault_index_lock_cleared")).length, (await of(b, "vault_index_lock_stale")).length, (await of(fresh, "vault_index_lock_stale")).length], [0, 0, 0, 0]);

    await plant(a, 2 * HOUR);
    await quietly(async () => (await of(a, "vault_index_lock_stale")).length > 0, "the stale-lock event the ticker files for the idle vault A");
    const first = (await of(a, "vault_index_lock_stale"))[0];
    c.eq("(S diag) without A's stale event there is no alert marker either (a filed event that was not read would have left one)", [first !== undefined || !fs.existsSync(path.join(a.vault, ".git", "loom-vault-lock-alert.json"))], [true]);
    c.eq("(S) the stale event names the project, the repository, the lock, the caveat and the removal command, and carries no message corroboration", [first?.detail?.projectId, path.resolve(first?.detail?.repoPath ?? ""), path.resolve(first?.detail?.lockPath ?? ""), first?.detail?.caveat, first?.detail?.command, first?.detail?.corroboratedByMessage], [a.id, path.resolve(a.vault), path.resolve(a.lock), CAVEAT, process.platform === "win32" ? `Remove-Item -Force "${first?.detail?.lockPath}"` : `rm -f "${first?.detail?.lockPath}"`, undefined]);
    c.eq("(S) the lock is reported as older than an hour and daemon-global (no manager)", [first?.detail?.ageMs > HOUR, first?.managerSessionId ?? ""], [true, ""]);

    await plant(fresh, 0);
    await plant(b, 2 * HOUR);
    await quietly(async () => (await of(b, "vault_index_lock_stale")).length > 0, "the stale-lock event for vault B");
    fs.rmSync(b.lock, { force: true });
    await quietly(async () => (await of(b, "vault_index_lock_cleared")).length > 0, "the cleared event for vault B (a tick that began after A's and C's locks were in place)");
    const cleared = (await of(b, "vault_index_lock_cleared"))[0];
    c.eq("(S) B's stale lock filed one stale event and, once removed, one cleared event naming the project and the repository", [(await of(b, "vault_index_lock_stale")).length, (await of(b, "vault_index_lock_cleared")).length, cleared?.detail?.projectId, path.resolve(cleared?.detail?.repoPath ?? "")], [1, 1, b.id, path.resolve(b.vault)]);
    c.eq("(S) after that later tick, A's still-standing lock has exactly one stale event and no cleared event, and the lock was never removed", [(await of(a, "vault_index_lock_stale")).length, (await of(a, "vault_index_lock_cleared")).length, fs.existsSync(a.lock)], [1, 0, true]);
    c.eq("(S) a fresh lock (younger than the threshold) filed no event of either kind and stayed in place", [(await of(fresh, "vault_index_lock_stale")).length, (await of(fresh, "vault_index_lock_cleared")).length, fs.existsSync(fresh.lock)], [0, 0, true]);

    fs.rmSync(a.lock, { force: true });
    await quietly(async () => (await of(a, "vault_index_lock_cleared")).length > 0, "the cleared event for vault A");
    await plant(a, 3 * HOUR);
    await quietly(async () => (await of(a, "vault_index_lock_stale")).length > 1, "the second stale event for the new lock instance of vault A");
    c.eq("(S) a new old lock on A after its cleared event files a second stale event, and A has one cleared event", [(await of(a, "vault_index_lock_stale")).length, (await of(a, "vault_index_lock_cleared")).length], [2, 1]);
    c.eq("(S) B's events did not repeat on the ticks that followed, and the new lock is still there", [(await of(b, "vault_index_lock_stale")).length, (await of(b, "vault_index_lock_cleared")).length, fs.existsSync(a.lock)], [1, 1, true]);
    fs.rmSync(a.lock, { force: true });
    await quietly(async () => (await of(a, "vault_index_lock_cleared")).length > 1, "the second cleared event for vault A");
    c.eq("(S) the new lock's removal files A's second cleared event, naming the project and the repository, and no further stale event", [(await of(a, "vault_index_lock_cleared")).length, path.resolve((await of(a, "vault_index_lock_cleared"))[1]?.detail?.repoPath ?? ""), (await of(a, "vault_index_lock_stale")).length], [2, path.resolve(a.vault), 2]);
    fs.rmSync(fresh.lock, { force: true });
  }),

  own("vault-ticker-reads-a-linked-worktree-vaults-lock-and-marker-in-its-private-git-dir-and-files-one-stale-and-one-cleared-event", "a vault that is a linked git worktree (its .git a pointer file) with an old lock in its private git dir gets one stale event naming the real lock, its marker lands in that private dir and stays out of the vault, and the removed lock files one cleared event and drops the marker", ["daemon boot (vault push-status ticker)", "GET /api/orchestration/events"], async (c) => {
    // DB B1 round 21 (TS test vault-lock-stale-alert, Part A2: the worktree vault, L112-L148, through the daemon's own ticker). Same anchor as above: plain vault B's cleared event proves a tick ran after the worktree vault's lock was in place.
    // No note is written to the worktree vault: the reference refuses a commit in a linked worktree (canonicalGit, "is itself a linked git worktree"), which this scenario neither pins nor needs (the ticker visits the path all the same).
    const wt = await vaultProject(c, "tickw", { ...worktreeVault(c), writes: false });
    const b = await vaultProject(c, "tickb");
    c.check("(setup) the worktree vault's .git is a pointer FILE and its private git dir is not under the vault", fs.statSync(path.join(wt.vault, ".git")).isFile() && fs.statSync(wt.gitDir).isDirectory() && !wt.gitDir.startsWith(wt.vault));
    c.daemon.extraEnv.LOOM_VAULT_PUSH_CHECK_INTERVAL_MS = "1500";
    await c.daemon.restart();
    const of = async (p, kind) => ((await c.api.get(KINDS)).json ?? []).filter((e) => e.kind === kind && e.detail?.projectId === p.id);
    const marker = path.join(wt.gitDir, "loom-vault-lock-alert.json");
    const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

    await plant(wt, 2 * HOUR);
    await quietly(async () => (await of(wt, "vault_index_lock_stale")).length > 0, "the stale-lock event for the worktree vault");
    const first = (await of(wt, "vault_index_lock_stale"))[0];
    c.eq("the stale event names the worktree vault and the lock in its PRIVATE git dir, not a path under the vault's .git file", [first?.detail?.projectId, real(first?.detail?.repoPath ?? ""), real(first?.detail?.lockPath ?? "")], [wt.id, real(wt.vault), real(wt.lock)]);
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(marker, "utf8")); } catch { /* read by the check below */ }
    c.eq("the alert marker lands in the private git dir and names that lock instance's mtime; the vault's .git is still a file", [stored?.lockMtimeMs === fs.statSync(wt.lock).mtimeMs, fs.statSync(path.join(wt.vault, ".git")).isFile()], [true, true]);

    await plant(b, 2 * HOUR);
    await quietly(async () => (await of(b, "vault_index_lock_stale")).length > 0, "the stale-lock event for vault B");
    fs.rmSync(b.lock, { force: true });
    await quietly(async () => (await of(b, "vault_index_lock_cleared")).length > 0, "the cleared event for vault B (a tick that began after the worktree vault's lock was in place)");
    c.eq("(S anchor) vault B filed its cleared event, so a tick ran after the worktree vault's lock was in place", (await of(b, "vault_index_lock_cleared")).length, 1);
    c.eq("after that later tick the worktree vault's still-standing lock has exactly one stale event, no cleared event, and was never removed", [(await of(wt, "vault_index_lock_stale")).length, (await of(wt, "vault_index_lock_cleared")).length, fs.existsSync(wt.lock)], [1, 0, true]);

    fs.rmSync(wt.lock, { force: true });
    await quietly(async () => (await of(wt, "vault_index_lock_cleared")).length > 0, "the cleared event for the worktree vault");
    const cleared = (await of(wt, "vault_index_lock_cleared"))[0];
    c.eq("the removed lock files one cleared event naming the worktree vault, drops the marker from the private git dir and files no further stale event", [(await of(wt, "vault_index_lock_cleared")).length, cleared?.detail?.projectId, real(cleared?.detail?.repoPath ?? ""), fs.existsSync(marker), (await of(wt, "vault_index_lock_stale")).length], [1, wt.id, real(wt.vault), false, 1]);
  }),
];
