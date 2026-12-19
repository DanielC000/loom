// fs-git B1 round 38 item 1 and the (R3) race: a landing whose project is rebound by a human PATCH of repoPath while the landing's gate is still running (TS test mainline-watch-race-guards, (R3) L178-L216 and (cosmetic-variant) L218-L249).
// Reference: after the gate the advance (service.ts advanceMainlineWatermark and advanceMainlineWatermarkForBatch, the `literalRepoPathKey(currentRepoPath) !== literalRepoPathKey(repoPath)` guard at :27755 and :27825, c013e8a5 round 3) compares the repoPath the landing began with against the project's repoPath NOW: a different repo skips the store, a trailing-separator spelling of the same repo does not.
// The TS cosmetic test (L222-L232, L247) hands the advance a CALLER repoPath WITH a trailing separator while the project stores the PLAIN repo. That direction is built through the same real route: the project is PATCHed to repo+separator before the seeding landing (so the landing begins with that spelling), then PATCHed back to the plain repo while the gate is held. The reverse (project PATCHed to repo+separator while the gate is held) is an extra, so a one-sided normalisation of either side is caught.
// The TS tests reach the guard by swapping the resolver mid-await; here the rebind lands while a held gate command keeps the landing pending (the guard is read after the gate, whatever the instant of the rebind). The hold ends by release or, at the latest, by the gate script's own 120 s self-release (holdGate, fsgit.mjs). That the rebind precedes the settle is asserted: the landing's own promise has not settled when the PATCH is answered, and the canonical tip is still the pre-landing tip.
// The (R3) scenarios start from an absent watermark, the TS test's state (L185). The cosmetic ones start from a stored one (L227, L242); a rebind to ANOTHER repo with a stored watermark is not built here.
// Not covered: the store's CAS against a concurrent writer (R2) and a rebind landing inside the resolver's own await.
// PLANTED: nothing in the daemon's state; the rebind is the human route (PATCH /api/projects/:id).
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { confirm, doneWorker, fixture, gitOk, holdGate, setCfg } from "../lib/fsgit.mjs";
import { alertsOf, head, branchOf, watermark } from "../lib/mainline.mjs";
import { exited } from "../lib/never-started.mjs";

const canBatch = (repo) => gitOk(repo, "merge-tree", "--write-tree", "HEAD", "HEAD");
const stored = async (c, id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id)?.repoPath;
const patchRepo = (c, f, repoPath) => c.api.patch(`/api/projects/${f.p.id}`, { repoPath });
const plain = (f) => f.repo;
const withSep = (f) => f.repo + path.sep;
const other = (c) => () => c.makeRepo();

/** Starts `start()` (a landing), waits for the held gate to be running, runs `rebind()`, reads `probe()` while the gate is still held, releases and returns what the landing answered. */
async function landingRebound(hold, start, rebind, probe) {
  let settled = false;
  const landing = start().finally(() => { settled = true; });
  await waitFor(() => hold.runs() > 0, { what: "the landing's gate command running", timeoutMs: 60000 });
  const rebound = await rebind();
  const pendingAtRebind = !settled;
  const held = await probe();
  hold.release();
  const result = await landing;
  return { result, rebound, pendingAtRebind, held };
}

/** A first landing (a quick gate) stores the watermark before the held landing: the TS cosmetic test's state. Returns the seed tip. */
async function seed(c, f) {
  const w0 = await doneWorker(c, f.mgr, { "r38-seed.txt": "seed\n" }, "feat(judge): seeding landing");
  c.eq("(setup) the seeding landing merges and stores the watermark at the tip", [(await confirm(f.mgr, w0)).merged, watermark(c, f.p.id)?.sha], [true, head(f.repo)]);
  return head(f.repo);
}

/** The project and its held gate. `pre` names a repoPath the project is PATCHed to before anything lands. */
async function prepare(c, { seeded, pre }) {
  const f = await fixture(c);
  if (pre) {
    const to = pre(f);
    const r = await patchRepo(c, f, to);
    c.eq("(setup) the project is PATCHed to the trailing-separator spelling before anything lands and stores it", [r.status, await stored(c, f.p.id)], [200, to]);
  }
  const seedTip = seeded ? await seed(c, f) : null;
  return { f, hold: holdGate(c), seedTip, branch: branchOf(f.repo) };
}

