// A main that moved outside Loom is flagged at the next landing.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function landOne(c, mgr, title, file, text) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, file, text, title);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
  await mgr.orch.call("worker_merge", { workerSessionId: w.id });
  return { w, confirm: (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data };
}

export default [
  S("main-moved-outside-loom-files-a-high-alert-at-the-next-landing", "a commit made on main outside Loom after a landing leaves the next landing in place but files one high mainline_moved_outside_loom alert naming the branch", ["worker_merge_confirm (mainline watermark)", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const alerts = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === mgr.p.id);
    const first = await landOne(c, mgr, "feat(judge): first landing", "one.txt", "1\n");
    c.eq("the first landing merges", first.confirm.merged, true);
    c.eq("no alert after a landing that followed Loom's own trail", await alerts(), []);
    fs.writeFileSync(path.join(c.knownPaths.repo, "outside.txt"), "outside\n");
    git(c.knownPaths.repo, "add", "outside.txt"); git(c.knownPaths.repo, "commit", "-q", "-m", "chore(judge): outside commit");
    const outside = git(c.knownPaths.repo, "rev-parse", "HEAD").trim();
    const second = await landOne(c, mgr, "feat(judge): second landing", "two.txt", "2\n");
    c.eq("the landing is not blocked by the foreign commit", second.confirm.merged, true);
    const found = await alerts();
    c.eq("exactly one alert is filed", found.length, 1);
    const d = found[0]?.detail ?? {};
    c.eq("it is high severity and names the project", [d.severity, d.projectId], ["high", mgr.p.id]);
    c.eq("it is the landing-trust-freeze alert with the documented fields", [d.source, d.evidence, Object.keys(d).sort()], ["landing-trust-freeze", ["untrusted-tip-mismatch"], ["branch", "evidence", "from", "projectId", "rawReflogMessages", "reason", "repoKey", "severity", "source", "suspectShas", "to"]]);
    c.check("its detail names the foreign commit as the moved-from tip", JSON.stringify(d).includes(outside) || JSON.stringify(d).includes(outside.slice(0, 8)), JSON.stringify(d).slice(0, 400));
  }),

  // Pinned to primary 8191006cc (no record; its test header is the evidence): the sandboxed HOME has no git identity, and
  // a worker behind main needs a real merge commit, which the squash step now makes under Loom's own fallback identity
  // instead of refusing. The id keeps the name of the refusal this scenario used to pin.
  S("merge-confirm-behind-main-needs-a-git-identity", "confirming a worker whose file main also changed elsewhere lands under Loom's fallback identity while the canonical repo has no git identity, and under the configured identity once it has one", ["worker_merge_confirm (union-merge of a stale base)"], async (c) => {
    const mgr = await c.manager();
    const base = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(c.knownPaths.repo, "shared.txt"), base);
    git(c.knownPaths.repo, "add", "shared.txt"); git(c.knownPaths.repo, "commit", "-q", "-m", "chore(judge): base");
    const w = await c.worker(mgr, { title: "feat(judge): edit the top" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "shared.txt", base.replace("line 1\n", "line 1 worker\n"), "feat(judge): edit the top");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
    const w2 = await c.worker(mgr, { title: "feat(judge): edit the middle" });
    await c.idle(w2.id);
    c.commitIn(w2.worktreePath, "shared.txt", base.replace("line 6\n", "line 6 worker\n"), "feat(judge): edit the middle");
    await (await w2.mcp()).call("worker_report", { status: "done", summary: "done" });
    fs.writeFileSync(path.join(c.knownPaths.repo, "shared.txt"), base.replace("line 12\n", "line 12 main\n"));
    git(c.knownPaths.repo, "add", "shared.txt"); git(c.knownPaths.repo, "commit", "-q", "-m", "chore(judge): edit the bottom on main");
    const mainTip = git(c.knownPaths.repo, "rev-parse", "HEAD").trim();
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("the review sees a branch one commit behind main", review.behindMain, 1);
    const landed = (await soloVerdictOfOp(c.api, w.id));
    c.eq("with no git identity the confirm lands anyway, not refused as a squash failure", [landed.merged, landed.squashRefused ?? null], [true, null]);
    c.eq("main moved to the landing and holds both edits", [git(c.knownPaths.repo, "rev-parse", "HEAD").trim() !== mainTip, git(c.knownPaths.repo, "show", "HEAD:shared.txt")], [true, base.replace("line 1\n", "line 1 worker\n").replace("line 12\n", "line 12 main\n")]);
    c.eq("the landing commit is made under Loom's fallback identity", git(c.knownPaths.repo, "log", "-1", "--format=%cn <%ce>").trim(), "Loom <loom@localhost>");
    git(c.knownPaths.repo, "config", "user.email", "judge@loom.test"); git(c.knownPaths.repo, "config", "user.name", "judge");
    const review2 = (await mgr.orch.call("worker_merge", { workerSessionId: w2.id })).data;
    c.eq("the second review sees a branch two commits behind main", review2.behindMain, 2);
    const merged = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w2.id })).data;
    c.eq("with an identity the same kind of confirm merges", merged.merged, true);
    c.eq("and that landing is made under the configured identity, not the fallback", git(c.knownPaths.repo, "log", "-1", "--format=%cn <%ce>").trim(), "judge <judge@loom.test>");
    c.eq("and main holds all three edits", git(c.knownPaths.repo, "show", "HEAD:shared.txt"), base.replace("line 1\n", "line 1 worker\n").replace("line 6\n", "line 6 worker\n").replace("line 12\n", "line 12 main\n"));
  }),
];
