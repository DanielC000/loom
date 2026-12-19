// B1 DB round 16, the boot pass's fail-open skip (the readable half of TS test mainline-watch-reads section C, and the cause of the round 15 ff-unverified flake): a repo whose head names no branch is skipped without a store or an event, and the pass still stores the keys after it.
// The TS test makes the git readers fail in process (a timeout, a spawn error); the judge has no route that makes a reader error, so the skip is reached through the documented "detached or unborn HEAD: nothing to watch" return of the same head read.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { alertsOf, bootPass, branchOf, head, humanCommit, oneProject, TAIL, watermark } from "../lib/mainline.mjs";
import { git, gitOk } from "../lib/fsgit.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["GET /api/orchestration/events", "POST /api/projects", "PATCH /api/projects/:id"];

export default [
  own("db-mainline-boot-pass-skips-a-repo-with-no-branch-head-without-a-store-or-an-event-and-still-stores-the-keys-after-it", "at boot a repo whose HEAD is detached keeps its watermark and files nothing while the next repo key is still stored, so the trailing-key wait alone proves nothing about the key before it, and the next boot with the branch back moves the watermark to the tip, and so does a check whose ancestry read fails", COVERS, async (c) => {
    const { repo, p, w0, tail } = await oneProject(c, "mw-skip");
    const main = branchOf(repo);
    let h1;
    await bootPass(c, p.id, (db, attempt) => { if (attempt === 0) { h1 = humanCommit(repo, "chore(judge): a commit the skipped check never reads"); git(repo, "checkout", "-q", "--detach"); } });
    c.eq("(setup) the repo is detached at a commit past the watermark", [gitOk(repo, "symbolic-ref", "-q", "HEAD"), head(repo), h1 !== w0], [false, h1, true]);
    c.eq("the skipped check leaves its watermark where it was and files nothing", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length], [w0, 0]);
    c.eq("(control) the pass still went on and stored the trailing key at its own tip, which is all the trailing-key wait can show", watermark(c, p.id, TAIL)?.sha, head(tail.path));
    const boots = await bootPass(c, p.id, (db, attempt) => { git(repo, "checkout", "-q", attempt === 0 ? "--detach" : main); }, { until: () => watermark(c, p.id)?.sha === h1 });
    c.eq("with the branch checked out again the watermark moves to the tip, nothing is filed, and a value-anchored wait took the second boot for it", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length, boots], [h1, 0, 2]);

    const held = tempDir("ljo-");
    c._cleanup.push(held);
    const loose = (sha) => path.join(repo, ".git", "objects", sha.slice(0, 2), sha.slice(2));
    let h2;
    await bootPass(c, p.id, (db, attempt) => {
      if (attempt > 0) return;
      h2 = humanCommit(repo, "chore(judge): a commit whose object file goes missing");
      fs.renameSync(loose(h2), path.join(held, "obj"));
    });
    c.eq("(setup) main names a commit whose object is missing, so the ancestry read of the move fails while the head read does not", [head(repo), gitOk(repo, "merge-base", "--is-ancestor", h1, h2)], [h2, false]);
    c.eq("a check whose ancestry read fails leaves its watermark, files nothing, and the pass still stores the trailing key", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length, watermark(c, p.id, TAIL)?.sha], [h1, 0, head(tail.path)]);
    await bootPass(c, p.id, (db, attempt) => { if (attempt === 0) fs.renameSync(path.join(held, "obj"), loose(h2)); }, { until: () => watermark(c, p.id)?.sha === h2 });
    c.eq("with the object back the same move is read as explained: the watermark moves to it and nothing is filed", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length], [h2, 0]);
  }),
];
