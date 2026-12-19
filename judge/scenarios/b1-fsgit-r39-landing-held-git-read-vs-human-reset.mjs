// fs-git B1 round 39: a git read held INSIDE a landing's mainline check, with the human mainline-watermark reset (or a checkout and a reset) answered while it is held (TS test mainline-watch-race-guards, (R1) L110-L141, (R2) L143-L176, (R4) L331-L360).
// Reference (TS test mainline-watch-race-guards.mjs rows R1 L110-L141, R2 L143-L176, R4 L331-L360, R5 L362-L385): checkMainlineMove (service.ts:27204) reads W, then awaits the head read (:27212) and, past it, the facts read (:27308); advanceMainlineWatermark{,ForBatch} (:27717 to :27800) read W, then await the first-sight resolver (:27491). Each re-compares W with what it read after the await (the compare-and-set at :27258, :27312, :27740) and skips instead of acting on a W the human reset replaced; the boot's first-sight store reconfirms the repoPath (R5).
// A landing's checkMainlineMove (service.ts:24431) runs BEFORE mergeBranch (:24445), so R1 is built as a LANDING: the head read held there, the reset answered meanwhile, and the landing then ends in mergeBranchLocked's own branch refusal (git/worktrees.ts:11232), which only exists because the check ran first. The boot scenario stays as an extra.
// Every held read is asserted released within 5 s of being held, from the stand-in's own records, so a read the daemon's 10 s bound cut off (every timeout path fails open to the fixed state) cannot pass these checks.
// The hold: the git stand-in's "release" mode holds ONE call in flight (judge/lib/git-shim.mjs), matched by its subcommand and arguments and the repo's directory; the call's own argv is read back from the stand-in's record. The checks run while it is held and after it is released by the release file (never by the stand-in's expiry).
// Route: the human POST /api/projects/:id/mainline-watermark/reset (server.ts:5727). It ADOPTS the checked-out branch and tip (db.ts resetMainlineWatermark, round 24): after it W is that {branch, sha}, not absent. TS L138/L358 ("W absent") are therefore mapped as W equal to exactly the adopted value, and the "only the reset's event" rows (L136/L356) compare the whole list of mainline events, not a count.
// L132 and L382 (the private return value `tip === null`; the boot discards it, service.ts:27851) are not observable through any route and stay not asserted. L354 is observable on the landing path: the landing advances W only on a non-null return (service.ts:24461), so R4's final W check reads it (mutant m7384).
// The outside move: R1 renames the branch in the canonical repo (`git checkout -b trunk`, as the TS test); R4 moves the tip with a bare update-ref (rawMove), the shape the check classifies as an alert (a porcelain commit is "explained" and files nothing even without the guard).
// PLANTED: nothing in the daemon's state. The git stand-in is the seam.
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { confirm, doneWorker, fixture, git, gitOk, setCfg } from "../lib/fsgit.mjs";
import { addTail, alertsOf, branchOf, dropMeta, head, metaOf, nudgeProbe, oneProject, rawMove, TAIL, watermark, wKey } from "../lib/mainline.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const reset = (c, f) => c.api.post(`/api/projects/${f.p.id}/mainline-watermark/reset`, {});

/**
 * Arms ONE held call of `rule` (a subcommand and arguments) in the repo's directory; `want` is the exact argument list from the subcommand on.
 * The landing makes the same read earlier too (the red self-check's head read, before the repo guard), so the first `skip` matching calls are let through at once and the held one is the one after them.
 */