export const stopWorkers = async (c, ws) => {
  for (const w of ws) {
    c.status("(setup) a finished worker is stopped so the human rebind is not refused for a live worktree session", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    c.eq("(setup) the stopped worker's process is gone before any rebind (the stop answers before the row leaves live; a rebind then refuses)", await exited(c, w.id, `worker ${w.id} exited`), true);
  }
};

/** A PATCH to the same repo's other spelling, answered before the landing starts: it must not reset the watermark or file an alert. */
async function noopRebind(c, f, to, { branch, seedTip }) {
  const r = await patchRepo(c, f, to);
  if (r.status !== 200) console.log(`no-op PATCH refused: ${r.status} ${JSON.stringify(r.json ?? r.text).slice(0, 600)}`);
  c.eq("(setup) the PATCH to the trailing-separator spelling is answered, stores it, leaves the watermark at the seed tip and files no mainline alert", [r.status, await stored(c, f.p.id), watermark(c, f.p.id), (await alertsOf(c, f.p.id)).length], [200, to, { branch, sha: seedTip }, 0]);
}

async function solo(c, { rebindTo, seeded = false, pre = null, noop = null }) {
  const { f, hold, seedTip, branch } = await prepare(c, { seeded, pre });
  c.status("(setup) the gate command holds until released", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
  const w = await doneWorker(c, f.mgr, { "r38.txt": "r38\n" }, "feat(judge): rebound landing");
  await stopWorkers(c, [w]);
  if (noop) await noopRebind(c, f, noop(f), { branch, seedTip });
  const to = rebindTo(f);
  if (!seeded) c.eq("(setup) no watermark exists before the landing", watermark(c, f.p.id), null);
  const before = head(f.repo);
  const r = await landingRebound(hold, () => confirm(f.mgr, w), () => patchRepo(c, f, to), async () => ({ head: head(f.repo) === before, watermark: watermark(c, f.p.id), alerts: (await alertsOf(c, f.p.id)).length }));
  return { f, r, branch, to, before, seedTip, landed: r.result.merged };
}

async function batch(c, { rebindTo, seeded = false, pre = null }) {
  const { f, hold, seedTip, branch } = await prepare(c, { seeded, pre });
  if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return null; }
  c.status("(setup) the gate command holds until released", await setCfg(c, f.p, { gateCommand: hold.command, maxConcurrentWorkers: 50 }), 200);
  const a = await doneWorker(c, f.mgr, { "r38a.txt": "a\n" }, "feat(judge): rebound batch a");
  const b = await doneWorker(c, f.mgr, { "r38b.txt": "b\n" }, "feat(judge): rebound batch b");
  await stopWorkers(c, [a, b]);
  const to = rebindTo(f);
  if (!seeded) c.eq("(setup) no watermark exists before the batch", watermark(c, f.p.id), null);
  const before = head(f.repo);
  const r = await landingRebound(hold, () => batchVerdictOfOp(f.mgr.orch, [a.id, b.id]), () => patchRepo(c, f, to), async () => ({ head: head(f.repo) === before, watermark: watermark(c, f.p.id), alerts: (await alertsOf(c, f.p.id)).length }));
  const v = r.result;
  const landed = v.pending ? [v.status.outcome, v.status.batchLanded, v.status.batchBranchCount] : [v.verdict.ok ? "pass" : "fail", v.verdict.ok, (v.verdict.landed ?? []).length];
  return { f, r, branch, to, before, seedTip, landed };
}

/** The checks every scenario of a seeded project makes: the PATCH, the held state, the landing and the advanced watermark. */
async function seededChecks(c, x, { stores, what, landedWant }) {
  const { f, r, branch, to, before, seedTip } = x;
  c.eq(`the PATCH was answered while the ${what} was pending and the project now stores ${stores}`, [r.rebound.status, r.pendingAtRebind, await stored(c, f.p.id)], [200, true, to]);
  c.eq("while the gate was still held the tip had not moved, the watermark was the seed tip and no mainline alert was filed", [r.held.head, r.held.watermark, r.held.alerts], [true, { branch, sha: seedTip }, 0]);
  c.eq(`the ${what} landed`, x.landed, landedWant);
  c.eq("the watermark advanced from the seed tip to the landed tip", [head(f.repo) !== before, watermark(c, f.p.id)?.sha !== seedTip, watermark(c, f.p.id)], [true, true, { branch, sha: head(f.repo) }]);
}

/** The checks of an absent-watermark project rebound to another repo: nothing is seeded under the key that now names it. */
async function absentChecks(c, x, { what, landedWant }) {
  const { f, r, to } = x;
  c.eq(`the PATCH was answered while the ${what} was pending and the project now stores the other repo`, [r.rebound.status, r.pendingAtRebind, await stored(c, f.p.id)], [200, true, to]);
  c.eq("while the gate was still held the tip had not moved, no watermark existed and no mainline alert was filed", [r.held.head, r.held.watermark, r.held.alerts], [true, null, 0]);
  c.eq(`the ${what} landed`, x.landed, landedWant);
  c.eq("no watermark was seeded", watermark(c, f.p.id), null);
}

const SOLO = { what: "landing", landedWant: true };
const BATCH = { what: "batch", landedWant: ["pass", true, 2] };

export default [
  S("landing-advances-the-watermark-when-the-callers-repopath-has-a-trailing-separator-and-the-project-stores-the-plain-repo", "a landing that began with a trailing-separator repoPath, whose project is PATCHed back to the plain repo while its gate runs, merges and advances the watermark", ["worker_merge_confirm"], async (c) => {
    await seededChecks(c, await solo(c, { rebindTo: plain, seeded: true, pre: withSep }), { ...SOLO, stores: "the plain repo" });
  }),
  S("landing-advances-the-watermark-after-a-no-op-rebind-to-the-trailing-separator-spelling-and-back-to-the-plain-repo-while-the-gate-runs", "a landing that began after a no-op PATCH to the trailing-separator spelling, whose project is PATCHed back to the plain repo while its gate runs, merges and advances the watermark", ["worker_merge_confirm"], async (c) => {
    const x = await solo(c, { rebindTo: plain, seeded: true, noop: withSep });
    await seededChecks(c, x, { ...SOLO, stores: "the plain repo" });
    c.eq("no mainline alert was filed by the end of the landing", (await alertsOf(c, x.f.p.id)).length, 0);
  }),
  S("landing-advances-the-watermark-when-the-repopath-is-rebound-to-its-trailing-separator-spelling-while-the-gate-runs", "a landing on a seeded project that is PATCHed to the same repo with a trailing separator while its gate runs merges and advances the watermark to the landed tip", ["worker_merge_confirm"], async (c) => {
    await seededChecks(c, await solo(c, { rebindTo: withSep, seeded: true }), { ...SOLO, stores: "the trailing-separator spelling" });
  }),
  S("landing-first-sight-seeds-nothing-when-the-repopath-is-rebound-to-another-repo-while-the-gate-runs", "a first landing whose project is PATCHed to a different repo while its gate runs still merges but seeds no watermark under the key that now names the other repo", ["worker_merge_confirm"], async (c) => {
    await absentChecks(c, await solo(c, { rebindTo: other(c) }), SOLO);
  }),
  S("merge-batch-advances-the-watermark-when-the-callers-repopath-has-a-trailing-separator-and-the-project-stores-the-plain-repo", "a batch that began with a trailing-separator repoPath, whose project is PATCHed back to the plain repo while its gate runs, lands both and advances the watermark", ["merge_batch"], async (c) => {
    const x = await batch(c, { rebindTo: plain, seeded: true, pre: withSep });
    if (x) await seededChecks(c, x, { ...BATCH, stores: "the plain repo" });
  }),
  S("merge-batch-advances-the-watermark-when-the-repopath-is-rebound-to-its-trailing-separator-spelling-while-the-gate-runs", "a batch on a seeded project that is PATCHed to the same repo with a trailing separator while its gate runs lands both and advances the watermark to the batch tip", ["merge_batch"], async (c) => {
    const x = await batch(c, { rebindTo: withSep, seeded: true });
    if (x) await seededChecks(c, x, { ...BATCH, stores: "the trailing-separator spelling" });
  }),
  S("merge-batch-first-sight-seeds-nothing-when-the-repopath-is-rebound-to-another-repo-while-the-gate-runs", "a first batch whose project is PATCHed to a different repo while its gate runs still lands but seeds no watermark under the key that now names the other repo", ["merge_batch"], async (c) => {
    const x = await batch(c, { rebindTo: other(c) });
    if (x) await absentChecks(c, x, BATCH);
  }),
];
