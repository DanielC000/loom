// B1 DB round 23, the batch landing's ledger rows (TS test batch-intermediate-candidates-ledger-recorded, card c13666c6): a two-candidate merge_batch writes ONE ledger row for the whole batch, and both candidates still read as landed after their branches are gone.
// The TS test reads findLandedSquashCommit in process; here the same fact is read through the product: a worker_merge_confirm on each finalized candidate (its branch deleted by the batch) must answer from the recorded landing, not merge again.
// The ledger row counts (TS L67, L79) are read from the daemon's own DB file with a read-only handle (no route returns them), after the daemon wrote them.
import { confirm, doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";
import { openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const rowsOf = (c, projectId) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT branch, base, tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = 'primary' ORDER BY id").all(projectId).map((r) => ({ ...r })); } finally { db.close(); } };
const landedCommits = (repo, branch) => git(repo, "log", "--format=%H", `--grep=Loom-Worker-Branch: ${branch}`, "HEAD").split("\n").filter(Boolean);

export default [
  own("db-a-two-candidate-batch-writes-one-ledger-row-and-both-candidates-still-read-as-landed-once-their-branches-are-gone", "after a warm-up landing and a two-candidate merge_batch the project has one ledger row from the warm-up and one more for the whole batch, both worker branches are gone, the batch's last landed commit is the main tip and the first is a strict ancestor of it, and a confirm on either candidate lands nothing new", ["merge_batch", "worker_merge_confirm"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    if (!gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD")) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("(setup) the worker cap is raised so both candidates can stay live", await setCfg(c, p, { maxConcurrentWorkers: 50 }), 200);
    const warm = await doneWorker(c, mgr, { "warm.txt": "w\n" }, "feat(judge): warm-up landing");
    c.eq("the warm-up landing merges", (await confirm(mgr, warm)).merged, true);
    const afterWarm = rowsOf(c, p.id);
    c.eq("the warm-up's first-sight landing wrote exactly one ledger row", afterWarm.length, 1);

    const a = await doneWorker(c, mgr, { "a.txt": "a\n" }, "feat(judge): batch candidate a");
    const b = await doneWorker(c, mgr, { "b.txt": "b\n" }, "feat(judge): batch candidate b");
    const r = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.eq("the batch lands both candidates", [r?.ok, r?.landed?.length], [true, 2]);
    const afterBatch = rowsOf(c, p.id);
    c.eq("the batch added exactly one ledger row, not one per candidate", afterBatch.length, afterWarm.length + 1);
    c.eq("a's worker branch is gone", git(repo, "branch", "--list", a.branch), "");
    c.eq("b's worker branch is gone", git(repo, "branch", "--list", b.branch), "");

    const head = git(repo, "rev-parse", "HEAD");
    const [aShas, bShas] = [landedCommits(repo, a.branch), landedCommits(repo, b.branch)];
    c.eq("each candidate has exactly one landed commit carrying its own branch trailer", [aShas.length, bShas.length], [1, 1]);
    c.eq("b's landed commit is the main tip and the batch row's tip", [bShas[0], afterBatch[afterBatch.length - 1].tip], [head, head]);
    c.eq("a's landed commit is a different commit and a strict ancestor of the main tip", [aShas[0] !== head, git(repo, "merge-base", aShas[0], head)], [true, aShas[0]]);

    const before = git(repo, "rev-parse", "HEAD");
    const ra = await confirm(mgr, a);
    const rb = await confirm(mgr, b);
    c.eq("a confirm on candidate a (not the batch's last commit) answers from the recorded landing", [ra.merged, ra.error ?? null], [true, null]);
    c.eq("a confirm on candidate b answers from the recorded landing", [rb.merged, rb.error ?? null], [true, null]);
    c.eq("neither confirm moved main and the ledger gained no row", [git(repo, "rev-parse", "HEAD"), rowsOf(c, p.id).length], [before, afterBatch.length]);
  }),
];
