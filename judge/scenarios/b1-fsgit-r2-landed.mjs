// fs-git B1 round 2: how a card reads as merged once its branch is gone, proven from the landed commit alone.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { doneWorker, fixture, git, setCfg } from "../lib/fsgit.mjs";

const merged = async (c, w) => { const t = (await c.api.get(`/api/tasks/${w.task.id}`)).json; return [t.mergedSha, t.mergedVerification]; };
const gc = (repo) => { git(repo, "reflog", "expire", "--expire=now", "--all"); git(repo, "gc", "-q", "--prune=now"); };
/** Delete a worker's branch ref. Its worktree stays (the live fake engine holds the directory), detached so the branch can go. */
const retire = (repo, w) => { git(w.worktreePath, "checkout", "-q", "--detach"); git(repo, "branch", "-D", w.branch); };

export default [
  S("merge-a-landed-card-reads-pathset-verified-after-its-branch-is-deleted-and-a-forged-one-does-not", "a commit landed by hand with a card's branch trailer and the digest of that branch's changed paths reads the card merged with the pathset verification after the branch is deleted and git has garbage-collected it, the same trailers over another branch's content read not merged, a missing base trailer still verifies, and a branch-trailer-only commit reads trailer-only", ["GET /api/tasks/:id (merged fields)"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    c.status("raise the worker cap: five workers stay live at once", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "file-a.txt": "real branch-a content\n" });
    const x = await doneWorker(c, f.mgr, { "file-x.txt": "real branch-x content\n" });
    const b = await doneWorker(c, f.mgr, { "file-b.txt": "real branch-b content\n" });
    const e = await doneWorker(c, f.mgr, { "file-e.txt": "real branch-e content\n" });
    const d = await doneWorker(c, f.mgr, { "file-d.txt": "real branch-d content\n" });
    const before = git(f.repo, "rev-parse", "HEAD");
    const digest = (w) => crypto.createHash("sha256").update(git(f.repo, "diff", "--name-only", "--no-renames", before, w.branch).split("\n").filter(Boolean).sort().join("\n")).digest("hex");
    /** Squash `content`'s branch onto main as one commit that carries `trailers`, under `w`'s card. */
    const landBy = (w, content, trailers) => {
      git(f.repo, "merge", "--squash", content.branch);
      git(f.repo, "commit", "-q", "-m", `feat: card ${w.task.id.slice(0, 4)} title`, "-m", trailers.join("\n"));
      return git(f.repo, "rev-parse", "HEAD");
    };
    // the digests are taken while every branch still exists
    const dA = digest(a), dX = digest(x), dE = digest(e);

    // (2, 3b) the genuine shape: A's content under A's branch trailer and A's own path-set digest
    const shaA = landBy(a, a, [`Loom-Worker-Branch: ${a.branch}`, `Loom-Worker-Base: ${before}`, `Loom-Worker-PathSet: ${dA}`]);
    retire(f.repo, a);
    c.eq("(2) setup: the branch is gone", git(f.repo, "branch", "--list", a.branch), "");
    c.eq("(2) the card reads merged at that commit with the pathset verification", await merged(c, a), [shaA.slice(0, 7), "pathset"]);
    gc(f.repo);
    c.eq("(3b) after reflog expiry and gc --prune=now it still reads the same", await merged(c, a), [shaA.slice(0, 7), "pathset"]);

    // (1, 3a) X's trailers and X's own digest over B's content
    landBy(x, b, [`Loom-Worker-Branch: ${x.branch}`, `Loom-Worker-Base: ${before}`, `Loom-Worker-PathSet: ${dX}`]);
    retire(f.repo, x);
    c.eq("(1) setup: the commit holds B's file and not X's", [fs.existsSync(path.join(f.repo, "file-b.txt")), fs.existsSync(path.join(f.repo, "file-x.txt"))], [true, false]);
    c.eq("(1) the card does not read as merged by it", await merged(c, x), [null, null]);
    gc(f.repo);
    c.eq("(3a) still not merged after gc", await merged(c, x), [null, null]);

    // (8) the base trailer absent: the path set is verified from the commit's own parent
    const shaE = landBy(e, e, [`Loom-Worker-Branch: ${e.branch}`, `Loom-Worker-PathSet: ${dE}`]);
    retire(f.repo, e);
    c.eq("(8) with no base trailer the card still reads pathset", await merged(c, e), [shaE.slice(0, 7), "pathset"]);

    // (5) only the branch trailer
    const shaD = landBy(d, d, [`Loom-Worker-Branch: ${d.branch}`]);
    retire(f.repo, d);
    c.eq("(5) a branch trailer alone reads merged with the trailer-only verification", await merged(c, d), [shaD.slice(0, 7), "trailer-only"]);
  }),
];
