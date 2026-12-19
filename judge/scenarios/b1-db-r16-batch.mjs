// B1 DB round 16, the mainline check on merge_batch (TS test mainline-watch-batch, card 59d2577a): first sight is silent, a move of main made between two batches is alerted once with a trust freeze, and a first sight on a stray branch seeds with one notice.
// Two scenarios, each on its own project, so a kill stops at the half it belongs to. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38): both skip there.
import { alertsOf, branchOf, head, humanCommit, metaOf, nudgeProbe, plantMeta, plantW, watermark, wKey } from "../lib/mainline.mjs";
import { doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const COVERS = ["merge_batch", "GET /api/orchestration/events", "POST /api/sessions/:id/input"];
const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const landedTwo = (r) => [r?.ok, r?.landed?.length];

/** A manager project with a raised worker cap, a nudge probe, batch candidates made in pairs and a settled merge_batch call; null (after a skip) on a git without merge-tree --write-tree. */
async function batchFixture(c) {
  const { repo, p, mgr } = await fixture(c);
  if (!canBatch(repo)) { c.skip("the merge_batch landings", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return null; }
  c.status("(setup) the worker cap is raised so a refused batch's candidates can stay live", await setCfg(c, p, { maxConcurrentWorkers: 50 }), 200);
  const probe = nudgeProbe(c, mgr);
  let marks = 0;
  let seq = 0;
  return {
    repo, p, mgr, probe, main: branchOf(repo),
    nudges: async () => { await probe.afterWarnings(`judge-batch-marker-${++marks}`); return probe.count(); },
    pair: async () => { const n = ++seq; return [await doneWorker(c, mgr, { [`p${n}a.txt`]: "a\n" }, `feat(judge): batch ${n} one`), await doneWorker(c, mgr, { [`p${n}b.txt`]: "b\n" }, `feat(judge): batch ${n} two`)]; },
    batch: async (ws) => (await mgr.orch.callSettled("merge_batch", { workerSessionIds: ws.map((w) => w.id) })).data,
  };
}

export default [
  own("db-mainline-batch-landings-start-silent-and-alert-once-on-a-move-made-between-batches-with-a-trust-freeze", "a first batch files nothing and stores the landed tip, a worker's bare update-ref of main between batches gives the next batch exactly one move event carrying both evidences and one trust-freeze event with a nudge each while it still lands, and the batch after and one after a human commit file nothing", COVERS, async (c) => {
    const x = await batchFixture(c);
    if (!x) return;
    const { repo, p, mgr, main, nudges, pair, batch } = x;
    c.eq("(setup) no watermark exists before the first batch", watermark(c, p.id), null);
    const r0 = await batch(await pair());
    c.eq("the first batch lands both branches", landedTwo(r0), [true, 2]);
    c.eq("a first sight through a batch files no event and no nudge and stores the landed tip on the branch", [(await alertsOf(c, p.id)).length, await nudges(), watermark(c, p.id)], [0, 0, { branch: main, sha: head(repo) }]);

    const c1 = await doneWorker(c, mgr, { "c1.txt": "c\n" }, "feat(judge): the worker that writes main");
    const bypass = git(c1.worktreePath, "rev-parse", "HEAD");
    const ws1 = await pair();
    git(c1.worktreePath, "update-ref", `refs/heads/${main}`, bypass);
    git(repo, "reset", "-q", "--hard");
    c.eq("(setup) the worker's write moved the canonical branch to its tip", head(repo), bypass);
    const r1 = await batch(ws1);
    c.eq("the batch still lands", landedTwo(r1), [true, 2]);
    const evs1 = await alertsOf(c, p.id);
    const move = evs1.find((e) => e.detail?.evidence?.includes("reflog-raw-write"));
    const freeze = evs1.find((e) => e.detail?.source === "landing-trust-freeze");
    c.eq("it files exactly TWO events: the move alert (high, the worker's tip as to and a suspect) and the trust freeze (high, tip-mismatch evidence)", [evs1.length, move?.detail?.severity, move?.detail?.evidence?.includes("loom-branch-reachable"), move?.detail?.to, move?.detail?.suspectShas?.includes(bypass), move?.detail?.branch, move?.detail?.repoKey, freeze?.detail?.severity, freeze?.detail?.evidence], [2, "high", true, bypass, true, main, "primary", "high", ["untrusted-tip-mismatch"]]);
    c.eq("it nudges the manager twice, once for each, and the watermark is the batch's landed tip", [await nudges(), watermark(c, p.id)?.sha], [2, head(repo)]);

    const r2 = await batch(await pair());
    c.eq("the next batch lands and neither alert is filed again", [...landedTwo(r2), (await alertsOf(c, p.id)).length, await nudges()], [true, 2, 2, 2]);

    humanCommit(repo, "docs(judge): a human commit between batches");
    const r3 = await batch(await pair());
    c.eq("a human commit between batches files nothing and the batch after it stores its own tip", [...landedTwo(r3), (await alertsOf(c, p.id)).length, watermark(c, p.id)?.sha], [true, 2, 2, head(repo)]);
  }),

  own("db-mainline-batch-first-sight-on-a-stray-branch-seeds-with-one-notice-and-a-corrupt-watermark-row-refuses-the-landing-untouched", "a first-sight batch on a branch other than the resolvable default seeds the watermark from it with one low event and one nudge that a repeat does not renew, and a batch over an unreadable watermark row is refused with the row left byte for byte while the same batch lands once a valid row is back", COVERS, async (c) => {
    const x = await batchFixture(c);
    if (!x) return;
    const { repo, p, main, probe, nudges, pair, batch } = x;
    const other = "judge-some-other-mainline";
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${other}`);
    c.eq("(setup) no watermark exists and the repo's default names another branch than the checkout", [watermark(c, p.id), git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), branchOf(repo)], [null, `origin/${other}`, main]);
    const r6 = await batch(await pair());
    const stray = (await alertsOf(c, p.id)).filter((e) => e.detail?.evidence?.includes("first-sight-seeded-stray"));
    c.eq("a first-sight batch lands, seeds the watermark from the checked-out branch and files ONE low event naming it and the default", [...landedTwo(r6), watermark(c, p.id), (await alertsOf(c, p.id)).length, stray.length, stray[0]?.detail?.severity, stray[0]?.detail?.branch, stray[0]?.detail?.expectedBranch], [true, 2, { branch: main, sha: head(repo) }, 1, 1, "low", main, other]);
    const nudged = await nudges();
    const text = probe.texts().find((t) => t.includes("first-sight-seeded-stray")) ?? "";
    c.eq("and tells the manager once, naming both branches and the remedy", [nudged, text.includes(main), text.includes(other), text.includes("git remote set-head origin -a")], [1, true, true, true]);
    editLive(c, (db) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(wKey(p.id)));
    const r7 = await batch(await pair());
    c.eq("a repeat first-sight batch on the same fact lands, seeds again and files no second event or nudge", [...landedTwo(r7), watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length, await nudges()], [true, 2, head(repo), 1, 1]);

    editLive(c, (db) => plantMeta(db, wKey(p.id), "not json at all"));
    const corrupt = await pair();
    const r4 = await batch(corrupt);
    c.eq("a batch over an unreadable watermark row is refused with nothing landed, flagged as that, each candidate named, and the row left byte for byte", [r4?.ok, r4?.landed?.length, r4?.watermarkUnreadable, r4?.fallback?.map((f) => f.workerSessionId).sort(), metaOf(c, wKey(p.id))], [false, 0, true, corrupt.map((w) => w.id).sort(), "not json at all"]);
    editLive(c, (db) => plantW(db, p.id, main, head(repo)));
    const r5 = await batch(corrupt);
    c.eq("(control) with a valid row back the same candidates land and the watermark moves to the tip", [...landedTwo(r5), watermark(c, p.id)?.sha], [true, 2, head(repo)]);
  }),
];
