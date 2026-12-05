// fs-git B1 round 4: a landing whose worker was cut from a commit the current mainline never incorporated is refused (fork-point ancestry).
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, fixture, git, gitOk, scriptGate } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1800)); };
const onMain = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);

export default [
  S("merge-confirm-refuses-a-worker-cut-from-a-commit-the-checked-out-branch-never-incorporated", "a worker cut from the mainline tip is refused with forkPointDiverged, naming both remedies, once the canonical checkout is on an unrelated branch that diverged earlier, with nothing landed and the checkout untouched, while an ordinary worker whose main advanced and was merged into it three times still lands", ["worker_merge_confirm (fork point)"], async (c) => {
    const f = await fixture(c);
    const root = git(f.repo, "rev-list", "--max-parents=0", "HEAD");
    const cut = git(f.repo, "rev-parse", "HEAD");
    c.check("(A setup) the worker's cut point is not the root commit", root !== cut, `${root} ${cut}`);
    const w = await doneWorker(c, f.mgr, { "worker.txt": "worker A work\n" });
    git(f.repo, "checkout", "-q", "-b", "atlas", root);
    c.commitIn(f.repo, "atlas-only.txt", "atlas work\n", "chore(judge): atlas work");
    const atlasTip = git(f.repo, "rev-parse", "HEAD");
    c.eq("(A setup) the worker's cut point is not an ancestor of the atlas tip", gitOk(f.repo, "merge-base", "--is-ancestor", cut, atlasTip), false);
    const r = await confirm(f.mgr, w);
    dbg("A", r);
    c.eq("(A) refused as forkPointDiverged, not as a diverted branch, and the gate never ran", [r.merged, r.forkPointDiverged, r.branchDiverted, r.gateRan, f.gate.ran()], [false, true, undefined, false, false]);
    c.check("(A) the refusal says recycling cannot clear it", /cannot be cleared by recycling/i.test(r.reason ?? ""), r.reason);
    c.check("(A) the refusal names both remedies: switching the checkout back and a fresh worker", /switch the canonical checkout back/.test(r.reason ?? "") && /fresh worker/.test(r.reason ?? ""), r.reason);
    c.eq("(A) the checkout is untouched on the atlas tip and nothing landed", [git(f.repo, "rev-parse", "HEAD"), git(f.repo, "rev-list", "--count", "HEAD"), onMain(f.repo, "worker.txt")], [atlasTip, String(Number(git(f.repo, "rev-list", "--count", root)) + 1), false]);

    const b = await fixture(c, undefined, { gate: false });
    const sg = scriptGate(c);
    sg.plan([{ exit: 1 }, { exit: 1 }, { exit: 1 }, { exit: 1 }, {}]);
    await sg.install(b.p);
    const cutB = git(b.repo, "rev-parse", "HEAD");
    const wb = await doneWorker(c, b.mgr, { "feature.txt": "work\n" });
    for (let i = 1; i <= 4; i++) {
      const fail = await confirm(b.mgr, wb);
      c.eq(`(B) round ${i}: the gate fails and the branch is not landed`, [fail.merged, sg.runs()], [false, i]);
      c.commitIn(b.repo, `adv${i}.txt`, `${i}\n`, `chore(judge): main advances ${i}`);
    }
    c.eq("(B setup) the worker's branch really carries three merge commits since its cut", git(b.repo, "rev-list", "--merges", "--count", `${cutB}..${wb.branch}`), "3");
    const land = await confirm(b.mgr, wb);
    dbg("B", land);
    c.eq("(B) after three union merges already in its history and a fourth made by the landing itself the worker lands: no fork-point false positive", [land.merged, land.forkPointDiverged, onMain(b.repo, "feature.txt"), onMain(b.repo, "adv4.txt")], [true, undefined, true, true]);
  }),
];
