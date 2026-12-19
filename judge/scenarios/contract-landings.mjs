// The full commit message (%B) of a solo-landed and of a batch-landed commit: subject, auto-assembled body and every reserved trailer.
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const git = (repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const PASS = 'node -e "process.exit(0)"';
const WORDING = { volatileKeys: false, epochs: false };
const setCfg = (c, p, o) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: o });
const doneWorker = async (c, mgr, title, commits) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  for (const [file, text, subject] of commits) c.commitIn(w.worktreePath, file, text, subject);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
  return w;
};
/** Every commit above `base`, oldest first, as `%B` blocks. */
const messagesSince = (repo, base) => git(repo, "log", "--reverse", "--format=--- %B", `${base}..HEAD`);

export default [
  S("contract-solo-landing-commit-message", "a solo-landed worker branch becomes one squash commit whose full message (card title subject, worker-commit body, reserved trailers) is pinned", ["worker_merge_confirm (commit message)"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const repo = c.knownPaths.repo;
    const base = git(repo, "rev-parse", "HEAD").trim();
    const w = await doneWorker(c, mgr, "feat(judge): solo landing", [["a.txt", "a\n", "feat(judge): first worker commit"], ["b.txt", "b\n", "fix(judge): second worker commit"]]);
    await mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const out = (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
    c.eq("the solo landing merged", out.merged, true);
    c.eq("it is one commit on top of the old tip", git(repo, "rev-list", "--count", `${base}..HEAD`).trim(), "1");
    c.golden("message", git(repo, "log", "-1", "--format=%B"), WORDING);
  }),

  S("contract-batch-landing-commit-messages", "a batch landing keeps each branch's own commits, and the full message of every landed commit (the tip with its reserved trailers) is pinned", ["merge_batch (commit messages)"], async (c) => {
    const mgr = await c.manager();
    await setCfg(c, mgr.p, { gateCommand: PASS });
    const repo = c.knownPaths.repo;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch {
      c.skip("the multi-branch merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)");
      return;
    }
    const base = git(repo, "rev-parse", "HEAD").trim();
    const a = await doneWorker(c, mgr, "feat(judge): batch A", [["a1.txt", "a1\n", "feat(judge): batch A first"], ["a2.txt", "a2\n", "feat(judge): batch A second"]]);
    const b = await doneWorker(c, mgr, "feat(judge): batch B", [["b1.txt", "b1\n", "fix(judge): batch B only"]]);
    const batch = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("both branches landed", (batch.landed ?? []).map((x) => x.workerSessionId).sort(), [a.id, b.id].sort());
    c.eq("three commits, none squashed", git(repo, "rev-list", "--count", `${base}..HEAD`).trim(), "3");
    c.golden("messages", messagesSince(repo, base), WORDING);
  }),
];
