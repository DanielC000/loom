// Card 4c31cc0a — a re-cut that is interrupted leaves a note in the worktree's git dir, and while it stands no worker
// is told to commit, and nothing is merged or auto-committed. Real git; a stop is made by losing the later writes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-rci-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, head, hasMain, advanceMain, setup, reuse, register, service } = f;
const { bash } = await import("./_follow-bash.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { RECUT_COPY_LIMITS } = await import("../dist/git/recut-copy.js");
const { RECUT_MARKER_NAME, writeRecutMarker, finishRecutMarker, readRecutMarker } = await import("../dist/git/recut-marker.js");
const { attemptCodexAutoCommit, mergeMainIntoWorktree } = await import("../dist/git/worktrees.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");

const fresh = (opts = {}) => setup({ ahead: false, ...opts });
/** A blocked re-cut is said in one of two places: behind main it is the stale note's. */
const whyOf = (r) => r.staleBase?.notForwarded?.why ?? r.recutBlocked?.why ?? "";
const quiet = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};
const reuseWith = (s, { intercept, limits } = {}) => {
  const gitFactory = intercept && ((p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => intercept(a.join(" "), p) ?? real.raw(a) };
  });
  return quiet(() => f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory, recutCopyLimits: limits }));
};
const tight = { ...RECUT_COPY_LIMITS, files: 0 };
const status = (s) => git(s.wt, "status --porcelain");
const gitDir = (s) => path.resolve(s.wt, git(s.wt, "rev-parse --git-dir"));
const markerPath = (s) => path.join(gitDir(s), RECUT_MARKER_NAME);
const marked = (s) => fs.existsSync(markerPath(s));
const lose = () => Promise.reject(new Error("simulated death"));
const withC = { seed: (repo) => commit(repo, "c.txt", "main removes this\n") };
/** Main adds a file, changes one and removes one. */
const mainMoved = (s) => { commit(s.repo, "new.txt", "MAIN added\n"); commit(s.repo, "b.txt", "MAIN-b\n"); git(s.repo, "rm -q c.txt"); git(s.repo, "commit -qm del"); };
const arrange = async () => { const s = await fresh(withC); put(s.wt, "a.txt", "EDIT\n"); mainMoved(s); return s; };

/** Stopped between the two writes: index and files are main's, the branch is not. */
async function diedBetween() {
  const s = await arrange();
  let n = 0;
  await reuseWith(s, { intercept: (a) => (/^(update-ref|read-tree) /.test(a) && ++n > 1 ? lose() : null) });
  return s;
}
/** Stopped inside the first write: a lock left, one file gone, one of main's there. */
async function diedInside() {
  const s = await arrange();
  let n = 0;
  const intercept = (a) => {
    if (!a.startsWith("read-tree ")) return null;
    if (++n === 1) { fs.writeFileSync(path.join(gitDir(s), "index.lock"), ""); fs.rmSync(path.join(s.wt, "b.txt")); put(s.wt, "new.txt", "MAIN added\n"); }
    return lose();
  };
  const thrown = await reuseWith(s, { intercept }).then(() => null, (e) => e.message);
  return { s, thrown };
}
/** A commit made just before the first write, and the repair lost: index is main's, HEAD is that commit. */
async function commitThenStopped() {
  const s = await arrange();
  let n = 0;
  let mine;
  await reuseWith(s, { intercept: (a) => {
    if (!a.startsWith("read-tree ")) return null;
    if (++n > 1) return lose();
    commit(s.wt, "work.txt", "somebody's own\n"); mine = head(s.wt);
    return null;
  } });
  return { s, mine };
}