export function hold(c, f, rule, want, skip = 0) {
  const shim = c.daemon.gitShim;
  const dir = tempDir("ljr-");
  c._cleanup.push(dir);
  const releaseFile = path.join(dir, "release");
  const freeFile = path.join(dir, "free");
  fs.writeFileSync(freeFile, "");
  c.onDone(async () => { fs.writeFileSync(releaseFile, ""); });
  const before = shim.calls().length;
  let heldAt = 0;
  const base = { ...rule, cwdHas: f.repo.replaceAll("\\", "/"), mode: "release", once: true, holdMs: 60000 };
  shim.arm(...Array.from({ length: skip }, () => ({ ...base, releaseFile: freeFile })), { ...base, releaseFile });
  const records = (mode) => shim.calls().slice(before).filter((r) => r.mode === mode);
  const tail = () => { const a = records("release")[skip]?.argv ?? []; return a.slice(a.indexOf(rule.sub)); };
  return {
    wait: async () => {
      const held = await waitFor(() => records("release").length === skip + 1 && records("released").length === skip, { what: `the stand-in holding the ${rule.sub} read`, timeoutMs: 30000 }).then(() => true, () => false);
      c.eq(`(setup) the stand-in held the ${rule.sub} read in flight`, held, true);
      if (!held) throw new Error(`the ${rule.sub} read was never held`);
      heldAt = Date.now();
    },
    margin: (label) => console.log(`margin: ${label} ${Date.now() - heldAt} ms after the read was held (the daemon's own bound on it is 10000 ms)`),
    state: () => [records("release").length, tail(), records("released").length],
    heldMs: () => { const a = records("release")[skip]; const b = records("released")[skip]; return a && b ? b.t - a.t : null; },
    release: () => fs.writeFileSync(releaseFile, ""),
    afterRelease: async () => { await waitFor(() => records("released").length === skip + 1, { what: "the held read released", timeoutMs: 60000 }); return records("released").map((r) => r.by); },
    want, skip,
  };
}

export const resetDetail = (f, adopted, previousWatermark) => ({ projectId: f.p.id, repoKey: "primary", source: "human-reset", severity: "low", reset: true, reason: "mainline watermark reset by a human", ...(previousWatermark ? { previousWatermark } : {}), adoptedTrust: adopted });
const listOf = async (c, f) => (await alertsOf(c, f.p.id)).map((e) => e.detail);

async function seed(c, f) {
  const w0 = await doneWorker(c, f.mgr, { "r39-seed.txt": "seed\n" }, "feat(judge): seeding landing");
  c.eq("(setup) the seeding landing merges, stores the watermark at the tip and files no mainline event", [(await confirm(f.mgr, w0)).merged, watermark(c, f.p.id)?.sha, await listOf(c, f)], [true, head(f.repo), []]);
  return { branch: branchOf(f.repo), tip: head(f.repo) };
}

/** Starts the landing `start()` with the read held; returns once it is held and its argument list is the wanted one. */
export async function landingHeld(c, h, start) {
  const landing = start();
  let answered = false;
  landing.then(() => { answered = true; }, () => { answered = true; });
  h.landingAnswered = () => answered;
  await h.wait();
  c.eq("(setup) the read after the let-through ones is held in flight, its arguments are the wanted ones, and it is not released", h.state(), [h.skip + 1, h.want, h.skip]);
  return { landing };
}

const tailReached = (c, projectId) => waitFor(() => metaOf(c, wKey(projectId, TAIL)) !== null, { what: "the boot's pass reaching the project's trailing repo key", timeoutMs: 20000 }).then(() => true, () => false);
const BOUND_MS = 5000;
const DEFER_STREAK = (p) => `mainline-defer-streak:${p}:primary`;

/** A read held for less than half the daemon's own 10 s bound (service.ts mainlineGitMs), read from the stand-in's own records: a read the daemon's bound had cut off would let every check below pass on the fixed state. */
const heldBriefly = (c, h) => c.eq(`(setup) the held read was released ${BOUND_MS} ms or less after it was held, read from the stand-in's own records`, (h.heldMs() ?? Infinity) <= BOUND_MS, true);

/** Negative-control hook only (unset in every ordinary run): holds the reset or PATCH back past the daemon's 10 s bound, so the in-hold witnesses can be shown red. */
const routeDelay = () => { const ms = Number(process.env.JUDGE_R39_ROUTE_DELAY_MS || 0); return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : null; };

/** The streak row is read BEFORE the reset or PATCH is sent: both purge it (db.ts purgeMainlineWatermarkState, resetMainlineBaselinesForRepoChange), so only the in-hold read can show that the resolver read had not timed out (a timeout writes it, service.ts:27494). */
const noStreakInHold = (c, projectId) => c.eq("(setup) no defer streak row exists while the resolver read is held, before the reset or PATCH is sent", metaOf(c, DEFER_STREAK(projectId)), null);

