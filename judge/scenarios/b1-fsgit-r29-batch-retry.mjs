// fs-git B1 round 29: the batch gate's single-file retry (TS tests batch-merge-gate-retry, batch-merge-gate-retry-forfeit, batch-merge-gate-resume-remaining-steps).
// The TS tests inject a fake gate runner. The judge's gate command prints the harness's per-file failure line itself, and a worker's branch carries a stand-in for the retry script
// (packages/daemon/scripts/test-daemon.mjs) and the named test file, so the daemon's own retry runs the stand-in. All of those files are fixture plants.
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchVerdictOfOp } from "../lib/verdict-of-op.mjs";
import { doneWorker, fixture, git, scriptGate, setCfg } from "../lib/fsgit.mjs";
import { answerOf, batchOf, canBatch, failOnce as failOnceSay, forfeitOf, rescuedThenRejected, retryAlsoFailed, rowOf as row, statusOf as status, threeStepGate, weakerPass, wrapperLine } from "../lib/batch-retry.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };

/** A script gate whose first run prints the failure line for `name` and fails, and whose later runs do `later`. */
const failOnce = (c, name, later = {}) => failOnceSay(c, wrapperLine(name), later);

export default [
  S("merge-batch-lands-both-branches-after-a-passing-single-file-retry-and-says-it-was-a-weaker-pass", "a batch gate that fails once on one named test file is retried for that file alone with --only=, passes, lands both branches and records the retry as a weaker pass for the batch", ["merge_batch", "gate_status", "gate_history"], async (c) => {
    const name = "flaky-batch-pass";
    const x = await batchOf(c, name, { mk: failOnce(c, name) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch landed both branches", [r.ok, r.landedCount], [true, 2]);
    c.eq("the gate command ran once and the retry ran once, for the named file alone", [x.g.runs(), x.rs.args()], [1, [`--only=${name}`]]);
    c.eq("the answer names the retried file, that the retry passed, and the weaker-pass warning with the batch clause for 2 branches", [r.retriedFile, r.retryPassed, r.retryWarning], [name, true, weakerPass(name, 2)]);
    const st = await status(x.f, v);
    dbg("st", st);
    c.eq("the settled op carries the same retry fields and the same warning", [st.outcome, st.retriedFile, st.retryPassed, st.retryWarning], ["pass", name, true, weakerPass(name, 2)]);
    c.eq("it counts 2 batch branches, landed, and shows a measured false transient retry with no transient warning", [st.batchBranchCount, st.batchLanded, st.transientRetried, "transientRetryWarning" in st], [2, true, false, false]);
    const h = await row(x.f, r.opId);
    dbg("row", h);
    c.eq("the answer's op id is the history row's op id, and the row records the retry and no decline reason", [h?.opId, h?.retriedFile, h?.retryPassed, h?.retryDeclineReason], [r.opId, name, true, null]);
    c.eq("the row is one passing batch row of 2 branches", [h?.passed, h?.batched, h?.branchCount, h?.batchForfeited], [true, true, 2, false]);
    c.eq("main holds both landings", git(x.f.repo, "log", "--format=%s", "-2").split("\n").sort(), ["feat(judge): batch a", "feat(judge): batch b"]);
  }),
  S("merge-batch-refuses-and-gates-each-branch-alone-when-its-single-file-retry-fails-too", "a batch gate that fails on one named test file whose retry fails too lands nothing as a batch, records the retry as failed with the first failure kept, and gates each branch alone", ["merge_batch", "gate_status", "gate_history"], async (c) => {
    const name = "flaky-batch-fail";
    const x = await batchOf(c, name, { mk: failOnce(c, name, { exit: 1 }), retry: () => ({ exit: 1 }) });
    if (!x) return;
    const head0 = git(x.f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    await waitFor(() => x.g.runs() >= 3, { what: "the gate to run again for each branch alone", timeoutMs: 60000 });
    c.eq("the batch is refused, the retry ran once for the named file, and the gate ran again for each branch alone", [r.ok, x.rs.args(), x.g.runs()], [false, [`--only=${name}`], 3]);
    c.eq("the answer records the retry as failed with the failed-retry warning for 2 branches", [r.retriedFile, r.retryPassed, r.retryWarning], [name, false, retryAlsoFailed(name, 2)]);
    const st = await status(x.f, v);
    dbg("st", st);
    c.eq("the settled op fails with the same warning, which never says passed", [st.outcome, st.retryWarning, /passed/.test(st.retryWarning)], ["fail", retryAlsoFailed(name, 2), false]);
    const h = await row(x.f, r.opId);
    dbg("row", h);
    c.eq("the answer's op id is the history row's, which records the failed retry and keeps the FIRST attempt's failing line", [h?.opId, h?.passed, h?.retriedFile, h?.retryPassed, h?.failingTest], [r.opId, false, name, false, wrapperLine(name)]);
    c.eq("no branch landed: main did not move", git(x.f.repo, "rev-parse", "HEAD"), head0);
  }),
  S("merge-batch-never-retries-a-failure-whose-name-cannot-be-a-test-file-and-records-why", "a batch gate failing on a name that is a path, not a bare file name, is never retried, and the history row records that the name could not be parsed", ["merge_batch", "gate_history"], async (c) => {
    const x = await batchOf(c, "unused-name", { mk: failOnce(c, "src/foo.test.js", { exit: 1 }) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch is refused, no retry ran, and the answer names no retried file", [r.ok, x.rs.args(), r.retriedFile], [false, [], undefined]);
    const h = await row(x.f, r.opId);
    dbg("row", h);
    c.eq("the row says the retry never engaged and why", [h?.passed, h?.retriedFile, h?.retryPassed, h?.retryDeclineReason], [false, null, null, "unparseable-name"]);
  }),
  S("merge-batch-resumes-only-the-steps-its-failed-chain-never-ran-after-a-passing-retry-and-lands-both", "a three-step gate failing on its second step is retried for that file, then the third step alone is run, and only then are both branches landed", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-mid";
    let t;
    const x = await batchOf(c, name, { mk: () => (t = threeStepGate(c, wrapperLine(name))) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch landed both branches after the retry, with the weaker-pass warning for the batch of 2", [r.ok, r.landedCount, r.retriedFile, r.retryPassed, r.retryWarning], [true, 2, name, true, weakerPass(name, 2)]);
    const h = await row(x.f, r.opId);
    c.eq("the history row is one passing batch row of 2 branches that records the retry", [h?.opId, h?.passed, h?.batched, h?.branchCount, h?.retriedFile, h?.retryPassed], [r.opId, true, true, 2, name, true]);
    c.eq("the steps ran once each, in order (the resume ran the third step alone), and the retry ran once", [t.order(), x.rs.args()], [["1", "2", "3"], [`--only=${name}`]]);
    const st = await status(x.f, v);
    dbg("st", st);
    c.eq("the settled op's steps are all three configured steps, in order", (st.steps ?? []).map((s) => s.step), t.steps);
    c.eq("the settled op carries the weaker-pass warning for the batch of 2", [st.outcome, st.retryWarning], ["pass", weakerPass(name, 2)]);
  }),
  S("merge-batch-lands-nothing-when-the-step-resumed-after-a-passing-retry-fails", "a three-step gate whose retry passes but whose resumed third step fails refuses the batch with the rescued-then-rejected warning and lands nothing", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-mid2";
    let t;
    const x = await batchOf(c, name, { mk: () => (t = threeStepGate(c, wrapperLine(name))) });
    if (!x) return;
    t.step3Fails(true);
    const head0 = git(x.f.repo, "rev-parse", "HEAD");
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const r = await answerOf(c, x, v);
    c.eq("the batch is refused although its retry passed, and records the retry as passed", [r.ok, r.retriedFile, r.retryPassed], [false, name, true]);
    c.eq("the batch gate ran the steps in order and then the resumed third step", t.order().slice(0, 3), ["1", "2", "3"]);
    const st = await status(x.f, v);
    dbg("st", st);
    c.eq("the settled op failed and its warning says rescued, then rejected (never a weaker pass)", [st.outcome, st.passed, st.retryWarning], ["fail", false, rescuedThenRejected(name, 2)]);
    const h = await row(x.f, r.opId);
    c.eq("the history row records the rejection of a batch of 2 with the passed retry", [h?.opId, h?.passed, h?.batched, h?.branchCount, h?.retriedFile, h?.retryPassed], [r.opId, false, true, 2, name, true]);
    c.eq("main did not move", git(x.f.repo, "rev-parse", "HEAD"), head0);
  }),
  S("merge-batch-forfeits-a-passing-retry-when-main-advanced-during-the-gate-and-claims-no-landing", "a batch whose gate failed once and passed on retry, with main advanced by someone else meanwhile, lands nothing and its warning carries no batch clause", ["merge_batch", "gate_status"], async (c) => {
    const name = "flaky-batch-forfeit";
    const x = await batchOf(c, name, { mk: failOnce(c, name), retry: (f) => ({ advanceRepo: path.resolve(f.repo) }) });
    if (!x) return;
    const v = await batchVerdictOfOp(x.f.mgr.orch, x.ids);
    dbg("v", v);
    const st = await status(x.f, v);
    dbg("st", st);
    c.eq("the retry ran once, for the named file", x.rs.args(), [`--only=${name}`]);
    c.eq("the settled op's gate passed, with the retry recorded as passed", [st.outcome, st.retriedFile, st.retryPassed], ["pass", name, true]);
    c.eq("the settled op keeps the assembled count, says nothing landed as a batch, and its warning is the weaker-pass one with NO batch clause", [st.batchBranchCount, st.batchLanded, st.retryWarning], [2, false, weakerPass(name, undefined)]);
    const a = await forfeitOf(c, x, v);
    c.eq("the call's own verdict: refused, nothing landed, and the reason names the forfeit (TS L203-L205)", [a.ok, a.landed, /canonical main advanced/.test(a.reason ?? "")], [false, [], true]);
    // retryWarning (TS L207-L211) rides the inline answer only; the settle note does not carry it, so a pending answer leaves it unread here.
    if (a.inline) c.eq("the inline answer's retry warning is the weaker-pass one with no batch clause", a.retryWarning, weakerPass(name, undefined));
    const h = await row(x.f, v.opId);
    c.eq("the history row records the forfeit and the retry", [h?.batchForfeited, h?.branchCount, h?.retriedFile, h?.retryPassed], [true, 2, name, true]);
    c.check("main carries the concurrent commit the retry made", git(x.f.repo, "log", "--format=%s").split("\n").includes("chore(judge): concurrent main advance"));
  }),
  S("merge-batch-forfeits-a-clean-gate-when-main-advanced-during-it-and-keeps-the-batch-count", "a batch whose gate passed at once, with main advanced by someone else during it, lands nothing, and the settled op keeps its branch count and has no retry warning", ["merge_batch", "gate_status"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    if (!canBatch(f.repo)) { c.skip("the merge_batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const repo = path.resolve(f.repo);
    const g = scriptGate(c);
    g.plan([{ steps: [{ write: [path.join(repo, "concurrent-main-advance.txt").replaceAll("\\", "/"), "someone else landed\n"] }, { git: ["-C", repo, "add", "-A"] }, { git: ["-C", repo, "commit", "-q", "-m", "chore(judge): concurrent main advance"] }] }, {}]);
    await g.install(f.p);
    c.status("raise the worker cap so two workers can be live", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const a = await doneWorker(c, f.mgr, { "a.txt": "a\n" }, "feat(judge): batch a");
    const b = await doneWorker(c, f.mgr, { "b.txt": "b\n" }, "feat(judge): batch b");
    const v = await batchVerdictOfOp(f.mgr.orch, [a.id, b.id]);
    dbg("v", v);
    const st = await status(f, v);
    dbg("st", st);
    c.eq("the settled op passed with no retry recorded", [st.outcome, st.retriedFile], ["pass", null]);
    c.eq("the settled op keeps the assembled count, says nothing landed as a batch and has no retry warning", [st.batchBranchCount, st.batchLanded, st.retryWarning], [2, false, undefined]);
    const ans = await forfeitOf(c, { f, ids: [a.id, b.id] }, v);
    c.eq("the call's own verdict: refused, nothing landed, and the reason names the forfeit", [ans.ok, ans.landed, /canonical main advanced/.test(ans.reason ?? "")], [false, [], true]);
    const h = await row(f, v.opId);
    c.eq("the history row has branchCount 2 and is flagged as forfeited", [h?.branchCount, h?.batchForfeited], [2, true]);
  }),
];