const promptOf = (r, s) => composeWorkerStartupPrompt("b", "k", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase, undefined, undefined, r.discardedOnRecut, "W", r.inProgress, r.recutBlocked, r.unprotected, r.recutCopies);
/** Everything Loom says to the worker below its worktree block. */
const toWorker = (r, s) => promptOf(r, s).split("A main-repo path named elsewhere in your context is reference only.")[1].split("\n\nb\n")[0];
const OFFERS = /\bgit (add|commit|restore|reset|checkout|merge)\b|\b(restore|checkout|merge|reset)\b|commit by name/i;
const interrupted = (r, s) => {
  const text = toWorker(r, s);
  return /interrupted/.test(text) && /commit nothing/i.test(text) && /status blocked/.test(text) && !OFFERS.test(text)
    && !r.recutBlocked && !r.staleBase && !r.reusedDirtyWorktree && r.cutBaseAdvanced === false;
};
/** The commands of the manager's way out, as written. */
const commandsOf = (r) => [...(r.unprotected?.forManager ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const folderOf = (r) => /d="\$LOOM_PROJECT_WORK_DIR"\/(\S+) &&/.exec(r.unprotected?.forManager ?? "")?.[1];
/** Run them in order, and stop where the text says to: at a command that says anything, or fails. */
function followWayOut(r, s, before = "") {
  const keep = mkdtempManaged("lm-keep-");
  // The last command belongs to the paragraph for staged work: not run when nothing is staged.
  const commands = commandsOf(r).filter((c) => !c.includes("checkout-index"));
  const failed = [];
  let ran = 0;
  for (const c of commands) {
    const x = bash(s.wt, `${before}${c}`, { LOOM_PROJECT_WORK_DIR: keep });
    ran++;
    // The reset says where HEAD now is, and the look is there to be read; every other step runs without a word.
    if (x.status !== 0 || (!/^git (reset |diff --stat)/.test(c) && `${x.stdout}${x.stderr}`.trim() !== "")) { failed.push(`${x.status} ${x.stdout}${x.stderr}`); break; }
  }
  return { commands, ran, failed, keep, saved: path.join(keep, folderOf(r) ?? "none") };
}
/** What the last paragraph says to do when the check printed: the copy step, then the staged versions. */
const saveStaged = (r, s, keep) => commandsOf(r).filter((c) => c.includes("mkdir --") || c.includes("checkout-index"))
  .map((c) => bash(s.wt, c, { LOOM_PROJECT_WORK_DIR: keep })).filter((x) => x.status !== 0 || `${x.stdout}${x.stderr}`.trim() !== "").map((x) => `${x.status} ${x.stdout}${x.stderr}`);

// ── stopped between the two writes ──────────────────────────────────────────────────────────────────
{
  // The order of the two writes: the branch first would leave main's changes staged in reverse.
  const s = await arrange();
  const before = head(s.wt);
  let n = 0;
  await reuseWith(s, { intercept: (a) => (/^(update-ref|read-tree) /.test(a) && ++n > 1 ? lose() : null) }).catch(() => {});
  check(`(a stop between the writes) the branch has not moved, main's changes stand forward: ${JSON.stringify(status(s))}`, head(s.wt) === before && /A {2}new\.txt/.test(status(s)) && /D {2}c\.txt/.test(status(s)));
}
{
  const s = await diedBetween();
  const note = JSON.parse(read(gitDir(s), RECUT_MARKER_NAME) ?? "{}");
  check(`(note) names worktree, branch, from, to, copy and time: ${JSON.stringify(note)}`,
    path.resolve(note.worktree ?? "") === path.resolve(s.wt) && note.branch === s.branch && note.from === head(s.wt) && note.to?.join() === head(s.repo) && fs.existsSync(path.join(note.copy ?? "", "manifest.json")) && !!note.at);
  const r = await reuseWith(s);
  check(`(between, under the limits) the next start recovers, the note goes: ${JSON.stringify(status(s))}`, r.cutBaseAdvanced === true && hasMain(s) && status(s) === "" && !marked(s) && !r.unprotected);
}
{
  const s = await diedBetween();
  const r = await reuseWith(s, { limits: tight });
  check(`(between, over a limit) the worker is told only to commit nothing: ${toWorker(r, s).slice(0, 300)}`, interrupted(r, s) && marked(s));
  check("(between, over a limit) the manager gets no commit command", !/git (add|commit|merge)\b/.test(r.unprotected?.forManager ?? "git commit"));
  const out = followWayOut(r, s);
  check(`(between, way out) every command runs silently, and the changes are saved: ${out.failed}`, out.ran === 8 && out.failed.length === 0 && !marked(s) && read(out.saved, "new.txt") === "MAIN added\n");
  const after = await reuseWith(s, { limits: tight });
  check(`(between, way out) the start after it re-cuts: ${toWorker(after, s).slice(0, 200)}`, after.cutBaseAdvanced === true && hasMain(s) && status(s) === "" && !marked(s));
}

// ── stopped inside the first write ──────────────────────────────────────────────────────────────────
{
  const { s, thrown } = await diedInside();
  check(`(inside) the start fails with the way out in it, the note stays: ${thrown?.slice(0, 200)}`, /Way out/.test(thrown ?? "") && marked(s));
  const r = await reuseWith(s, { limits: tight });
  check(`(inside, over a limit) the worker is told only to commit nothing: ${toWorker(r, s).slice(0, 300)}`, interrupted(r, s));
  const out = followWayOut(r, s);
  check(`(inside, way out) the lock goes and the commands run: ${out.failed}`, out.failed.length === 0 && !fs.existsSync(path.join(gitDir(s), "index.lock")) && read(out.saved, "new.txt") === "MAIN added\n");
  const blocked = await reuseWith(s, { limits: tight });
  check(`(inside, way out) the next start reads it clean and drops the note: ${blocked.recutBlocked?.why}`, !marked(s) && /new\.txt/.test(blocked.staleBase?.notForwarded?.why ?? ""));
  fs.renameSync(path.join(s.wt, "new.txt"), path.join(out.saved, "moved-new.txt"));
  const after = await reuseWith(s, { limits: tight });
  check("(inside, way out) with that file moved, the card re-cuts", after.cutBaseAdvanced === true && hasMain(s) && status(s) === "");
}

// ── a commit of somebody's own, and the repair lost ─────────────────────────────────────────────────
{
  const { s, mine } = await commitThenStopped();
  check(`(own commit) state: main staged over it: ${JSON.stringify(status(s))}`, mine !== undefined && /D {2}work\.txt/.test(status(s)) && marked(s));
  const r = await reuseWith(s);
  check(`(own commit) no re-cut, no merge, commit nothing: ${toWorker(r, s).slice(0, 300)}`, interrupted(r, s) && head(s.wt) === mine && /D {2}work\.txt/.test(status(s)));
  const auto = await attemptCodexAutoCommit(s.wt, s.branch, { summary: "x" }, { trustedMainRoot: s.repo });
  check(`(codex auto-commit) refused: ${auto.skippedReason}`, auto.committed === false && head(s.wt) === mine && /commit nothing/i.test(auto.skippedReason ?? ""));
  const out = followWayOut(r, s);
  check(`(own commit, way out) runs: ${out.failed}`, out.failed.length === 0 && read(s.wt, "work.txt") === "somebody's own\n" && status(s) === "");
  const after = await reuseWith(s);
  check(`(own commit, way out) the next start drops the note and merges main: ${after.recutBlocked?.why ?? after.staleBase?.notForwarded?.why}`,
    !marked(s) && !after.unprotected && git(s.wt, "merge-base HEAD main") === head(s.repo) && read(s.wt, "work.txt") === "somebody's own\n");
}

// The worker's own `done` while a note stands.
for (const harness of ["codex", "claude"]) {
  const { s, mine } = await commitThenStopped();
  const ids = register(s, {}, harness === "codex" ? { harness } : {});
  const done = await quiet(() => service().workerReport(ids.worker, { status: "done", summary: "x" }));
  check(`(done, ${harness}) refused without offering a commit: ${done.error}`,
    done.refused === true && head(s.wt) === mine && /commit nothing/i.test(done.error ?? "") && !/Commit to your assigned branch|commit by name|report done again/i.test(done.error ?? ""));
}

// ── staged after the interruption, then edited further ──────────────────────────────────────────────
{
  const s = await diedBetween();
  put(s.wt, "a.txt", "STAGED\n"); git(s.wt, "add a.txt"); put(s.wt, "a.txt", "on disk\n");
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  check(`(staged, way out) stops at the first command, naming the file: ${out.failed}`, out.ran === 2 && /a\.txt/.test(out.failed[0] ?? ""));
  check("(staged, way out) both versions are still there", git(s.wt, "cat-file -p :a.txt") === "STAGED" && read(s.wt, "a.txt") === "on disk\n" && marked(s));
  const failed = saveStaged(r, s, out.keep);
  check(`(staged, way out) followed on, both versions are files outside the worktree: ${failed}`,
    failed.length === 0 && read(out.saved, "a.txt") === "on disk\n" && read(`${out.saved}.staged`, "a.txt") === "STAGED\n" && /\+STAGED/.test(fs.readFileSync(`${out.saved}.staged.patch`, "utf8")));
  check("(staged, way out) and the worktree is as it was", git(s.wt, "cat-file -p :a.txt") === "STAGED" && read(s.wt, "a.txt") === "on disk\n" && /run nothing of \(3\) to \(8\)/.test(r.unprotected.forManager));
  const again = await reuseWith(s, { limits: tight });
  check(`(way out) each text names a folder of its own, and says nobody may be working there: ${folderOf(r)} ${folderOf(again)}`,
    !!folderOf(r) && folderOf(r) !== folderOf(again) && /nobody is working in that worktree/.test(r.unprotected.forManager));
}

// ── the first write fails ───────────────────────────────────────────────────────────────────────────
/** The first write is refused; `meanwhile` is what it did before that, and `after` what then cannot be read. */
async function firstWriteFails(meanwhile = () => {}, after = () => null, { edit = true } = {}) {
  const s = await fresh();
  // The same length as the edit, so that size alone does not tell the two apart.
  if (edit) put(s.wt, "a.txt", "EDIT\n");
  advanceMain(s, "a.txt", "MAIN\n");
  let failed = false;
  const thrown = await reuseWith(s, { intercept: (a) => {
    if (!failed && a.startsWith("read-tree ")) { failed = true; meanwhile(s); return Promise.reject(new Error("simulated failure")); }
    return failed ? after(a) : null;
  } }).then(() => null, (e) => e.message);
  return { s, thrown: thrown ?? "" };
}
{
  const { s, thrown } = await firstWriteFails();
  check(`(first write fails, nothing written) said so, no note: ${thrown.slice(0, 200)}`, /Nothing was discarded/.test(thrown) && !/Way out/.test(thrown) && !marked(s) && read(s.wt, "a.txt") === "EDIT\n");
}
{
  // The status letter is the same before and after: only the file itself tells.
  const { s, thrown } = await firstWriteFails((s) => put(s.wt, "a.txt", "MAIN\n"));
  check(`(first write fails, a file written) the note stays: ${thrown.slice(0, 200)}`, /may have reverted/.test(thrown) && /Way out/.test(thrown) && !/Nothing was discarded/.test(thrown) && marked(s) && status(s) === "M a.txt");
}
{
  // Only an untracked file of main's appeared: tracked files read clean, and the note still stays.
  const { s, thrown } = await firstWriteFails((s) => put(s.wt, "added.txt", "MAIN\n"), undefined, { edit: false });
  check(`(first write fails, only a new file) the note stays: ${thrown.slice(0, 120)}`, /Way out/.test(thrown) && marked(s) && status(s) === "?? added.txt");
}
{
  const { s, thrown } = await firstWriteFails(undefined,(a) => (a.startsWith("ls-files -s") ? lose() : null));
  check(`(first write fails, state unreadable) the note stays: ${thrown.slice(0, 200)}`, /Way out/.test(thrown) && !/Nothing was discarded/.test(thrown) && marked(s));
}

// ── what the third review ran ───────────────────────────────────────────────────────────────────────
/** A stop inside the first write with no new file from main in the way: a lock left, one file gone. */
async function diedInsidePlain() {
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  let n = 0;
  await reuseWith(s, { intercept: (a) => {
    if (!a.startsWith("read-tree ")) return null;
    if (++n === 1) { fs.writeFileSync(path.join(gitDir(s), "index.lock"), ""); fs.rmSync(path.join(s.wt, "b.txt")); }
    return lose();
  } }).catch(() => {});
  return s;
}
{
  const s = await diedInsidePlain();
  const under = await reuseWith(s);
  check(`(lock over a note, under the limits) no attempt, the note stays: ${toWorker(under, s).slice(0, 120)}`, interrupted(under, s) && marked(s) && read(s.wt, "b.txt") === null);
  fs.rmSync(path.join(gitDir(s), "index.lock"));
  const over = await reuseWith(s, { limits: tight });
  check(`(lock removed, over a limit) still no commit offered: ${whyOf(over).slice(0, 120)}`, interrupted(over, s) && marked(s));
  const out = followWayOut(over, s);
  const after = await reuseWith(s);
  check(`(lock case, way out) leads to a re-cut: ${out.failed}`, out.failed.length === 0 && after.cutBaseAdvanced === true && status(s) === "");
}
// A file of the worker's appears while the fingerprint is taken, which is before the last checks.
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s, "new.txt", "MAIN\n");
  const r = await reuseWith(s, { intercept: (a) => { if (a.startsWith("diff --name-only -z --no-renames --end-of-options HEAD")) put(s.wt, "new.txt", "PRECIOUS\n"); return null; } });
  check(`(appears during the fingerprint) not overwritten: ${whyOf(r).slice(0, 160)}`, read(s.wt, "new.txt") === "PRECIOUS\n" && r.cutBaseAdvanced === false && !marked(s));
  // The texts of a start that stopped because the worktree was being written.
  check(`(moved) no merge command beside "change nothing": ${toWorker(r, s).slice(0, 300)}`, /Change nothing/.test(toWorker(r, s)) && !/\bgit [^`]*(merge|commit|restore|checkout|reset)|BEFORE (merging|editing)|with exactly/i.test(toWorker(r, s)));
}
// Neither fingerprint can be read: that is not "as it was".
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const thrown = await reuseWith(s, { intercept: (a) => (a.startsWith("diff --name-only -z --no-renames --end-of-options HEAD") || a.startsWith("read-tree ") ? lose() : null) }).then(() => "", (e) => e.message);
  check(`(both fingerprints unreadable) the note stays: ${thrown.slice(0, 120)}`, !/Nothing was discarded/.test(thrown) && marked(s));
}
// An ignored file where HEAD tracks one, and one in a folder there: named, and the steps stop until they are moved.
for (const where of ["c.txt", "c.txt/inside.log"]) {
  const s = await diedBetween();
  fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), "c.txt\n*.log\n");
  put(s.wt, where, "IGNORED BUT MINE\n");
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  check(`(ignored ${where}) the steps stop and name it: ${out.failed}`, out.ran === 3 && out.failed[0]?.includes(where) && read(s.wt, where) === "IGNORED BUT MINE\n");
  fs.rmSync(path.join(s.wt, "c.txt"), { recursive: true });
  check(`(ignored ${where}) with it moved, they run through`, followWayOut(r, s).failed.length === 0);
}
// An ignored file that differs from a tracked path in case alone: on disk it takes that path's place.
for (const { tracked, mine, what } of [
  { tracked: "c.txt", mine: "C.TXT", what: "a file" },
  { tracked: "Dir/x.txt", mine: "dir", what: "a folder on the way" },
  { tracked: "é.txt", mine: "É.txt", what: "a letter outside ASCII" },
]) {
  const s = await fresh({ seed: (repo) => commit(repo, tracked, "main removes this\n") });
  put(s.wt, "a.txt", "EDIT\n"); git(s.repo, `rm -q -- "${tracked}"`); git(s.repo, "commit -qm del");
  let n = 0;
  await reuseWith(s, { intercept: (a) => (/^(update-ref|read-tree) /.test(a) && ++n > 1 ? lose() : null) });
  fs.appendFileSync(path.join(s.repo, ".git", "info", "exclude"), `${tracked.split("/")[0]}\n${mine}\n`);
  put(s.wt, mine, "IGNORED BUT MINE\n");
  const r = await reuseWith(s, { limits: tight });
  // The manager's shell may have no locale set: the command brings its own.
  const out = followWayOut(r, s, "export LC_ALL=C; ");
  check(`(ignored, other case: ${what}) named as on disk, and the steps stop: ${out.failed}`, out.ran === 3 && out.failed[0]?.includes(` ${mine}\n`) && read(s.wt, mine) === "IGNORED BUT MINE\n");
}
// A line break in a name (git is faked: Windows cannot make such a file): named on one line, and no NUL inside awk.
{
  const s = await diedBetween();
  const shim = mkdtempManaged("lm-shim-");
  fs.writeFileSync(path.join(shim, "git"), "#!/bin/sh\ncase \"$1\" in\n  ls-tree) printf 'a\\nb\\0kept\\0' ;;\n  ls-files) printf 'A\\nB/inner\\0plain\\0' ;;\nesac\n", { mode: 0o755 });
  const r = await reuseWith(s, { limits: tight });
  const command = commandsOf(r)[2] ?? "";
  const x = bash(s.wt, `export PATH="$(cygpath -u '${shim}' 2>/dev/null || echo '${shim}'):$PATH"; ${command}`);
  check(`(a line break in a name) named whole on one line: ${JSON.stringify(x.stdout)} ${x.stderr}`, x.stdout === "A<newline>B/inner\n" && !/RS=/.test(command));
}
// With no commit to name, no command is given for the look at main; a placeholder would be a redirection.
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  for (const [what, body] of [["unreadable", "not json"], ["ids that are none", JSON.stringify({ worktree: s.wt, branch: s.branch, from: "x", to: ["y"], copy: null, at: "z" })]]) {
    fs.writeFileSync(markerPath(s), body);
    fs.writeFileSync(path.join(gitDir(s), "index.lock"), "");
    const r = await reuseWith(s, { limits: tight });
    const manager = r.unprotected?.forManager ?? "";
    check(`(${what} note) step 7 is words, with no placeholder in a command`, /\(7\) compare HEAD with the tip of main/.test(manager) && !commandsOf(r).some((c) => c.includes("<main>") || c.startsWith("git diff --stat")));
    fs.rmSync(path.join(gitDir(s), "index.lock"));
  }
}
// A copy that did not happen is found by the comparison.
{
  const s = await diedBetween();
  const shim = mkdtempManaged("lm-shim-");
  fs.writeFileSync(path.join(shim, "cp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s, `export PATH="$(cygpath -u '${shim}' 2>/dev/null || echo '${shim}'):$PATH"; `);
  check(`(nothing copied) stops before the reset: ${out.failed}`.slice(0, 300), out.ran === 5 && out.failed.length === 1 && marked(s));
}
// An untracked nested repository is copied whole, not a dead end.
{
  const s = await diedBetween();
  fs.mkdirSync(path.join(s.wt, "nest")); git(path.join(s.wt, "nest"), "init -q"); put(s.wt, "nest/v.txt", "LOCAL ONLY\n");
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  check(`(nested repository) copied, and the steps run through: ${out.failed}`, out.failed.length === 0 && read(out.saved, "nest/v.txt") === "LOCAL ONLY\n" && read(s.wt, "nest/v.txt") === "LOCAL ONLY\n");
}
// The half state committed: the tree is clean, and the note stays.
{
  const s = await diedInsidePlain();
  fs.rmSync(path.join(gitDir(s), "index.lock"));
  git(s.wt, "commit -qam half");
  const half = head(s.wt);
  const r = await reuseWith(s);
  check(`(half state committed) still interrupted, the manager told which commits: ${r.unprotected?.forManager?.slice(0, 300)}`, interrupted(r, s) && marked(s) && /Commits were made over/.test(r.unprotected?.forManager ?? "") && /half/.test(r.unprotected?.forManager ?? ""));
  check("(half state committed) the manager is asked about main and the branch's own work", /take back something of main, or of this branch's own earlier work/.test(r.unprotected?.forManager ?? ""));
  const union = await mergeMainIntoWorktree(s.repo, s.wt, {}, undefined, s.branch);
  check(`(half state committed) nothing is merged, and no commit is advised: ${union.reason?.slice(0, 160)}`, union.ok === false && /interrupted re-cut/.test(union.reason ?? "") && !/git commit/.test(union.reason ?? ""));
  const ids = register(s, {}, {});
  const done = await quiet(() => service().workerReport(ids.worker, { status: "done", summary: "x" }));
  check(`(half state committed) done is refused on a clean tree: ${done.error?.slice(0, 120)}`, status(s) === "" && done.refused === true && /interrupted/.test(done.error ?? "") && head(s.wt) === half);
}

// A note rewritten as finished, over changes: it is no note, and it is removed.
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  fs.writeFileSync(markerPath(s), JSON.stringify({ worktree: s.wt, branch: s.branch, from: head(s.wt), to: [head(s.repo)], copy: null, at: "x", finished: true }));
  const r = await reuseWith(s, { limits: tight });
  check(`(finished note) counts as none: ${whyOf(r).slice(0, 120)}`, !r.unprotected && !marked(s) && /could not save a copy/.test(whyOf(r)));
}

// ── the note itself ─────────────────────────────────────────────────────────────────────────────────
// As written by `writeRecutMarker`, which takes one target; on disk the note holds a list of them.
const noteOf = (s, over = {}) => ({ worktree: s.wt, branch: s.branch, from: head(s.wt), to: head(s.repo), copy: null, at: new Date().toISOString(), ...over });
const onDisk = (s, over = {}) => JSON.stringify({ ...noteOf(s, over), to: [head(s.repo)] });
{
  const s = await fresh();
  await writeRecutMarker(noteOf(s));
  const r = await reuseWith(s);
  check("(stale note, clean worktree) removed, nothing said", !marked(s) && !r.unprotected && !r.recutBlocked && !r.recutMarkerNote);
}
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); fs.writeFileSync(markerPath(s), "not json"); advanceMain(s);
  const r = await reuseWith(s, { limits: tight });
  check(`(unreadable note) counts as present: ${r.unprotected?.forManager?.slice(0, 200)}`, interrupted(r, s) && /cannot be read/.test(r.unprotected?.forManager ?? "") && commandsOf(r)[1] === "git diff --cached --name-only HEAD --" && marked(s) && read(s.wt, "a.txt") === "EDIT\n");
}
{
  const s = await fresh();
  fs.writeFileSync(markerPath(s), "not json");
  await reuseWith(s);
  check("(unreadable note, clean worktree) removed", !marked(s));
}
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); await writeRecutMarker(noteOf(s)); fs.writeFileSync(markerPath(s), onDisk(s, { branch: "loom/another" })); advanceMain(s);
  const r = await reuseWith(s, { limits: tight });
  check(`(another branch's note) reported, not followed: ${r.recutMarkerNote}`, /named another worktree or branch/.test(r.recutMarkerNote ?? "") && !r.unprotected?.forWorker?.includes("interrupted") && /could not save a copy/.test(whyOf(r)));
}
// A folder or a link planted at the note's own name: nothing is written through or over it, and nothing is reset.
for (const planted of ["folder", "link"]) {
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  const outside = mkdtempManaged("lm-out-");
  put(outside, "keep.txt", "somebody else's\n");
  if (planted === "folder") fs.mkdirSync(markerPath(s));
  // A junction on Windows, which needs no privilege; a link to a folder elsewhere.
  else fs.symlinkSync(outside, markerPath(s), "junction");
  const before = head(s.wt);
  const r = await reuseWith(s);
  check(`(a ${planted} at the note's name) no reset, and said so: ${whyOf(r)}`, read(s.wt, "a.txt") === "EDIT\n" && head(s.wt) === before && r.cutBaseAdvanced === false && /could not record/.test(whyOf(r)));
  check(`(a ${planted} at the note's name) left as it was`, fs.existsSync(markerPath(s)) && fs.readdirSync(outside).join() === "keep.txt" && read(outside, "keep.txt") === "somebody else's\n" && !fs.readdirSync(gitDir(s)).some((n) => n.endsWith(".tmp")));
}
// Another worktree's note, and then this start's own interrupted re-cut: both are said.
{
  const s = await fresh();
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  fs.writeFileSync(markerPath(s), onDisk(s, { branch: "loom/another" }));
  let n = 0;
  const r = await reuseWith(s, { intercept: (a) => (/^(update-ref|read-tree) /.test(a) && ++n > 1 ? lose() : null) });
  check(`(foreign note, then interrupted) both are told: ${r.recutMarkerNote}`, interrupted(r, s) && /named another worktree or branch/.test(r.recutMarkerNote ?? ""));
}

// ── a note that will not be deleted after a success ─────────────────────────────────────────────────
/** Run `fn` with the note's deletion failing, and with `rewrite` the opening to rewrite it too. */
async function stuckNote(rewrite, fn) {
  const { rm, open } = fs.promises;
  const note = (p) => String(p).endsWith(RECUT_MARKER_NAME);
  const eperm = () => Promise.reject(new Error("EPERM (simulated)"));
  fs.promises.rm = (p, ...a) => (note(p) ? eperm() : rm(p, ...a));
  fs.promises.open = (p, flags, ...a) => (rewrite && note(p) && (flags & fs.constants.O_RDWR) ? eperm() : open(p, flags, ...a));
  try { return await fn(); } finally { Object.assign(fs.promises, { rm, open }); }
}
for (const rewrite of [false, true]) {
  const s = await arrange();
  const r = await stuckNote(rewrite, () => reuseWith(s));
  const said = r.recutMarkerNote ?? "";
  const note = JSON.parse(read(gitDir(s), RECUT_MARKER_NAME) ?? "{}");
  check(`(note will not delete${rewrite ? " or rewrite" : ""}) the re-cut succeeds: ${said.slice(0, 200)}`, r.cutBaseAdvanced === true && hasMain(s) && status(s) === "" && !r.unprotected && marked(s));
  if (rewrite) {
    check("(note will not delete or rewrite) the start names the file", note.finished !== true && said.includes("could not be removed") && said.includes(markerPath(s)));
    continue;
  }
  // Red on win32 alone before the fix: the numeric O_TRUNC it used is refused there.
  check(`(note will not delete) it is rewritten as finished, and nothing is said: ${note.finished} ${said.slice(0, 120)}`, note.finished === true && said === "");
  put(s.wt, "a.txt", "LATER\n");
  const next = await reuseWith(s);
  check(`(note will not delete) the finished note stops nobody later: ${whyOf(next).slice(0, 120)}`, !next.unprotected && !marked(s));
}
/** `finishRecutMarker` on a note of its own, with `open` changed for that one file. */
async function finishing(change) {
  const s = await fresh();
  await writeRecutMarker(noteOf(s));
  const before = fs.readFileSync(markerPath(s), "utf8");
  const { open } = fs.promises;
  fs.promises.open = async (p, flags, ...a) => (String(p).endsWith(RECUT_MARKER_NAME) && (flags & fs.constants.O_RDWR) ? change(open, p, flags, ...a) : open(p, flags, ...a));
  let done;
  try { done = await finishRecutMarker(s.wt, s.branch); } finally { fs.promises.open = open; }
  return { s, done, before, after: read(gitDir(s), RECUT_MARKER_NAME) };
}
const withHandle = (patch) => async (open, ...a) => { const handle = await open(...a); patch(handle); return handle; };
for (const [what, write] of [["the write fails", () => Promise.reject(new Error("ENOSPC (simulated)"))], ["nothing gets written", async () => {}]]) {
  const x = await finishing(withHandle((h) => { h.writeFile = write; }));
  const found = await readRecutMarker(x.s.wt, x.s.branch);
  check(`(finish, ${what}) not done, and the emptied note reads as unreadable, never as none: ${x.done} ${found?.kind}`, x.done === false && x.after === "" && found?.kind === "unreadable");
}
{
  const x = await finishing(async (open, p, ...a) => { fs.rmSync(p); return open(p, ...a); });
  check(`(finish, the note is gone at the open) not done, and no file is made: ${x.done}`, x.done === false && x.after === null);
}
{
  const x = await finishing(withHandle((h) => { h.stat = async () => ({ isFile: () => false }); }));
  check(`(finish, not an ordinary file on the handle) not done, and nothing changed: ${x.done}`, x.done === false && x.after === x.before);
}

// ── a file that reads as changed again after every reset ────────────────────────────────────────────
const alwaysChanged = {
  "clean filter": {
    seed: (repo) => {
      commit(repo, "big.bin", "RAW\n"); commit(repo, ".gitattributes", "*.bin filter=ptr\n");
      git(repo, "config filter.ptr.clean \"sed s/^/P/\""); git(repo, "config filter.ptr.smudge cat");
    },
    dirty: () => {},
    shows: /big\.bin/,
  },
  "submodule edited inside": {
    seed: f.seedSubmodule,
    dirty: (s) => { fs.rmSync(path.join(s.wt, "sub"), { recursive: true, force: true }); git(s.wt, `clone -q "${path.join(s.repo, "sub").replace(/\\/g, "/")}" sub`); put(s.wt, "sub/s.txt", "edit inside\n"); },
    shows: /sub/,
  },
};
for (const [what, { seed, dirty, shows }] of Object.entries(alwaysChanged)) {
  const s = await fresh({ seed });
  put(s.wt, "a.txt", "EDIT\n"); advanceMain(s);
  dirty(s);
  let n = 0;
  await reuseWith(s, { intercept: (a) => {
    if (!a.startsWith("read-tree ")) return null;
    if (++n > 1) return lose();
    commit(s.wt, "work.txt", "somebody's own\n");
    return null;
  } });
  const r = await reuseWith(s);
  const out = followWayOut(r, s);
  check(`(always changed, ${what}) the steps run through and the note goes: ${out.failed} / ${JSON.stringify(status(s))}`, out.failed.length === 0 && !marked(s) && shows.test(status(s)));
  const after = await reuseWith(s);
  check(`(always changed, ${what}) the next start is not interrupted again: ${whyOf(after).slice(0, 120)}`, !after.unprotected && !marked(s) && read(s.wt, "work.txt") === "somebody's own\n");
}

// ── an open merge at the way out ────────────────────────────────────────────────────────────────────
{
  const s = await diedBetween();
  const mergeHead = path.join(gitDir(s), "MERGE_HEAD");
  fs.writeFileSync(mergeHead, `${head(s.repo)}\n`);
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  check(`(open merge) the first step names it and the steps stop: ${out.failed}`, out.ran === 1 && /open: MERGE_HEAD/.test(out.failed[0] ?? "") && fs.existsSync(mergeHead) && marked(s));
}

// ── a folder at the note's name: the manager is told the full path ───────────────────────────────────
for (const moved of [true, false]) {
  const s = await fresh();
  if (moved) { put(s.wt, "a.txt", "EDIT\n"); advanceMain(s); }
  fs.mkdirSync(markerPath(s));
  const r = await reuseWith(s);
  const manager = r.unprotected?.forManager ?? "";
  check(`(folder at the note's name, main ${moved ? "moved" : "not moved"}) the manager gets its full path: ${manager.slice(-200)}`, manager.includes(markerPath(s)) && /move it away/.test(manager));
  check(`(folder at the note's name, main ${moved ? "moved" : "not moved"}) the worker does not`, !toWorker(r, s).includes(RECUT_MARKER_NAME));
}

// ── the paragraph for staged work: a removal, a name to quote, a conflicted entry ───────────────────
const ODD = "-new $(echo x) 'é'.txt";
{
  const s = await diedBetween();
  git(s.wt, "rm -q --cached b.txt");
  put(s.wt, ODD, "STAGED\n"); execFileSync("git", ["add", "--", ODD], { cwd: s.wt, stdio: "pipe" }); put(s.wt, ODD, "on disk\n");
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  const failed = saveStaged(r, s, out.keep);
  check(`(staged paragraph) a new name to quote is written out in both versions: ${failed}`, out.ran === 2 && failed.length === 0 && read(out.saved, ODD) === "on disk\n" && read(`${out.saved}.staged`, ODD) === "STAGED\n");
  check("(staged paragraph) a staged removal has no staged file, and the text says so", read(`${out.saved}.staged`, "b.txt") === null && read(out.saved, "b.txt") === "MAIN-b\n" && /staged as removed has no staged file/.test(r.unprotected.forManager));
}
{
  const s = await diedBetween();
  const blob = (body) => execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: s.wt, input: body, encoding: "utf8" }).trim();
  const entries = ["OURS\n", "THEIRS\n"].map((body, i) => `100644 ${blob(body)} ${i + 2}\ta.txt`).join("\n");
  execFileSync("git", ["update-index", "--index-info"], { cwd: s.wt, input: `0 ${"0".repeat(40)}\ta.txt\n${entries}\n` });
  put(s.wt, "a.txt", "half resolved\n");
  const listed = git(s.wt, "ls-files -s a.txt");
  const r = await reuseWith(s, { limits: tight });
  const out = followWayOut(r, s);
  const failed = saveStaged(r, s, out.keep);
  check(`(staged paragraph, conflicted entry) the command fails as the text says: ${failed}`.slice(0, 300), failed.length === 1 && /unmerged/.test(failed[0]) && /called unmerged/.test(r.unprotected.forManager));
  check("(staged paragraph, conflicted entry) and nothing is lost", git(s.wt, "ls-files -s a.txt") === listed && read(s.wt, "a.txt") === "half resolved\n" && read(out.saved, "a.txt") === "half resolved\n" && marked(s));
}

process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