/** What every R1/R4 scenario checks once the held read is released and the landing answered. */
export async function afterRelease(c, f, probe, h, landing, { events, final, landed, refusal }) {
  h.margin("before the release");
  h.release();
  c.eq("every read of the rule ended by a release file", await h.afterRelease(), Array(h.skip + 1).fill("file"));
  heldBriefly(c, h);
  const verdict = await landing;
  console.log(`landing verdict: ${JSON.stringify({ merged: verdict.merged, reason: verdict.reason }).slice(0, 700)}`);
  c.eq("the landing answered", verdict.merged, landed);
  if (refusal !== undefined) c.eq("the landing's own refusal, whole", verdict.reason, refusal);
  await probe.afterWarnings("judge-r39-marker");
  c.eq("the whole list of mainline events is exactly the reset's own", await listOf(c, f), events);
  c.eq("no mainline nudge reached the manager's stdin", probe.count(), 0);
  c.eq("the watermark is exactly what the reset adopted", watermark(c, f.p.id), final);
}

/** The landing's own branch refusal (packages/daemon/src/git/worktrees.ts:11232, mergeBranchLocked; the wording differs from the frozen v0.32.0 text in the re-adopt clause), for the branch the watermark held and the branch "trunk" the canonical repo is on. */
const trunkRefusal = (expected) => `canonical repo is checked out on "trunk", not the expected mainline branch "${expected}" — something diverted the checkout (a human REST GitWriter checkout/branch create, the Platform Lead's own git_checkout/git_create_branch, or a stray manual checkout) since this project's mainline baseline was established. If this switch was deliberate, a manager declares it with \`project_checkout_branch\` (switch to an existing branch, or \`create:true\` for a new one; pass \`repoKey\` on a multi-repo project) — a raw \`git checkout\`/\`git branch -m\` is never adopted. Otherwise, check out "${expected}" again in the canonical repo and re-confirm; if "trunk" is actually a deliberate mainline rename, ask the owner to re-adopt the current head on the Git page, which resets this project's mainline baseline first (POST /api/projects/:id/mainline-watermark/reset, loopback, human-only — needs the daemon's loopback bearer credential, see \`loom open\` to obtain it, and, on a multi-repo project, a {"repoKey": "<key>"} body; it defaults to the primary repo). Canonical repo and worktree are untouched; nothing was squashed. This refusal is never cached.`;
const HEAD_READ ={ sub: "rev-parse", has: ["--symbolic-full-name"] };
const HEAD_WANT = ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"];

export async function reset1(c, f, adopted, h, { streak = false } = {}) {
  await routeDelay();
  if (streak) noStreakInHold(c, f.p.id);
  h.margin("before the reset");
  const r = await reset(c, f);
  h.margin("after the reset's answer");
  c.eq("the reset was answered with 2xx while the read was still held, and adopted the live head", [r.status, r.json, h.state()[2]], [200, { reset: true, adopted }, h.skip]);
  if (h.landingAnswered) c.eq("the landing had not answered when the reset was answered", h.landingAnswered(), false);
}

