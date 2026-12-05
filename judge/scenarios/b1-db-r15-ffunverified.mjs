// B1 DB round 15, a landed batch whose watermark advance was lost (TS test mainline-watch-ff-unverified): the next check reads it as an explained move, and a bypass in the same window still alerts.
// The lost advance is PLANTED by rewinding the stored watermark in a stopped daemon's DB; the judge has no route that makes the post-fast-forward re-read fail. Windows-only on a host whose git lacks merge-tree --write-tree (git < 2.38).
import { doneWorker, fixture, git, gitOk } from "../lib/fsgit.mjs";
import { addTail, alertsOf, head, plantW, rebootPass, storedOrder, TAIL, watermark } from "../lib/mainline.mjs";
import { S } from "../lib/runner.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");

export default [
  S("db-mainline-landed-batch-with-a-lost-watermark-advance-reads-as-explained-and-a-bypass-in-the-same-window-alerts", "a batch that landed while the stored watermark stayed at the pre-landing tip is read at the next boot as an explained move: no alert and the watermark catches up, and the same rewind with an untrailered raw write on top alerts with the raw-write evidence", ["merge_batch", "GET /api/orchestration/events"], async (c) => {
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const tail = await addTail(c, f.p.id);
    const pre = head(f.repo);
    c.eq("(setup) no watermark exists for either repo key before the first boot", [watermark(c, f.p.id), watermark(c, f.p.id, TAIL)], [null, null]);
    await rebootPass(c, f.mgr, f.p.id, undefined, { until: () => watermark(c, f.p.id)?.sha === pre });
    c.eq("(setup) the pass read the primary repo before the trailing registry key and stored both at their tips", [storedOrder(c, f.p.id, ["primary", TAIL]), watermark(c, f.p.id)?.sha, watermark(c, f.p.id, TAIL)?.sha], [["primary", TAIL], pre, head(tail.path)]);
    const a1 = await doneWorker(c, f.mgr, { "a1.txt": "a1\n" }, "feat(judge): first batch one");
    const a2 = await doneWorker(c, f.mgr, { "a2.txt": "a2\n" }, "feat(judge): first batch two");
    const r1 = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [a1.id, a2.id] })).data;
    const landed1 = head(f.repo);
    c.eq("(setup) the first batch lands and advances the watermark to the landed tip", [r1.ok, r1.landed?.length, watermark(c, f.p.id)?.sha], [true, 2, landed1]);
    c.eq("a normal green landing files no mainline event", (await alertsOf(c, f.p.id)).length, 0);
    const branch = watermark(c, f.p.id).branch;
    await rebootPass(c, f.mgr, f.p.id, (db) => plantW(db, f.p.id, branch, pre), { until: () => watermark(c, f.p.id)?.sha === landed1 });
    c.eq("a landed, trailered range behind the watermark is explained: no alert, the watermark catches up to the tip, and main itself was not moved", [(await alertsOf(c, f.p.id)).length, watermark(c, f.p.id)?.sha, head(f.repo)], [0, landed1, landed1]);
    const b1 = await doneWorker(c, f.mgr, { "b1.txt": "b1\n" }, "feat(judge): second batch one");
    const b2 = await doneWorker(c, f.mgr, { "b2.txt": "b2\n" }, "feat(judge): second batch two");
    const r2 = (await f.mgr.orch.callSettled("merge_batch", { workerSessionIds: [b1.id, b2.id] })).data;
    const landed2 = head(f.repo);
    c.eq("(setup) the second batch lands", [r2.ok, r2.landed?.length, landed2 !== landed1], [true, 2, true]);
    let bypass;
    await rebootPass(c, f.mgr, f.p.id, (db, attempt) => {
      if (attempt === 0) {
        const tree = git(f.repo, "write-tree");
        bypass = git(f.repo, "commit-tree", "-p", landed2, "-m", "raw bypass, no prefix", tree);
        git(f.repo, "update-ref", `refs/heads/${branch}`, bypass);
        git(f.repo, "reset", "-q", "--hard");
      }
      plantW(db, f.p.id, branch, landed1);
    }, { until: async () => (await alertsOf(c, f.p.id)).length > 0 });
    const evs = await alertsOf(c, f.p.id);
    c.eq("control: the same rewind with an untrailered raw write on top is a high alert with the raw-write evidence, naming the bypass as the tip", [evs.length, evs[0]?.detail?.severity, evs[0]?.detail?.evidence?.includes("reflog-raw-write"), evs[0]?.detail?.to], [1, "high", true, bypass]);
  }),
];
