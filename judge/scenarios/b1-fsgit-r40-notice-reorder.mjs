// fs-git B1 round 40: the seeded-stray notice of a first landing fires only AFTER the compare-and-set and the repoPath guard (TS test mainline-watch-race-guards, (notice-reorder) R2 L386-L406 and R3 L407-L427; c013e8a5 round 2).
// Reference: advanceMainlineWatermark (service.ts:26549 in the compiled output's order, source :27717 on) awaits the first-sight resolver; a DECLINE (the repo's own default branch differs from the checked-out one) keeps `seedStray` and calls it only after `this.db.getMeta(key) !== rawW` and the repoPath guard have both passed, so a pass that skips the store also skips the notice (event and manager nudge).
// The TS tests swap the resolver; here the repo's origin/HEAD is PLANTED (git symbolic-ref) to name another branch, which is the resolver's own input (the r34 scenarios plant the same file), and the read is HELD by the git stand-in's release mode as in round 39.
// R2 (L393, L403, L404): the human reset adopts {winner, landed tip} while the read is held (the TS concurrent writer is a direct meta write; the reset is the route, a deviation as in round 39), so after the release W is exactly that, the whole mainline event list is the reset's own (no seeded-stray event) and no mainline nudge reached the manager's stdin.
// R3 (L424, L425; L393's twin is the absent-W setup check): the project is PATCHed to another repo while the read is held; after the release the key that now names the other repo holds no watermark, no event, no nudge. The worker is stopped first (a live worktree session refuses the rebind, round 38).
// L185 (R3's "no watermark yet") is asserted by the setup check "no watermark exists before the landing" here and in round 38's scenarios.
// PLANTED: the origin/HEAD symbolic ref in the canonical repo and, in the R2 scenario, the checkout of another branch (both git-level plants, not product routes). The reset and the PATCH are the human routes.
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { alertsOf, head, nudgeProbe, watermark } from "../lib/mainline.mjs";
import { afterRelease, hold, landingHeld, reset1, resetDetail } from "./b1-fsgit-r39-landing-held-git-read-vs-human-reset.mjs";
import { stopWorkers } from "./b1-fsgit-r38-landing-first-sight-seed-vs-repopath-rebind.mjs";

const RESOLVER_READ = { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"] };
const RESOLVER_WANT = ["symbolic-ref", "refs/remotes/origin/HEAD"];
const OTHER_DEFAULT = "refs/remotes/origin/judge-other-default";

/** A first landing whose first-sight resolver read is held and whose repo's default branch disagrees with the checked-out one (a decline, so the landing owes a seeded-stray notice if it seeds). */
async function declinedFirstLanding(c) {
  const f = await fixture(c);
  const probe = nudgeProbe(c, f.mgr);
  const w = await doneWorker(c, f.mgr, { "r40.txt": "r40\n" }, "feat(judge): first landing under a held resolver read");
  git(f.repo, "symbolic-ref", "refs/remotes/origin/HEAD", OTHER_DEFAULT);
  c.eq("(setup) no watermark exists before the landing and the repo's default branch is another branch than the checked-out one", [watermark(c, f.p.id), git(f.repo, "symbolic-ref", "refs/remotes/origin/HEAD")], [null, OTHER_DEFAULT]);
  return { f, probe, w };
}

export default [
  shimOwn("landing-files-no-seeded-stray-notice-when-the-human-reset-lands-during-its-held-resolver-read-and-the-default-branch-disagrees", "a first landing whose origin/HEAD read is held, with a declined default branch and the human reset answered meanwhile, leaves the reset's watermark and files no seeded-stray event or nudge", ["worker_merge_confirm"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const { f, probe, w } = await declinedFirstLanding(c);
    const pre = head(f.repo);
    const h = hold(c, f, RESOLVER_READ, RESOLVER_WANT);
    const { landing } = await landingHeld(c, h, () => confirm(f.mgr, w));
    const landed = head(f.repo);
    c.eq("(setup) the squash had already landed when the read was held", landed !== pre, true);
    git(f.repo, "checkout", "-q", "-b", "winner"); // PLANTED: a git-level checkout, the other branch the reset adopts
    const adopted = { branch: "winner", sha: landed };
    await reset1(c, f, adopted, h, { streak: true });
    await afterRelease(c, f, probe, h, landing, { events: [resetDetail(f, adopted, undefined)], final: adopted, landed: true });
  }),

  shimOwn("landing-files-no-seeded-stray-notice-when-the-project-is-rebound-during-its-held-resolver-read-and-the-default-branch-disagrees", "a first landing whose origin/HEAD read is held, with a declined default branch and the project PATCHed to another repo meanwhile, seeds nothing and files no seeded-stray event or nudge", ["worker_merge_confirm"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const { f, probe, w } = await declinedFirstLanding(c);
    await stopWorkers(c, [w]);
    const other = c.makeRepo();
    const h = hold(c, f, RESOLVER_READ, RESOLVER_WANT);
    const { landing } = await landingHeld(c, h, () => confirm(f.mgr, w));
    const r = await c.api.patch(`/api/projects/${f.p.id}`, { repoPath: other });
    c.eq("the PATCH was answered 2xx while the read was held and the project stores the other repo", [r.status, (await c.api.get("/api/projects")).json.find((x) => x.id === f.p.id)?.repoPath, h.state()[2]], [200, other, h.skip]);
    h.release();
    c.eq("the held read ended by the release file, within 5 s of being held (from the stand-in's own records)", [await h.afterRelease(), (h.heldMs() ?? Infinity) <= 5000], [["file"], true]);
    c.eq("the landing answered merged", (await landing).merged, true);
    await probe.afterWarnings("judge-r40-marker");
    c.eq("no watermark under the key that now names the other repo, no mainline event of any kind, no mainline nudge on the manager's stdin", [watermark(c, f.p.id), (await alertsOf(c, f.p.id)).length, probe.count()], [null, 0, 0]);
  }),
];