export default [
  shimOwn("boot-files-nothing-off-the-old-watermark-when-a-human-reset-is-answered-during-its-held-head-read", "a boot whose mainline check's head read is held, with the branch renamed since the watermark, while the human reset is answered, files no divert event and leaves the adopted watermark", [], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const o = await oneProject(c);
    const f = { p: o.p, repo: o.repo };
    const s = { branch: branchOf(o.repo), tip: head(o.repo) };
    let h;
    await downgradeAndBoot(c, (db) => {
      git(o.repo, "checkout", "-q", "-b", "trunk");
      dropMeta(db, wKey(o.p.id, TAIL));
      h = hold(c, f, HEAD_READ, HEAD_WANT);
    });
    c.eq("(setup) the canonical repo's branch was renamed while the daemon was stopped, at the same tip", [branchOf(o.repo), head(o.repo)], ["trunk", s.tip]);
    await h.wait();
    c.eq("(setup) the read is held in flight, its arguments are the wanted ones, and it is not released", h.state(), [1, h.want, 0]);
    const adopted = { branch: "trunk", sha: s.tip };
    await reset1(c, f, adopted, h);
    c.eq("the boot's pass had not reached the trailing repo key when the reset was answered: it was still waiting on the held read", metaOf(c, wKey(o.p.id, TAIL)), null);
    h.margin("before the release");
    h.release();
    c.eq("the held read ended by the release file", await h.afterRelease(), ["file"]);
    heldBriefly(c, h);
    c.eq("after the release the boot's pass reached the trailing repo key, which it reads after the primary key's check", await tailReached(c, o.p.id), true);
    c.eq("the whole list of mainline events is exactly the reset's own", await listOf(c, f), [resetDetail(f, adopted, { branch: s.branch, sha: s.tip })]);
    c.eq("the watermark is exactly what the reset adopted", watermark(c, o.p.id), adopted);
  }),

  shimOwn("landing-files-nothing-off-the-old-watermark-when-a-human-reset-is-answered-during-its-held-head-read", "a landing whose mainline check's head read is held, with the branch renamed since the watermark, while the human reset is answered, files no divert event and no nudge, leaves the adopted watermark and ends in the landing's own branch refusal", ["worker_merge_confirm"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c, undefined, { gate: false });
    const probe = nudgeProbe(c, f.mgr);
    const s = await seed(c, f);
    const w = await doneWorker(c, f.mgr, { "r39.txt": "r39\n" }, "feat(judge): landing under a held head read");
    git(f.repo, "checkout", "-q", "-b", "trunk");
    c.eq("(setup) the canonical repo's branch was renamed since the watermark, at the same tip", [branchOf(f.repo), head(f.repo)], ["trunk", s.tip]);
    const h = hold(c, f, HEAD_READ, HEAD_WANT, 1);
    const { landing } = await landingHeld(c, h, () => confirm(f.mgr, w));
    const adopted = { branch: "trunk", sha: s.tip };
    await reset1(c, f, adopted, h);
    await afterRelease(c, f, probe, h, landing, { events: [resetDetail(f, adopted, { branch: s.branch, sha: s.tip })], final: adopted, landed: false, refusal: trunkRefusal(s.branch) });
  }),

  shimOwn("boot-first-sight-stores-nothing-when-the-repopath-is-rebound-during-its-held-resolver-read", "a boot whose first-sight resolver read is held, with the project PATCHed to another repo meanwhile, stores no watermark under the key that now names the other repo", [], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const repo = c.makeRepo();
    const other = c.makeRepo();
    const p = await c.project(undefined, { repoPath: repo });
    await addTail(c, p.id);
    c.eq("(setup) no watermark exists before the boot", [watermark(c, p.id), watermark(c, p.id, TAIL)], [null, null]);
    const f = { p, repo };
    let h;
    await downgradeAndBoot(c, () => { h = hold(c, f, { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"] }, ["symbolic-ref", "refs/remotes/origin/HEAD"], 1); });
    await h.wait();
    c.eq("(setup) the read after the branch sweep's is held in flight, its arguments are the wanted ones, and it is not released", h.state(), [2, h.want, 1]);
    await routeDelay();
    noStreakInHold(c, p.id);
    h.margin("before the rebind");
    const r = await c.api.patch(`/api/projects/${p.id}`, { repoPath: other });
    h.margin("after the rebind's answer");
    c.eq("the PATCH was answered 2xx while the read was held and the project stores the other repo", [r.status, (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.repoPath], [200, other]);
    c.eq("the boot's pass had not reached the trailing repo key when the PATCH was answered: it was still waiting on the held read", watermark(c, p.id, TAIL), null);
    h.release();
    c.eq("every read of the rule ended by a release file", await h.afterRelease(), ["file", "file"]);
    heldBriefly(c, h);
    c.eq("after the release the boot's pass reached the trailing repo key, which it reads after the primary key's check", await tailReached(c, p.id), true);
    c.eq("no watermark under the primary key (it names the other repo now) and no mainline event", [watermark(c, p.id), await listOf(c, f)], [null, []]);
  }),

  shimOwn("landing-files-nothing-off-the-old-watermark-when-a-human-reset-is-answered-during-its-held-facts-read", "a landing whose facts read is held, with the tip moved by a bare ref write since the watermark, while the human reset is answered, files no alert and no nudge and leaves the adopted watermark", ["worker_merge_confirm"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c, undefined, { gate: false });
    const probe = nudgeProbe(c, f.mgr);
    const s = await seed(c, f);
    const w = await doneWorker(c, f.mgr, { "r39.txt": "r39\n" }, "feat(judge): landing under a held facts read");
    const moved = rawMove(f.repo, "r39-side", "r39");
    c.eq("(setup) the tip was moved by a bare ref write since the watermark, on the same branch", [branchOf(f.repo), head(f.repo) === moved, moved !== s.tip], [s.branch, true, true]);
    const h = hold(c, f, { sub: "reflog", has: ["show", `refs/heads/${s.branch}`] }, ["reflog", "show", "--max-count=501", "--format=%H%x1f%gs", `refs/heads/${s.branch}`]);
    const { landing } = await landingHeld(c, h, () => confirm(f.mgr, w));
    const adopted = { branch: s.branch, sha: moved };
    await reset1(c, f, adopted, h);
    await afterRelease(c, f, probe, h, landing, { events: [resetDetail(f, adopted, { branch: s.branch, sha: s.tip })], final: adopted, landed: true });
  }),

  shimOwn("landing-keeps-a-concurrent-watermark-when-its-first-sight-resolver-read-is-held-and-the-human-reset-lands-on-another-branch", "a first landing whose origin/HEAD read is held, with the checkout moved to another branch and the human reset answered meanwhile, leaves that reset's watermark and not its own", ["worker_merge_confirm"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c);
    const w = await doneWorker(c, f.mgr, { "r39.txt": "r39\n" }, "feat(judge): first landing under a held resolver read");
    const pre = head(f.repo);
    c.eq("(setup) no watermark exists before the landing", watermark(c, f.p.id), null);
    const h = hold(c, f, { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"] }, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
    const { landing } = await landingHeld(c, h, () => confirm(f.mgr, w));
    const landed = head(f.repo);
    c.eq("(setup) the squash had already landed when the read was held", landed !== pre, true);
    git(f.repo, "checkout", "-q", "-b", "winner");
    h.margin("after the checkout");
    const adopted = { branch: "winner", sha: landed };
    await reset1(c, f, adopted, h, { streak: true });
    c.eq("(setup) the reset's watermark is stored while the read is held", watermark(c, f.p.id), adopted);
    h.margin("before the release");
    h.release();
    c.eq("the held read ended by the release file", await h.afterRelease(), ["file"]);
    heldBriefly(c, h);
    c.eq("the landing answered", (await landing).merged, true);
    c.eq("the watermark is exactly the concurrent winner's, not the landing's own {branch, tip}", watermark(c, f.p.id), adopted);
    c.eq("the whole list of mainline events is exactly the reset's own", await listOf(c, f), [resetDetail(f, adopted, undefined)]);
  }),

  shimOwn("merge-batch-keeps-a-concurrent-watermark-when-its-first-sight-resolver-read-is-held-and-the-human-reset-lands-on-another-branch", "a first batch whose origin/HEAD read is held, with the checkout moved to another branch and the human reset answered meanwhile, leaves that reset's watermark and not its own", ["merge_batch"], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c);
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    c.status("(setup) the project allows two workers", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "r39a.txt": "a\n" }, "feat(judge): batch a under a held resolver read");
    const b = await doneWorker(c, f.mgr, { "r39b.txt": "b\n" }, "feat(judge): batch b under a held resolver read");
    const pre = head(f.repo);
    c.eq("(setup) no watermark exists before the batch", watermark(c, f.p.id), null);
    const h = hold(c, f, { sub: "symbolic-ref", has: ["refs/remotes/origin/HEAD"] }, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
    const { landing } = await landingHeld(c, h, () => batchVerdictOfOp(f.mgr.orch, [a.id, b.id]));
    const landed = head(f.repo);
    c.eq("(setup) the batch had already landed when the read was held", landed !== pre, true);
    git(f.repo, "checkout", "-q", "-b", "winner");
    h.margin("after the checkout");
    const adopted = { branch: "winner", sha: landed };
    await reset1(c, f, adopted, h, { streak: true });
    c.eq("(setup) the reset's watermark is stored while the read is held", watermark(c, f.p.id), adopted);
    h.margin("before the release");
    h.release();
    c.eq("the held read ended by the release file", await h.afterRelease(), ["file"]);
    heldBriefly(c, h);
    const v = await landing;
    c.eq("the batch landed both", v.pending ? [v.status.outcome, v.status.batchLanded, v.status.batchBranchCount] : [v.verdict.ok ? "pass" : "fail", v.verdict.ok, v.verdict.landedCount], ["pass", true, 2]);
    c.eq("the watermark is exactly the concurrent winner's, not the batch's own {branch, tip}", watermark(c, f.p.id), adopted);
    c.eq("the whole list of mainline events is exactly the reset's own", await listOf(c, f), [resetDetail(f, adopted, undefined)]);
  }),
];
