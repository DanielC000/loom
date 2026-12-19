// fs-git B1 round 4: a landing refused because the daemon could not verify where a worker's work is, and the re-call after the refusal is repaired.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, fixture, git } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };

export default [
  S("merge-confirm-refuses-to-judge-stranded-work-when-the-worktrees-common-directory-is-redirected-and-never-replays-that-refusal", "a worker that committed to a branch of its own is refused as stranded work, and while its worktree's private common-directory pointer is redirected to a decoy the confirm is refused as strandedVerificationRefused before any gate runs, and once the pointer is restored the re-call is a new op that reaches the real stranded-work refusal naming the worker's branch", ["worker_merge_confirm (stranded work)"], async (c) => {
    const f = await fixture(c);
    const w = await c.worker(f.mgr, { title: "feat(judge): stranded worker" });
    await c.idle(w.id);
    git(w.worktreePath, "checkout", "-q", "-b", "self-made-branch");
    c.commitIn(w.worktreePath, "stranded.txt", "work on the wrong branch\n", "feat(judge): stranded work");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const gitFile = fs.readFileSync(path.join(w.worktreePath, ".git"), "utf8").trim();
    const privateDir = path.resolve(w.worktreePath, gitFile.replace(/^gitdir:\s*/, ""));
    const pointer = path.join(privateDir, "commondir");
    const real = fs.readFileSync(pointer, "utf8");
    const decoy = tempDir("ljd-");
    c._cleanup.push(decoy);
    fs.writeFileSync(pointer, decoy.replaceAll("\\", "/"));
    const r1 = await confirm(f.mgr, w);
    dbg("redirected", r1);
    c.eq("(1) the redirected worktree is refused as a stranded-verification refusal, the gate never ran and nothing landed", [r1.merged, r1.strandedVerificationRefused, f.gate.ran()], [false, true, false]);
    fs.writeFileSync(pointer, real);
    const r2 = await confirm(f.mgr, w);
    dbg("repaired", r2);
    c.eq("(3) after the pointer is restored the re-call is a new op and reaches the real stranded-work refusal, not the stale one", [r2.opId !== r1.opId, r2.merged, /^stranded work on 'self-made-branch'/.test(r2.reason ?? ""), r2.strandedVerificationRefused], [true, false, true, undefined]);
    c.eq("(3) it names the empty assigned branch, and nothing landed", [(r2.reason ?? "").includes(`assigned branch '${w.branch}' is empty`), git(f.repo, "cat-file", "-t", "HEAD") === "commit" && !fs.existsSync(path.join(f.repo, "stranded.txt"))], [true, true]);
  }),
];
