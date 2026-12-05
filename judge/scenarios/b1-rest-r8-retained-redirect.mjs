// B1 REST round 8, the retained-worktree list beside a live worker and a redirected worktree (TS test worktree-retained-backlog, the protected-live-worker and verification-refused legs): a worker that stays live across the restart is not listed though its worktree holds an unmerged commit, and a retained worktree whose private commondir is redirected to a decoy clone is still listed, now named as a verification refusal with the probe that refused. The decoy is built beside the worktree and the commondir file is edited on disk, as a worker could.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: "ignore" });
const gitOut = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

export default [
  own("rest-retained-worktrees-leave-out-a-live-worker-and-name-a-redirected-worktree-as-a-verification-refusal", "after a restart the retained list names a stopped worker's committed worktree and a staged-only one, with no refusal marker, and leaves out a worker that is live again though its worktree holds an unmerged commit; once the staged worker's private commondir is redirected to a decoy clone holding a same-named branch with the matching staged content, the next read still lists it, now with verificationRefused true, a dirty-tree reason and a detail naming the refused probe, and the other entry carries no marker", ["GET /api/worktrees/retained"], async (c) => {
    const mgr = await c.manager();
    const stopped = async (title, edit) => {
      const w = await c.worker(mgr, { title });
      edit(w);
      c.eq(`(setup) ${title} is stopped`, (await mgr.orch.call("worker_stop", { workerSessionId: w.id })).isError ?? false, false);
      return w;
    };
    const committed = await stopped("feat(judge): redirect committed", (w) => c.commitIn(w.worktreePath, "kept.txt", "unmerged work\n", "feat(judge): unmerged commit"));
    const staged = await stopped("feat(judge): redirect staged", (w) => { fs.writeFileSync(path.join(w.worktreePath, "staged.txt"), "staged-but-uncommitted work\n"); git(w.worktreePath, "add", "staged.txt"); });
    const live = await c.worker(mgr, { title: "feat(judge): redirect live" });
    c.commitIn(live.worktreePath, "live.txt", "unmerged work of a live worker\n", "feat(judge): live unmerged commit");
    await c.idle(live.id);
    const liveBoots = c.bootCount(live.id);

    await c.daemon.restart();
    await c.bootAfter(live.id, liveBoots, { timeoutMs: 60000 });
    await waitFor(async () => (await c.api.get("/api/worktrees/retained")).json?.count >= 2, { what: "the boot's worktree pass has recorded the two stopped workers", timeoutMs: 40000 });
    const row = await c.sessionRow(live.id);
    const base = (await c.api.get("/api/worktrees/retained")).json;
    const byId = Object.fromEntries(base.entries.map((e) => [e.sessionId, e]));
    c.eq("(a) the live worker is running again with its unmerged commit on its branch and its worktree on disk", [row?.processState, fs.existsSync(path.join(live.worktreePath, "live.txt")), gitOut(live.worktreePath, "log", "-1", "--format=%s")], ["live", true, "feat(judge): live unmerged commit"]);
    c.eq("(b) only the two stopped workers are listed: the live worker's worktree is left out", [base.count, base.entries.map((e) => e.sessionId).sort()], [2, [committed.id, staged.id].sort()]);
    c.eq("(c) the committed entry reads unmerged commits and the staged one a dirty tree, neither with a refusal marker", [byId[committed.id].reason, byId[staged.id].reason, byId[staged.id].commitsAhead, "verificationRefused" in byId[committed.id], "verificationRefused" in byId[staged.id], "refusalDetail" in byId[staged.id]], ["unmerged-commits", "dirty-tree", 0, false, false, false]);

    const decoy = tempDir("jr-decoy-");
    c._cleanup.push(decoy);
    const repoOf = mgr.p.repoPath;
    fs.rmSync(decoy, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", repoOf, decoy], { stdio: "ignore" });
    git(decoy, "checkout", "-q", "-b", staged.branch);
    fs.writeFileSync(path.join(decoy, "staged.txt"), "staged-but-uncommitted work\n");
    git(decoy, "add", "staged.txt");
    git(decoy, "commit", "-q", "-m", "decoy: pre-baked matching blob");
    const gitdirLine = fs.readFileSync(path.join(staged.worktreePath, ".git"), "utf8").trim();
    const privateGitDir = path.resolve(staged.worktreePath, gitdirLine.replace(/^gitdir:\s*/, ""));
    fs.writeFileSync(path.join(privateGitDir, "commondir"), `${path.join(decoy, ".git")}\n`);

    const after = (await c.api.get("/api/worktrees/retained")).json;
    const e = after.entries.find((x) => x.sessionId === staged.id);
    c.eq("(d) the redirected worktree is still listed, with the other entry and no more", [after.count, after.entries.map((x) => x.sessionId).sort()], [2, [committed.id, staged.id].sort()]);
    c.eq("(d) it is named as a verification refusal with a dirty-tree reason and the refused probe", [e?.verificationRefused, e?.reason, e?.refusalDetail], [true, "dirty-tree", "the worktree's own dirty-tree probe refused (a redirected commondir)"]);
    c.eq("(d) the untouched entry still carries no marker", ["verificationRefused" in after.entries.find((x) => x.sessionId === committed.id)], [false]);
  }),
];
