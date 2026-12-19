// Manager/worker orchestration over the real MCP routers: spawn, report, merge review, direction queue, fleet controls.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { holdBusy, turnsAfter as drained } from "../lib/drain.mjs";
import { own, S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const git = (repo, ...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
const taskRow = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

export default [
  S("worker-spawn-report-merge", "a manager spawns a worker on a card; its done report moves the card to review; the confirmed merge lands one conventional commit and retires the worker", ["worker_spawn", "worker_report", "worker_list", "worker_merge", "worker_merge_confirm", "task board <-> worker lifecycle"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): add the feature" });
    c.golden("spawn-keys", Object.keys(w.spawn).sort());
    c.check("the worktree exists on its own branch", fs.existsSync(w.worktreePath) && git(w.worktreePath, "rev-parse", "--abbrev-ref", "HEAD").trim() === w.branch, w.branch);
    const row = await c.sessionRow(w.id);
    c.eq("session row: a worker under the manager, bound to the card", [row.role, row.parentSessionId, row.taskId, row.branch], ["worker", mgr.sess.id, w.task.id, w.branch]);
    c.eq("the card moved to in_progress on spawn", (await taskRow(c, w.task.id)).columnKey, "in_progress");
    const fleet = (await mgr.orch.call("worker_list", {})).data;
    c.eq("worker_list shows exactly this worker, not yet reported", [fleet.map((f) => f.workerSessionId), fleet[0].reportedState, fleet[0].awaitingReview], [[w.id], null, false]);

    await c.idle(w.id);
    c.commitIn(w.worktreePath, "feature.txt", "judge feature\n", "feat(judge): add the feature");
    const wm = await w.mcp();
    const rep = await wm.call("worker_report", { status: "done", summary: "added the feature" });
    c.check("worker_report(done) accepted", rep.data?.reported === true, JSON.stringify(rep.data)?.slice(0, 300));
    c.eq("the card moved to review", (await taskRow(c, w.task.id)).columnKey, "review");
    const after = (await mgr.orch.call("worker_list", {})).data[0];
    c.eq("worker_list reflects the report", [after.reportedState, after.awaitingReview], ["done", true]);

    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.golden("review-keys", Object.keys(review).sort());
    c.check("the diffstat names the committed file", review.files?.some((f) => f.file === "feature.txt" && f.status === "A" && f.insertions === 1), JSON.stringify(review.files));
    c.eq("a conventional card title is the commit subject, uncoerced", [review.commitSubject, review.coerced], ["feat(judge): add the feature", false]);

    const confirm = (await soloVerdictOfOp(c.api, w.id));
    c.eq("merge confirmed", confirm.merged, true);
    c.eq("with no gateCommand configured nothing ran, and it says so", [confirm.gateRan, /no gateCommand/.test(confirm.warning ?? "")], [false, true]);
    const done = await taskRow(c, w.task.id);
    c.eq("the card is done, merged, and records the landing sha", [done.columnKey, !!done.mergedSha, done.mergedVerification], ["done", true, "content"]);
    c.eq("main gained exactly one commit with the card title as its subject", git(c.knownPaths.repo, "log", "--format=%s").trim().split("\n"), ["feat(judge): add the feature", "init"]);
    c.eq("and the file is on the main checkout", fs.readFileSync(`${c.knownPaths.repo}/feature.txt`, "utf8").replace(/\r\n/g, "\n"), "judge feature\n");
    await waitFor(() => !fs.existsSync(w.worktreePath), { what: "worker worktree removed" });
    c.check("the worker branch is gone", !git(c.knownPaths.repo, "branch", "--list").includes("loom/"), git(c.knownPaths.repo, "branch", "--list"));
    c.eq("the finished worker left the live fleet", (await mgr.orch.call("worker_list", {})).data, []);
  }),

  S("worker-worktree-is-provisioned-per-worktree-without-secrets", "a fresh worker worktree installs the project's dependencies in itself through the lockfile's package manager and never receives a gitignored secret file", ["worktree dep-provisioning invariant", "worker_spawn (worktree)"], async (c) => {
    const NPM_LOCK = JSON.stringify({ name: "judge-prov", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "judge-prov", version: "1.0.0" } } });
    const PNPM_LOCK = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n";
    for (const [lockName, lockText] of [["package-lock.json", NPM_LOCK], ["pnpm-lock.yaml", PNPM_LOCK]]) {
    const repo = c.makeRepo();
    const g = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "ignore" });
    const marker = "require('fs').writeFileSync('provisioned.marker', process.cwd())";
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "judge-prov", version: "1.0.0", scripts: { postinstall: `node -e "${marker}"` } }));
    fs.writeFileSync(path.join(repo, lockName), lockText);
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nprovisioned.marker\nnode_modules\n");
    g("add", "-A"); g("commit", "-q", "-m", "chore(judge): add a lockfile");
    fs.writeFileSync(path.join(repo, ".env"), "JUDGE_FAKE_SECRET=not-a-real-secret\n");

    const mgr = await c.manager(await c.project(undefined, { repoPath: repo }));
    const w1 = await c.worker(mgr, { title: "feat(judge): prov one" });
    const w2 = await c.worker(mgr, { title: "feat(judge): prov two" });
    for (const w of [w1, w2]) {
      const file = path.join(w.worktreePath, "provisioned.marker");
      c.check("the lockfile's installer ran in the worktree", await waitFor(() => fs.existsSync(file), { what: "installer marker", timeoutMs: 60000 }).then(() => true, () => false));
      c.eq("the install ran inside its own worktree", fs.existsSync(file) ? path.resolve(fs.readFileSync(file, "utf8")) : null, path.resolve(w.worktreePath));
      c.check("the gitignored secret file was not copied in", !fs.existsSync(path.join(w.worktreePath, ".env")));
    }
    c.check("nothing was installed into the main checkout", !fs.existsSync(path.join(repo, "provisioned.marker")));
    c.check("a worktree's node_modules is never a link to a shared one", [w1, w2].every((w) => { try { return !fs.lstatSync(path.join(w.worktreePath, "node_modules")).isSymbolicLink(); } catch { return true; } }));
    }
  }),

  S("worker-merge-subject-is-coerced", "a card title that is not a conventional commit is coerced to chore: and the review says so", ["worker_merge (title coercion)", "Conventional Commits safety net"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "tidy up the thing" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "a.txt", "a\n", "wip stuff");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("coerced subject", [review.rawTitle, review.commitSubject, review.coerced], ["tidy up the thing", "chore: tidy up the thing", true]);
    c.eq("the branch's own tip subject is reported uncoerced and non-conventional", [review.ownTipSubject, review.ownTipSubjectConventional], ["wip stuff", false]);
    await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id });
    c.eq("the landed commit carries the coerced subject", git(c.knownPaths.repo, "log", "--format=%s", "-1").trim(), "chore: tidy up the thing");
  }),

  S("worker-done-refused-while-direction-queued", "a worker cannot report done while manager direction is unconsumed; the queue is visible over REST and drains once the turn ends", ["worker_message", "worker_report (refusal)", "GET /api/sessions/:id/queue", "A.6 #6 message drain"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 6000" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "sleep-start"), { what: "worker turn held busy" });
    const first = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "direction-one" })).data;
    c.eq("direction to a busy worker is queued, not delivered", [first.delivered, first.queued, first.landsAt], [false, true, "next-turn-boundary"]);
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "direction-two" });
    const queue = (await c.api.get(`/api/sessions/${w.id}/queue`)).json.pending;
    c.eq("REST shows both entries, tagged as manager-authored", queue.map((q) => [q.text, q.kind]), [["[loom:from-manager]\ndirection-one", "agent"], ["[loom:from-manager]\ndirection-two", "agent"]]);
    c.eq("worker_list agrees on the depth", (await mgr.orch.call("worker_list", {})).data[0].pendingQueueDepth, 2);

    const refused = await (await w.mcp()).call("worker_report", { status: "done", summary: "premature", noChanges: true });
    c.check("done is refused and names the queued direction", refused.data?.refused === true && refused.data.error.includes("2 UNRESOLVED") && refused.data.error.includes("direction-one"), JSON.stringify(refused.data)?.slice(0, 300));
    c.eq("the card stayed in_progress", (await taskRow(c, w.task.id)).columnKey, "in_progress");

    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("direction-one")), { what: "queued direction delivered at the turn boundary", timeoutMs: 30000 });
    const delivered = c.promptsOf(w.id).filter((t) => t.includes("direction-"));
    c.eq("same-sender messages coalesce into one turn, in order", delivered.length, 1);
    c.check("that turn carries both, direction-one first", delivered[0].indexOf("direction-one") < delivered[0].indexOf("direction-two"), delivered[0]);
    await c.idle(w.id);
    const ok = await (await w.mcp()).call("worker_report", { status: "done", summary: "now consumed", noChanges: true });
    c.check("after the direction drained the same report is accepted", ok.data?.reported === true, JSON.stringify(ok.data)?.slice(0, 300));
  }),

  S("worker-redirect-flushes-queue", "worker_redirect discards superseded queued direction and leaves exactly one authoritative entry", ["worker_redirect", "worker_flush", "A.6 #6 redirect flush semantics"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 6000" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "sleep-start"), { what: "worker turn held busy" });
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "stale-plan-a" });
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "stale-plan-b" });
    const red = (await mgr.orch.call("worker_redirect", { workerSessionId: w.id, text: "authoritative-plan" })).data;
    c.eq("the redirect reports it interrupted and discarded the two queued messages", [red.interrupting, red.discarded, red.queued], [true, 2, true]);
    const queue = (await c.api.get(`/api/sessions/${w.id}/queue`)).json.pending;
    c.eq("exactly one entry remains, the redirect", queue.map((q) => q.text), ["[loom:from-manager:redirect]\nauthoritative-plan"]);
    await waitFor(() => c.promptsOf(w.id).some((t) => t.includes("authoritative-plan")), { what: "redirect delivered", timeoutMs: 30000 });
    c.check("the superseded direction was never delivered", !c.promptsOf(w.id).some((t) => t.includes("stale-plan")));
  }),

    S("worker-message-drain-sender-and-bounds", "queued agent messages from one sender coalesce into one turn up to a count and a byte bound; a different sender's message always gets its own turn", ["worker_message", "POST /api/sessions/:id/input", "A.6 #6 message drain"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const turnsAfter = (marker, last) => drained(c, w.id, marker, last);
    const hold = (marker) => holdBusy(c, w.id, marker, 4000);

    await hold("count-phase");
    await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "m1" });
    await c.api.post(`/api/sessions/${w.id}/input`, { text: "h1" });
    for (const t of ["m2", "m3", "m4", "m5", "m6", "m7"]) await mgr.orch.call("worker_message", { workerSessionId: w.id, text: t });
    const turns = await turnsAfter("count-phase", "m7");
    const holding = (n) => turns.map((t, i) => [i, t]).filter(([, t]) => t.includes(n)).map(([i]) => i);
    c.eq("the first five of one sender's run share a turn", [...new Set(["m1", "m2", "m3", "m4", "m5"].map((n) => holding(n)[0]))].length, 1);
    c.check("the sixth message of that run starts a new turn", holding("m6")[0] !== holding("m5")[0]);
    c.check("the human's message is never fused into the manager's turns", holding("h1").length === 1 && turns[holding("h1")[0]].trim() === "h1", JSON.stringify(turns).slice(0, 300));
    c.check("a message from the other sender does not merge into the run either side of it", holding("m6")[0] !== holding("h1")[0] && holding("m7")[0] !== holding("h1")[0]);

    await hold("bytes-phase");
    const big = (tag) => `${tag} ${"x".repeat(9000)}`;
    for (const t of ["b1", "b2", "b3"]) await mgr.orch.call("worker_message", { workerSessionId: w.id, text: big(t) });
    const bturns = await turnsAfter("bytes-phase", "b3 ");
    const at = (n) => bturns.findIndex((t) => t.includes(`${n} xxx`));
    c.eq("two 9 kB messages share a turn", at("b1"), at("b2"));
    c.check("the third would pass the byte bound, so it gets its own turn", at("b3") !== at("b2"));
  }),

  own("orchestration-pause-resume-kill", "pause blocks worker spawns fleet-wide, resume reopens them, kill stops every live worker", ["POST /api/orchestration/pause", "POST /api/orchestration/resume", "POST /api/orchestration/kill", "GET /api/orchestration/status"], async (c) => {
    const mgr = await c.manager();
    const spare = await c.agent(mgr.p.id, "spare");
    const paused = await c.api.post("/api/orchestration/pause", {});
    c.eq("pause reports the global scope", paused.json, { ok: true, pausedScopes: ["global"] });
    c.eq("status agrees", (await c.api.get("/api/orchestration/status")).json.pausedScopes, ["global"]);
    const blocked = await mgr.orch.call("worker_spawn", { agentId: spare.id, kickoffPrompt: "x" });
    c.eq("worker_spawn is refused while paused", blocked.data, { error: "orchestration paused" });
    c.eq("resume clears it", (await c.api.post("/api/orchestration/resume", {})).json, { ok: true, pausedScopes: [] });
    const w = await c.worker(mgr);
    c.eq("a spawn succeeds after resume", (await c.sessionRow(w.id))?.processState, "live");
    c.eq("kill reports the one live worker it stopped", (await c.api.post("/api/orchestration/kill", {})).json, { stopped: 1 });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "worker no longer live" });
    c.eq("the manager is not a worker and keeps running", (await c.sessionRow(mgr.sess.id)).processState, "live");
  }),

  S("manager-checkout-refuses-unsafe-branches", "project_checkout_branch refuses option-like, range, ref-path and reflog branch names, absent branches, and creation before a landing has established trust", ["project_checkout_branch", "mainline watermark trust", "A.6 #8 canonical git isolation"], async (c) => {
    const mgr = await c.manager();
    const refusals = [["-x", /starts with "-"/], ["a..b", /contains "\.\."/], ["refs/heads/x", /starts with "refs\/"/], ["x@{1}", /contains "@\{"/], ["nope", /no local branch "nope" exists/]];
    for (const [branch, why] of refusals) {
      const r = (await mgr.orch.call("project_checkout_branch", { branch })).data;
      c.check(`${JSON.stringify(branch)} refused with a reason`, r.ok === false && why.test(r.error), JSON.stringify(r));
    }
    const head = () => git(c.knownPaths.repo, "rev-parse", "--abbrev-ref", "HEAD").trim();
    const original = head();
    c.eq("no refusal moved HEAD", head(), original);
    const made = (await mgr.orch.call("project_checkout_branch", { branch: "judge-feature", create: true })).data;
    c.check("create:true is refused until a real landing has established the mainline watermark", made.ok === false && /no established mainline watermark/.test(made.error), JSON.stringify(made));
    c.eq("and no branch was created", git(c.knownPaths.repo, "branch", "--list").includes("judge-feature"), false);
    const same = (await mgr.orch.call("project_checkout_branch", { branch: original })).data;
    c.check("switching to the branch that is already checked out is not a refusal on safe-name grounds", !/starts with|contains/.test(same.error ?? ""), JSON.stringify(same));
  }),

  S("session-manager-and-worker-role-guards", "a second live manager on one agent is a 409, and a worker cannot be ended by the human composer route", ["POST /api/agents/:id/sessions (manager singleton)", "POST /api/sessions/:id/end"], async (c) => {
    const mgr = await c.manager();
    const dup = await c.api.post(`/api/agents/${mgr.agent.id}/sessions`, { role: "manager" });
    c.status("second manager session for the same agent", dup, 409);
    c.eq("the refusal names the holder", dup.json?.holderSessionId, mgr.sess.id);
    const w = await c.worker(mgr);
    const end = await c.api.post(`/api/sessions/${w.id}/end`, {});
    c.status("end a worker", end, 403);
    c.eq("with the reason", end.json, { error: "cannot end a worker session; a worker wraps up via its manager" });
    const plain = await c.session((await c.agent(mgr.p.id)).id);
    c.status("end a plain session queues the wrap-up turn", await c.api.post(`/api/sessions/${plain.id}/end`, {}), 200);
    await waitFor(() => c.promptsOf(plain.id).some((t) => /session-end/.test(t)), { what: "wrap-up prompt reached the engine" });
  }),

  own("persist-crash-recovers-in-flight-worker", "after a daemon crash the manager and its in-flight worker are resumed by boot reconcile and the worker is back in worker_list", ["boot reconcile of crash-orphaned workers", "A.6 #11 self-hosting recovery"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const engineId = (await c.sessionRow(w.id)).engineSessionId;
    const boots = () => c.fakeEvents().filter((e) => e.ev === "boot").length;
    const before = boots();
    await c.daemon.crashAndRestart();
    await waitFor(() => boots() >= before + 2, { what: "manager and worker engines relaunched by boot reconcile", timeoutMs: 60000 });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState === "live", { what: "worker live again" });
    const resumed = c.fakeEvents().filter((e) => e.ev === "boot" && e.resumeId === engineId).pop();
    c.check("the worker engine came back with --resume <its engine id>", !!resumed);
    c.check("the worktree survived the crash", fs.existsSync(w.worktreePath));
    const row = await c.sessionRow(w.id);
    c.eq("it is still the same worker on the same card and branch", [row.role, row.taskId, row.branch, row.parentSessionId], ["worker", w.task.id, w.branch, mgr.sess.id]);
    const orch = c.mcp({ id: mgr.sess.id, boot: () => c.bootOf(mgr.sess.id) }, "loom-orchestration");
    await orch.init();
    c.eq("the resumed manager's worker_list contains the worker", (await orch.call("worker_list", {})).data.map((x) => x.workerSessionId), [w.id]);
    c.eq("the card is still in_progress", (await taskRow(c, w.task.id)).columnKey, "in_progress");
  }),
];
