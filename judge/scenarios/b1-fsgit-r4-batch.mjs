// fs-git B1 round 4: what merge_batch lands, drops and rewrites per candidate. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const skip = (c) => c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
const batch = async (f, ...ws) => (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: ws.map((w) => w.id) })).data;
const answered = (r) => r.noteTag === undefined;
const shaOf = (row) => ("sha" in row ? row.sha : row.sha8);
const mainBranch = (repo) => git(repo, "symbolic-ref", "--short", "HEAD");

export default [
  S("merge-batch-drops-a-branch-whose-merge-commit-is-not-a-pure-forward-of-main", "merge_batch lands a branch whose own merge commit only forwards main, with its own commits and no merge commit on main, and drops a branch whose merge brings a side branch main does not have, naming the merge sha and telling it to rebase onto main, while the good branch still lands", ["merge_batch", "worker_merge"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n", "shared.txt": "orig\n" });
    if (!canBatch(f.repo)) { skip(c); return; }
    c.status("raise the worker cap so five candidates can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const main = mainBranch(f.repo);
    const fwd = await doneWorker(c, f.mgr, { "fwd.txt": "own work\n" });
    const side = await doneWorker(c, f.mgr, { "side.txt": "own work\n" });
    const good = await doneWorker(c, f.mgr, { "good.txt": "good\n" });
    const hand = await doneWorker(c, f.mgr, { "shared.txt": "worker-line\n" });
    const own = await doneWorker(c, f.mgr, { "own3b.txt": "own work\n" });
    c.commitIn(f.repo, "main-adv.txt", "main moved\n", "chore(judge): main moves on");
    c.commitIn(f.repo, "shared.txt", "main-line\n", "chore(judge): main edits the shared file");
    try { git(hand.worktreePath, "merge", "--no-ff", "-m", "Merge main with a hand-resolved conflict", main); } catch { /* the conflict is the point */ }
    fs.writeFileSync(path.join(hand.worktreePath, "shared.txt"), "resolved by hand\n");
    git(hand.worktreePath, "add", "shared.txt");
    git(hand.worktreePath, "commit", "-q", "--no-edit");
    const handSha = git(hand.worktreePath, "rev-parse", "--short=7", "HEAD");
    git(own.worktreePath, "merge", "--no-ff", "--no-commit", main);
    fs.writeFileSync(path.join(own.worktreePath, "extra-in-merge.txt"), "added inside the merge\n");
    git(own.worktreePath, "add", "extra-in-merge.txt");
    git(own.worktreePath, "commit", "-q", "-m", "Merge main and add a file inside the merge");
    const ownSha = git(own.worktreePath, "rev-parse", "--short=7", "HEAD");
    git(fwd.worktreePath, "merge", "--no-ff", "-m", "Merge main into the worker", main);
    c.commitIn(fwd.worktreePath, "fwd-after.txt", "after the forward\n", "feat(judge): own commit after the forward");
    git(side.worktreePath, "checkout", "-q", "-b", "side-line");
    c.commitIn(side.worktreePath, "side-only.txt", "not on main\n", "feat(judge): a side line");
    git(side.worktreePath, "checkout", "-q", side.branch);
    git(side.worktreePath, "merge", "--no-ff", "-m", "Merge the side line", "side-line");
    const mergeSha = git(side.worktreePath, "rev-parse", "--short=7", "HEAD");
    const r = await batch(f, fwd, side, good, hand, own);
    dbg("batch", r);
    const landedRow = (w) => (r.landed ?? []).find((l) => l.branch === w.branch);
    const fallbackRow = (w) => (r.fallback ?? []).find((x) => x.workerSessionId === w.id);
    c.eq("the batch is ok and lands two of the three branches", [r.ok, r.landedCount], [true, 2]);
    c.eq("(1) the forward-only branch lands in the batch: its own commits are on main and it is not a fallback", [!!landedRow(fwd), !!fallbackRow(fwd), onMain(f.repo, "fwd.txt"), onMain(f.repo, "fwd-after.txt")], [true, false, true, true]);
    c.eq("(1) no merge commit of the forward reached main", git(f.repo, "log", "--merges", "--format=%s", main).split("\n").filter((s) => /Merge main into the worker/.test(s)), []);
    c.eq("(control) the good branch lands too", [!!landedRow(good), onMain(f.repo, "good.txt")], [true, true]);
    const d = fallbackRow(side);
    c.check("(4) the side-merge branch is left out of the batch, its reason naming the merge sha, that the side parent is not reachable from main and the rebase remedy", !!d && d.reason.includes(mergeSha) && /not reachable from main/.test(d.reason) && /rebase onto main/.test(d.reason), JSON.stringify(r.fallback));
    c.eq("(4) it is not in the landed rows", !!landedRow(side), false);
    const h = fallbackRow(hand);
    c.check("(3) the hand-resolved merge is left out, its reason naming the merge sha and conflict-resolution content, not unreachability, and the rebase remedy", !!h && h.reason.includes(handSha) && /conflict-resolution content/.test(h.reason) && !/not reachable/.test(h.reason) && /rebase onto main/.test(h.reason), JSON.stringify(r.fallback));
    const o = fallbackRow(own);
    c.check("(3b) a textually clean merge that adds a file of its own is left out too, naming resolution content", !!o && o.reason.includes(ownSha) && /conflict-resolution content/.test(o.reason), JSON.stringify(r.fallback));
    c.eq("(3) neither is in the landed rows", [!!landedRow(hand), !!landedRow(own)], [false, false]);
  }),

  S("merge-batch-strips-worker-session-trailers-keeps-authorship-and-leaves-out-an-empty-message-tip", "merge_batch lands each of a branch's own commits with the worker's author and date, strips a worker's Claude-Session trailer from every landed commit and counts them per branch while keeping its own branch trailer on the tip, lands a tip whose message is a lone form-feed with its quoted stale branch trailer stripped, and leaves out a tip whose message is empty, naming the cleanup defect", ["merge_batch"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    if (!canBatch(f.repo)) { skip(c); return; }
    c.status("raise the worker cap so four candidates can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const base =git(f.repo, "rev-parse", "HEAD");
    const AUTHOR = "Other Dev <other@judge.test>";
    const commit = (wt, file, text, msg, extra = []) => {
      fs.writeFileSync(path.join(wt, file), text);
      git(wt, "add", file);
      git(wt, "commit", "-q", "--author", AUTHOR, ...extra, ...msg);
    };
    const taint = await doneWorker(c, f.mgr, { "taint-0.txt": "0\n" });
    commit(taint.worktreePath, "taint-1.txt", "1\n", ["-m", "feat(judge): taint 1", "-m", "first body text", "-m", "Claude-Session: judge-fixture-token"], ["--date", "2020-01-02T03:04:05"]);
    commit(taint.worktreePath, "taint-2.txt", "2\n", ["-m", "feat(judge): taint 2", "-m", "Claude-Session: judge-fixture-token"], ["--date", "2020-02-03T04:05:06"]);
    const sourceTimes = git(taint.worktreePath, "log", `${base}..HEAD`, "--format=%s|%an|%at").split("\n").sort();
    const clean = await doneWorker(c, f.mgr, { "clean.txt": "c\n" });
    const ff = await doneWorker(c, f.mgr, { "ff-0.txt": "0\n" });
    const msgDir = tempDir("ljm-");
    c._cleanup.push(msgDir);
    const ffMsg = path.join(msgDir, "ff-msg.txt");
    fs.writeFileSync(ffMsg, "\f\nLoom-Worker-Branch: some-other-branch\n");
    fs.writeFileSync(path.join(ff.worktreePath, "ff-1.txt"), "1\n");
    git(ff.worktreePath, "add", "ff-1.txt");
    git(ff.worktreePath, "commit", "-q", "-F", ffMsg);
    const empty = await doneWorker(c, f.mgr, { "empty-0.txt": "0\n" });
    fs.writeFileSync(path.join(empty.worktreePath, "empty-1.txt"), "1\n");
    git(empty.worktreePath, "add", "empty-1.txt");
    git(empty.worktreePath, "commit", "-q", "--allow-empty-message", "-m", "");
    c.eq("(setup) the empty branch's tip message really is empty", git(empty.worktreePath, "log", "-1", "--format=%B"), "");

    const r = await batch(f, taint, clean, ff, empty);
    dbg("batch", r);
    const landedRow = (w) => (r.landed ?? []).find((l) => l.branch === w.branch);
    const left = (w) => (r.fallback ?? []).find((x) => x.workerSessionId === w.id);
    c.eq("the batch is ok and lands the three readable branches", [r.ok, !!landedRow(taint), !!landedRow(clean), !!landedRow(ff), !!landedRow(empty)], [true, true, true, true, false]);
    const bodies = git(f.repo, "log", `${base}..HEAD`, "--format=%B%x00").split("\0");
    c.eq("(8) no landed commit carries a Claude-Session trailer", bodies.some((b) => /Claude-Session/.test(b)), false);
    if (answered(r)) c.eq("(8) the tainted branch counts both stripped trailers and the clean one none (answered path only)", [landedRow(taint)?.strippedTrailerCount, landedRow(clean)?.strippedTrailerCount], [2, 0]);
    c.eq("(8) the tainted branch's tip still carries its own branch trailer", git(f.repo, "log", "-1", "--grep", "feat(judge): taint 2", "--format=%(trailers:key=Loom-Worker-Branch,valueonly)").trim(), taint.branch);
    c.eq("(8) the non-tip commit keeps its body text and loses only the trailer line", git(f.repo, "log", "-1", "--grep", "feat(judge): taint 1", "--format=%b").trim(), "first body text");
    const landedTimes = git(f.repo, "log", `${base}..HEAD`, "--format=%s|%an|%at").split("\n").filter((l) => /taint [12]\|/.test(l)).sort();
    c.eq("(8) each landed commit keeps the worker's author and original author date", landedTimes, sourceTimes.filter((l) => /taint [12]\|/.test(l)));
    const ffBody = landedRow(ff) ? execFileSync("git", ["show", "-s", "--format=%B", shaOf(landedRow(ff))], { cwd: f.repo, encoding: "utf8" }).replaceAll("\r\n", "\n") : "";
    c.eq("(E4) the lone form-feed tip landed with its first paragraph still the form-feed", ffBody.split(/\n(?:[ \t]*\n)+/)[0], "\f");
    c.eq("(E4) the landed trailer names this branch, and its quoted stale branch trailer is gone", [git(f.repo, "show", "-s", "--format=%(trailers:key=Loom-Worker-Branch,valueonly)", landedRow(ff) ? shaOf(landedRow(ff)) : "HEAD").trim() === ff.branch, ffBody.includes("some-other-branch")], [true, false]);
    if (answered(r)) c.eq("(E4) the stripped quoted trailer was counted (answered path only)", (landedRow(ff)?.strippedReservedLineCount ?? 0) > 0, true);
    const e = left(empty);
    c.check("(E1) the empty-message tip is left out, its reason naming the cleanup or unreadable defect", !!e && /cleanup|unreadable/i.test(e.reason), JSON.stringify(r.fallback));
    c.eq("(E1) its commit message never landed as an empty-subject commit before the fallback", landedRow(empty), undefined);
  }),
];
