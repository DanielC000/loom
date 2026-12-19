// Merge quarantine: a canonical git call whose kill cannot be confirmed latches the repo, every merge is refused until a human clears it.
// The raise goes through the judge's git stand-in (lib/git-shim.mjs), which lives on the judge daemon's PATH only and records the pid of what it
// leaves running so the judge ends it itself. On win32 the daemon reaches git through the direct taskkill path unless win-job-launcher.exe is built,
// which it is not in this tree; the scenarios never build it, so that is the path they exercise.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S, shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { waitFor } from "../lib/client.mjs";
import { batchSettleNote, batchVerdictOfOp, soloVerdictOfOp, batchResultOfLanded } from "../lib/verdict-of-op.mjs";

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PASS = `node -e "process.exit(0)"`;
const FAIL = `node -e "process.exit(3)"`;
const GUIDANCE = "on Windows this commonly happens with an ordinary sh-based hook (husky/lefthook/pre-commit) whose MSYS child process can't be confirmed dead; before clearing, check that no git/sh/hook process is still running for this repo (Git-for-Windows' bundled `usr/bin/ps.exe -W`, or Task Manager filtered by the hook's own tool name), then POST /internal/merge-quarantine/clear";
const SQUASH_LATCH_REASON = `git merge --squash could not be confirmed dead after a kill — ${GUIDANCE}`;
const SQUASH_RAISE_REASON = "git merge --squash's process tree could not be confirmed dead after a kill — refusing further cleanup to avoid racing it; canonical repo may need manual inspection: git merge --squash (canonical) exceeded 15000ms, killed, but did not die within 15000ms — giving up (hung git child?)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The daemon verifies the union-merge of main into a branch that is behind main with `git ... --attr-source`, which git < 2.41 lacks: such a branch is then refused as moved. */
function hostGitVerifiesUnionMerges() {
  const [maj, min] = execFileSync("git", ["--version"], { encoding: "utf8" }).match(/(\d+)\.(\d+)/).slice(1).map(Number);
  return maj > 2 || (maj === 2 && min >= 40);
}

/** What every merge on a latched repo is told, rebuilt from the list route's own fields. */
/** The verdict for a batch whose first candidate's branch moved after its review (reference service.ts:24938 for the candidate's text, :25512 for the other candidate and :25517 for the batch reason; worktrees.ts:10652 for the chain reason). Carries no opId. */
const movedHeadVerdict = (a, b, reviewed, now) => ({
  ok: false,
  landed: [],
  fallback: [
    { workerSessionId: a.id, reason: `${a.branch} advanced after your last worker_merge review (reviewed ${reviewed.slice(0, 8)}, now ${now.slice(0, 8)}: ${now.slice(0, 8)} is not a merge of main (1 parent(s)) — a commit made after the review) — the new content could not be verified as the reviewed work plus Loom's own union-merge of main, so it was NOT merged; re-review with worker_merge, then re-run. (Loom's own union-merge of main does not count; a worker that was never reviewed is not refused.)`, started: false },
    { workerSessionId: b.id, reason: "fewer than 2 eligible candidates — batching buys nothing over a solo confirm", started: true },
  ],
  reason: "nothing eligible to batch",
});
const refusalText = (item) => `canonical repo is QUARANTINED after an earlier operation's git process tree could not be confirmed dead (blocking repo '${item.repoPath}', latch id '${item.id}', branch '${item.branch}'${item.opId ? `, op ${item.opId}` : ""}, entered ${new Date(item.enteredAt).toISOString()}): ${item.reason} — refusing further canonical-repo mutations here until that kill is confirmed dead (auto-clears, same process only) or a human clears it: POST /internal/merge-quarantine/clear-by-path with ${JSON.stringify({ repoPath: item.repoPath })} or ${JSON.stringify({ id: item.id })} (the project-resolved POST /internal/merge-quarantine/clear works only if a registered project's repo resolves to this entry).`;

const bearer = (c) => ({ authorization: `Bearer ${c.daemon.token}` });
const list = (c, auth = true) => c.api.get("/internal/merge-quarantine/list", auth ? { headers: bearer(c) } : {});
const setGate = (c, p, gateCommand) => c.api.patch(`/api/projects/${p.id}/config`, { orchestration: { gateCommand } });

/** A worker that committed one file, reported done and was reviewed. */
async function ready(c, mgr, title, file) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  fs.mkdirSync(path.dirname(path.join(w.worktreePath, file)), { recursive: true });
  c.commitIn(w.worktreePath, file, `${title}\n`, title);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
  await mgr.orch.call("worker_merge", { workerSessionId: w.id });
  return w;
}

const confirm = async (mgr, w) => ({ data: await soloVerdictOfOp(mgr.api, w.id) });

/**
 * The verdict of a confirm that ends in a squash refusal, a transient refusal or a quarantine: the daemon never replays such a verdict, so it comes from the one
 * `POST /api/sessions/:id/merge` that starts the op and waits inside the daemon for it (lib/verdict-of-op.mjs). That route is not the MCP tool: the MCP-side manager
 * attribution and the `freshMint`/`cacheHit` fields are not exercised here; the confirms that answer at once still go through the MCP tool.
 * The promise is started first and read last; `sameOp` ties its body to the rejection event of the same op.
 */
const startConfirm = (c, w) => {
  const p = soloVerdictOfOp(c.api, w.id);
  p.catch(() => {});
  return p;
};
const sameOp = (c, label, verdict, event) => c.eq(label, [verdict.opId, UUID.test(verdict.opId ?? "")], [event.detail.opId, true]);

const ABORT_REASON = "a candidate's own unconfirmed tree-kill quarantined the canonical repo mid-assembly — aborting the whole batch";
const ALL_DROPPED = "the batch gate never ran: every candidate was dropped at assembly and handed to its own worker_merge_confirm (read that op's own gate_status for whether it landed); totalDurationMs includes those fallback runs";

const MAX_REASON = 220;
const clip = (r) => (r.length > MAX_REASON ? `${r.slice(0, MAX_REASON)}…` : r);
const NOT_STARTED = " (batch cancelled — not started)";

/** The head of the note the manager gets when a batch that went pending settles without landing (reference `onSettledAfterPending`, the generic "landed nothing" wording). */
const batchFailedHead = (opId, reason, notStarted) => `[loom:merge-batch-failed] merge_batch [op ${opId}] landed nothing via the batch path (${reason}) — 0 candidate(s) routed to an individual worker_merge_confirm instead (each already notified separately); ${notStarted} candidate(s) NOT started — re-run worker_merge_confirm on them by hand (see per-candidate reasons). Per-candidate reasons: `;

/**
 * What a held batch's one `merge_batch` call left behind. The scenario records which branch ran. When the call answered with its verdict, `whenAnswered` asserts that verdict.
 * When it answered `pending` the batch result is never read (no call may be repeated to get it): the settled status `gate_status` records for that op id is asserted whole, and the
 * manager's own settle note for that op id (`[loom:merge-batch-failed] ...`, read from the prompts the manager received) carries the batch's reason and each candidate's reason and started flag.
 * `expected` is [outcome, passed, skipReason, reason, batchBranchCount, batchLanded] of that status. `whenPending` asserts the note: it gets the note text and the op id.
 */
async function batchRaiseChecks(c, mgr, held, expected, whenAnswered, whenPending) {
  c.check(`which branch ran: ${held.pending ? "pending (verdict read from gate_status and the manager's settle note)" : "answered (verdict read from the call's own answer)"}`, true, `pending=${held.pending} opId=${held.opId}`);
  console.log(`        > ${c.scenario.id}: the batch merge_batch call ${held.pending ? "went pending (op " + held.opId + "): read from gate_status and the manager's settle note" : "answered with its verdict (op " + held.opId + ")"}`);
  if (!held.pending) { whenAnswered(); return; }
  const st = held.status;
  c.check("the pending batch op's id is a uuid", UUID.test(held.opId), held.opId);
  c.eq("the op the one merge_batch call started settled as a merge-kind op", [st.state, st.gateType], ["settled", "merge"]);
  c.eq("its recorded outcome, skip reason, reason and counts", [st.outcome, st.passed, st.skipReason, st.reason, st.batchBranchCount, st.batchLanded], expected);
  const note = await batchSettleNote(c, mgr, held.opId);
  whenPending(note, held.opId);
}

/** Raise a real quarantine on the solo squash. The raising confirm usually outlasts the tool's own wait, so its answer is read from what it recorded; `withVerdict` also returns the verdict of the raising op itself. */
async function raise(c, mgr, w, { withVerdict = false } = {}) {
  c.daemon.gitShim.arm({ sub: "merge", has: ["--squash"], mode: "hold", once: true });
  const quarantinedOps = async () => (await c.api.get("/api/orchestration/events?kinds=merge_rejected")).json.filter((e) => e.detail?.reason === "solo_merge_quarantined");
  const seen = new Set((await quarantinedOps()).map((e) => e.detail.opId));
  const verdict = withVerdict ? startConfirm(c, w) : undefined;
  const first = withVerdict ? undefined : await mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
  await waitFor(async () => (await list(c)).json.items.length === 1, { what: "the quarantine latch", timeoutMs: 90000 });
  const event = await waitFor(async () => (await quarantinedOps()).find((e) => !seen.has(e.detail.opId)), { what: "the quarantined rejection event of this raise" });
  return { first, verdict, event };
}

export default [
  shimOwn("merge-quarantine-raise-refuse-and-clear", "an unconfirmed kill of the squash raises a quarantine: the confirm says so, the list route names it, every merge (solo code, solo docs-only, batch) is refused with the exact reason and never cached, a review still works, and a credentialed clear lets the very same confirms land", ["worker_merge_confirm (quarantine)", "merge_batch (quarantined)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    git(repo, "config", "user.email", "judge@loom.test"); git(repo, "config", "user.name", "judge");
    fs.mkdirSync(path.join(repo, "src")); fs.writeFileSync(path.join(repo, "src", "x.js"), "export const x = 1;\n");
    git(repo, "add", "src/x.js"); git(repo, "commit", "-q", "-m", "chore(judge): a source file, so a docs-only diff counts as inert");
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    const w2 = await ready(c, mgr, "feat(judge): two", "two.txt");
    const w3 = await ready(c, mgr, "docs(judge): notes", "docs/notes.md");
    const head0 = git(repo, "rev-parse", "HEAD").trim();
    c.eq("nothing is quarantined at first", (await list(c)).json, { ok: true, items: [] });

    const t0 = Date.now();
    const { event } = await raise(c, mgr, w1);
    c.eq("the raising confirm recorded one quarantined rejection for its own op", [event.workerSessionId, event.detail.reason, event.detail.projectId], [w1.id, "solo_merge_quarantined", mgr.p.id]);
    const calls = c.daemon.gitShim.calls();
    c.check("setup sanity: exactly one git call was intercepted and a holder was left running for it", calls.length === 1 && calls[0].mode === "hold" && c.daemon.gitShim.holders().length === 1, JSON.stringify(calls));
    const item = (await list(c)).json.items[0];
    c.eq("the list route names exactly one latch", (await list(c)).json.items.length, 1);
    c.eq("its fields", [item.id, item.ids, item.repoPath, item.branch, item.reason, item.orphanLatchFiles, item.placeholder, item.registered], [item.ids[0], [item.id], repo, w1.branch, SQUASH_LATCH_REASON, [], false, true]);
    c.check("its id is the 24-hex latch file id, its op id a uuid, its time inside this run", /^[0-9a-f]{24}$/.test(item.id) && UUID.test(item.opId) && item.enteredAt >= t0 && item.enteredAt <= Date.now(), JSON.stringify(item));
    const refusal = refusalText(item);
    const note = await waitFor(() => c.promptsOf(mgr.sess.id).find((p) => p.includes(`[op ${event.detail.opId}]`)), { what: "the manager's rejection note for the raising op", timeoutMs: 30000 });
    c.check("the manager is told the squash's reason, then the standing refusal", note.startsWith(`[loom:merge-rejected] worker ${w1.id} (task ${w1.task.id}) [op ${event.detail.opId}] — ${SQUASH_RAISE_REASON} ${refusal}; worktree retained.`), note.slice(0, 400));

    c.status("the gate is made red, so an inert docs-only diff would otherwise skip it and a code diff would fail it", await setGate(c, mgr.p, FAIL), 200);
    const code = (await confirm(mgr, w2)).data;
    c.eq("a code landing is refused with the standing reason before any gate", [code.merged, code.quarantined, code.gateRan, code.reason], [false, true, false, refusal]);
    const docs = (await confirm(mgr, w3)).data;
    c.eq("a docs-only landing, which the red gate would let through, is refused the same way", [docs.merged, docs.quarantined, docs.gateRan, docs.reason], [false, true, false, refusal]);
    const batch = await mgr.orch.callSettled("merge_batch", { workerSessionIds: [w2.id, w3.id] });
    c.eq("a batch is refused outright with the standing reason", batch.data, { error: refusal });
    const review = (await mgr.orch.call("worker_merge", { workerSessionId: w3.id })).data;
    c.eq("a review is still served while latched", [review.filesChanged, review.files.map((f) => f.file)], [1, ["docs/notes.md"]]);
    c.eq("main did not move and the canonical tree is clean", [git(repo, "rev-parse", "HEAD").trim(), git(repo, "status", "--porcelain").trim()], [head0, ""]);
    c.eq("the refusals did not change the latch", (await list(c)).json.items, [item]);

    c.status("the list route refuses a caller without the loopback secret", await list(c, false), 401);
    c.status("the clear route refuses a caller without the loopback secret", await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id }, { auth: false }), 401);
    c.eq("and the latch is still there", (await list(c)).json.items.length, 1);
    const cleared = (await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id })).json;
    c.eq("the credentialed project-resolved clear lifts exactly this repo", cleared, { ok: true, wasQuarantined: true, repoPath: repo, liftedRepoPaths: [repo], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] });
    c.eq("the list is empty again", (await list(c)).json, { ok: true, items: [] });

    c.status("the gate is repaired", await setGate(c, mgr.p, PASS), 200);
    const second = (await confirm(mgr, w2)).data;
    c.eq("the code confirm that was refused lands now, running the gate: the refusal was never cached", [second.merged, second.gateRan], [true, true]);
    const landed = ["feat(judge): two"];
    if (hostGitVerifiesUnionMerges()) {
      c.status("the gate is made red again", await setGate(c, mgr.p, FAIL), 200);
      const inert = (await confirm(mgr, w3)).data;
      c.eq("the docs-only confirm that was refused lands now, skipping the red gate", [inert.merged, inert.gateRan], [true, false]);
      landed.push("docs(judge): notes");
    } else c.skip("the docs-only landing after the clear", "this host's git lacks --attr-source (git < 2.41), so the daemon cannot verify the union-merge a branch behind main needs");
    c.eq("main holds the landings", git(repo, "log", "--format=%s", "-6").trim().split("\n").filter((s) => /^(feat|docs)\(judge\)/.test(s)).sort(), landed.sort());
    c.eq("no further git call was intercepted", c.daemon.gitShim.calls().length, 1);
    const rejections = (await c.api.get("/api/orchestration/events?kinds=merge_rejected")).json.filter((e) => e.detail?.projectId === mgr.p.id).map((e) => e.detail.reason).sort();
    c.eq("exactly three rejections were recorded: the raise and the two refusals", rejections, ["quarantined", "quarantined", "solo_merge_quarantined"]);
  }),

  shimOwn("merge-quarantine-clear-by-id-and-by-path", "a latch is cleared by its id or by its recorded repo path (never by a wrong one), each answer names what was lifted, and a later raise on the same repo latches and clears again", ["POST /internal/merge-quarantine/clear-by-path", "POST /internal/merge-quarantine/clear", "worker_merge_confirm (quarantine)"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    git(repo, "config", "user.email", "judge@loom.test"); git(repo, "config", "user.name", "judge");
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    const raised = await raise(c, mgr, w1, { withVerdict: true });
    const item = (await list(c)).json.items[0];
    const byPath = (body) => c.api.post("/internal/merge-quarantine/clear-by-path", body);
    const stranger = await byPath({ repoPath: path.join(path.dirname(repo), "not-the-latched-repo") });
    c.eq("clearing a path that is not latched lifts nothing", [stranger.status, stranger.json.ok, stranger.json.wasQuarantined, stranger.json.liftedRepoPaths], [200, true, false, []]);
    c.check("and points at the list route for the exact key", stranger.json.reason?.includes("GET /internal/merge-quarantine/list"), stranger.json.reason);
    const bogus = await byPath({ id: "0".repeat(24) });
    c.eq("clearing an id nothing is latched under lifts nothing and echoes the id", [bogus.status, bogus.json], [200, { ok: true, wasQuarantined: false, id: "0".repeat(24), liftedRepoPaths: [], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] }]);
    const badKey = await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id, repoKey: "nope" });
    c.eq("a project-resolved clear with an unknown repo key is refused", [badKey.status, badKey.json], [400, { error: "unknown repoKey: nope" }]);
    c.eq("none of those touched the latch", (await list(c)).json.items, [item]);
    const byId = await byPath({ id: item.id });
    c.eq("clearing by the latch id lifts it and answers with that id", byId.json, { ok: true, wasQuarantined: true, id: item.id, liftedRepoPaths: [repo], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] });
    c.eq("the list is empty", (await list(c)).json.items, []);
    const delivered = await raised.verdict;
    sameOp(c, "the verdict is the op of the raising confirm's rejection event", delivered, raised.event);
    c.eq("the confirm that raised it answered with its own verdict", [delivered.merged, delivered.quarantined, delivered.reason], [false, true, SQUASH_RAISE_REASON]);

    const raisedAgain = await raise(c, mgr, w1, { withVerdict: true });
    const again = (await list(c)).json.items[0];
    c.eq("the next confirm is a real attempt: it hangs on the squash again and latches the same repo for the same branch", [again.repoPath, again.branch], [repo, w1.branch]);
    c.check("under the same latch id (a function of the repo) and a new op", again.id === item.id && again.opId !== item.opId, JSON.stringify([item, again]));
    const both = await byPath({ repoPath: repo, id: again.id });
    c.eq("naming both a path and an id is refused", [both.status, both.json], [400, { error: "provide exactly one of repoPath or id" }]);
    const viaPath = await byPath({ repoPath: repo });
    c.eq("clearing by the recorded repo path lifts it and answers with that path", viaPath.json, { ok: true, wasQuarantined: true, repoPath: repo, liftedRepoPaths: [repo], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] });
    c.eq("the list is empty again", (await list(c)).json.items, []);
    const delivered2 = await raisedAgain.verdict;
    sameOp(c, "the second verdict is the op of the second raising confirm's rejection event", delivered2, raisedAgain.event);
    c.eq("the second raising confirm again answered with its own verdict", [delivered2.merged, delivered2.quarantined], [false, true]);
    const landed = (await confirm(mgr, w1)).data;
    c.eq("and the branch lands on the next real attempt", [landed.merged, landed.gateRan], [true, false]);
  }),

  shimOwn("merge-quarantine-latch-survives-a-restart", "a latch outlives a daemon restart with the same fields and is cleared only by a human", ["GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    await raise(c, mgr, w1);
    const before = (await list(c)).json.items[0];
    const bootBefore = mgr.sess.boot();
    await c.daemon.restart();
    c.eq("the same latch, field for field, is listed after the restart", (await list(c)).json.items, [before]);
    const holder = c.daemon.gitShim.holders()[0];
    c.check("the held git process outlived the daemon restart", holder && (() => { try { process.kill(holder.pid, 0); return true; } catch { return false; } })(), JSON.stringify(holder));
    await c.daemon.gitShim.killHolders();
    await waitFor(() => { try { process.kill(holder.pid, 0); return false; } catch { return true; } }, { what: "the held process to be gone" });
    await new Promise((r) => setTimeout(r, 4000));
    c.eq("4 s after the held process died (the TS daemon runs no periodic re-check of a restored latch, so any merge attempt is the next chance to lift it) the restored latch is still listed", (await list(c)).json.items, [before]);
    await waitFor(() => c.bootOf(mgr.sess.id)?.pid !== bootBefore.pid, { what: "the manager's resumed engine", timeoutMs: 60000 });
    const orch = c.mcp(mgr.sess, "loom-orchestration");
    await orch.init();
    const refused = await soloVerdictOfOp(c.api, w1.id);
    c.eq("a confirm attempted after the held process died is still refused with the standing reason", [refused.merged, refused.quarantined, refused.reason], [false, true, refusalText(before)]);
    c.eq("and the attempt did not lift the latch", (await list(c)).json.items, [before]);
    const cleared = (await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id })).json;
    c.eq("the human clear lifts it", cleared, { ok: true, wasQuarantined: true, repoPath: before.repoPath, liftedRepoPaths: [before.repoPath], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [] });
    c.eq("the list is empty", (await list(c)).json.items, []);
  }),

  shimOwn("merge-quarantine-auto-clears-when-the-held-process-dies", "in the process that raised it, a latch lifts itself once the unconfirmed git process is gone, with no human clear, and the merge then goes through", ["worker_merge_confirm (quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    const raised = await raise(c, mgr, w1, { withVerdict: true });
    const holder = c.daemon.gitShim.holders()[0];
    c.check("a held git process is what keeps it latched", holder && (() => { try { process.kill(holder.pid, 0); return true; } catch { return false; } })(), JSON.stringify(holder));
    await c.daemon.gitShim.killHolders();
    const lifted = await waitFor(async () => (await list(c)).json.items.length === 0, { what: "the latch to lift itself", timeoutMs: 40000 }).then(() => true, () => false);
    c.eq("the latch lifted itself once the held process was gone", [lifted, (await list(c)).json.items.length], [true, 0]);
    const delivered = await raised.verdict;
    sameOp(c, "the verdict is the op of the raising confirm's rejection event", delivered, raised.event);
    c.eq("the raising confirm answered with its own verdict",[delivered.merged, delivered.quarantined], [false, true]);
    const landed = (await confirm(mgr, w1)).data;
    c.eq("the next confirm lands without any human clear", landed.merged, true);
    c.eq("main has the landing", git(repo, "log", "--format=%s", "-1").trim(), "feat(judge): one");
  }),

  S("merge-quarantine-present-index-lock", "a real .git/index.lock in the canonical repo refuses the confirm as a lock refusal, not a quarantine, raises no latch, and the same confirm lands once the lock is gone", ["worker_merge_confirm (canonical index lock)"], async (c) => {
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const refused = (await confirm(mgr, w1)).data;
    c.eq("the confirm is refused as an index-lock refusal and not as a quarantine", [refused.merged, refused.indexLockPresent, refused.quarantined, refused.gateRan], [false, true, undefined, false]);
    c.check("its reason names the lock file, its size, and says it was unchanged during the check", refused.reason.startsWith(`canonical_index_lock_present: ${lock} exists (0B, `) && refused.reason.includes("it did not change during a 300ms check — consistent with (but not proof of) an abandoned lock. If you have confirmed no git process is running against this repo, remove it by hand before retrying."), refused.reason);
    c.eq("one lock rejection is recorded for it", (await c.api.get("/api/orchestration/events?kinds=merge_rejected")).json.filter((e) => e.detail?.projectId === mgr.p.id).map((e) => e.detail.reason), ["canonical_index_lock_present"]);
    c.eq("no latch was raised", (await list(c)).json, { ok: true, items: [] });
    c.eq("the lock file was left alone", fs.existsSync(lock), true);
    fs.rmSync(lock);
    const landed = (await confirm(mgr, w1)).data;
    c.eq("with the lock gone the same confirm is a real attempt and lands", landed.merged, true);
  }),

  S("merge-quarantine-batch-present-index-lock", "a real .git/index.lock in the canonical repo refuses a batch before anything is assembled, raises no latch, and the same batch lands both branches once the lock is gone", ["merge_batch (canonical index lock)"], async (c) => {
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { c.skip("the batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    await setGate(c, mgr.p, PASS);
    const a = await ready(c, mgr, "feat(judge): batch a", "a.txt");
    const b = await ready(c, mgr, "feat(judge): batch b", "b.txt");
    const head0 = git(repo, "rev-parse", "HEAD").trim();
    const lock = path.join(repo, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const refused = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.eq("the batch is refused as an index-lock refusal, landing nothing", [refused.ok, refused.indexLockPresent, refused.quarantined, refused.landed], [false, true, undefined, []]);
    c.check("its reason names the lock file and says it was unchanged during the check", refused.reason.startsWith(`canonical_index_lock_present: ${lock} exists (0B, `) && refused.reason.includes("it did not change during a 300ms check"), refused.reason);
    c.eq("every candidate is reported as not started", refused.fallback.map((f) => [f.workerSessionId, f.started]).sort(), [[a.id, false], [b.id, false]].sort());
    c.eq("main did not move and no latch was raised", [git(repo, "rev-parse", "HEAD").trim(), (await list(c)).json.items], [head0, []]);
    fs.rmSync(lock);
    const landed = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("with the lock gone the same batch is a real attempt and lands both branches", [landed.ok, landed.landedCount, landed.fallback], [true, 2, []]);
    c.eq("main holds both landings", git(repo, "log", "--format=%s", "-2").trim().split("\n"), ["feat(judge): batch b", "feat(judge): batch a"]);
  }),

  shimOwn("merge-quarantine-solo-transient", "a squash commit and then its cleanup reset that hang and are killed (confirmed) end as a transient refusal, not a quarantine: no latch, the squash residue is named, a re-confirm is refused on that residue, and the confirm lands once the canonical tree is clean", ["worker_merge_confirm (transient)"], async (c) => {
    if (!gitShimAvailable()) { c.skip("hanging git calls", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    c.daemon.gitShim.arm({ sub: "commit", has: ["-F"], mode: "sleep", once: true }, { sub: "reset", has: ["--hard", "HEAD"], mode: "sleep" });
    const verdictCall = startConfirm(c, w1);
    const event = await waitFor(async () => (await c.api.get("/api/orchestration/events?kinds=merge_rejected")).json.find((e) => e.detail?.projectId === mgr.p.id), { what: "the rejection event", timeoutMs: 150000 });
    c.eq("the confirm was rejected as a transient squash failure", [event.workerSessionId, event.detail.reason], [w1.id, "solo_merge_transient"]);
    c.eq("the commit hung once and the cleanup reset hung and was retried once", c.daemon.gitShim.calls().map((x) => [x.sub, x.mode]), [["commit", "sleep"], ["reset", "sleep"], ["reset", "sleep"]]);
    c.eq("no latch was raised: every kill was confirmed", (await list(c)).json, { ok: true, items: [] });
    c.eq("the canonical index still holds the branch's staged squash", git(repo, "diff", "--cached", "--name-only"), "one.txt\n");
    c.daemon.gitShim.disarm();
    const verdict = await verdictCall;
    sameOp(c, "the verdict is the op of the rejection event", verdict, event);
    c.eq("the confirm's own verdict is transient, never a quarantine", [verdict.merged, verdict.soloMergeTransient, verdict.quarantined], [false, true, undefined]);
    c.eq("it says the cleanup failed after a confirmed-killed retry and names the staged residue", verdict.reason, "squash commit failed: git commit (canonical, squash-merge) exceeded 15000ms (git child killed): Abort signal received (reset --hard (commit-failure cleanup) failed after a confirmed-killed retry — canonical repo may have STAGED residue; run `git diff --cached` in the canonical checkout to inspect it, and check for a leaked .git/index.lock too — later merges on this repo will refuse at the staged-dirt entry check until a human cleans up: git reset --hard (canonical, commit-failure cleanup, retry) exceeded 15000ms (git child killed): Abort signal received)");
    const residue = (await confirm(mgr, w1)).data;
    c.eq("a re-confirm over the residue is refused at the staged-dirt check, not replayed", [residue.merged, residue.soloMergeTransient, residue.reason], [false, undefined, `canonical repo has staged, uncommitted changes unrelated to '${w1.branch}' — a human must resolve the canonical checkout by hand`]);
    git(repo, "reset", "--hard", "HEAD");
    const landed = (await confirm(mgr, w1)).data;
    c.eq("with the residue cleaned the same confirm lands", landed.merged, true);
  }),

  shimOwn("merge-quarantine-leaked-index-lock-removed-and-retried", "a cleanup reset that hangs, is killed and leaves its index.lock behind has that lock removed and is retried once, so the merge fails as an ordinary squash-commit failure with a clean canonical tree", ["worker_merge_confirm (leaked index lock)"], async (c) => {
    if (!gitShimAvailable()) { c.skip("hanging git calls", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    const lock = path.join(repo, ".git", "index.lock");
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    c.daemon.gitShim.arm({ sub: "commit", has: ["-F"], mode: "sleep", once: true }, { sub: "reset", has: ["--hard", "HEAD"], mode: "sleep", once: true, leakLock: lock });
    const verdictCall = startConfirm(c, w1);
    const event = await waitFor(async () => (await c.api.get("/api/orchestration/events?kinds=merge_rejected")).json.find((e) => e.detail?.projectId === mgr.p.id), { what: "the rejection event", timeoutMs: 150000 });
    c.eq("the confirm was rejected as an ordinary merge failure, not a transient one or a quarantine", [event.workerSessionId, event.detail.reason], [w1.id, "merge_failed"]);
    c.eq("the commit hung and the first cleanup reset hung and left its lock; the retry reached the real git", c.daemon.gitShim.calls().map((x) => [x.sub, x.mode]), [["commit", "sleep"], ["reset", "sleep"]]);
    c.eq("the leaked lock was removed and the retried reset cleaned the index", [fs.existsSync(lock), git(repo, "diff", "--cached", "--name-only")], [false, ""]);
    c.eq("no latch was raised", (await list(c)).json, { ok: true, items: [] });
    const verdict = await verdictCall;
    sameOp(c, "the verdict is the op of the rejection event", verdict, event);
    c.eq("the verdict is the plain squash-commit failure", [verdict.merged, verdict.squashRefused, verdict.soloMergeTransient, verdict.quarantined, verdict.reason], [false, true, undefined, undefined, "squash commit failed: git commit (canonical, squash-merge) exceeded 15000ms (git child killed): Abort signal received"]);
    c.eq("it says the squash never committed and the canonical repo is untouched", verdict.detailText, "squash commit failed: git commit (canonical, squash-merge) exceeded 15000ms (git child killed): Abort signal received; squash was attempted but never committed — canonical repo untouched, worktree retained. Re-task a rebase.");
    const landed = (await confirm(mgr, w1)).data;
    c.eq("the next confirm is a real attempt and lands", landed.merged, true);
  }),


  shimOwn("merge-quarantine-batch-raise", "an unconfirmed kill of the batch fast-forward latches the repo: the batch says main may have landed and keeps every worker, the same set asked again gets that batch's own verdict, a different set and a solo confirm are refused, and after a clear the same batch is a real attempt that lands", ["merge_batch (quarantine)"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { c.skip("the batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    await setGate(c, mgr.p, PASS);
    const a = await ready(c, mgr, "feat(judge): batch a", "a.txt");
    const b = await ready(c, mgr, "feat(judge): batch b", "b.txt");
    const other = await ready(c, mgr, "feat(judge): batch other", "other.txt");
    const head0 = git(repo, "rev-parse", "HEAD").trim();
    c.daemon.gitShim.arm({ sub: "merge", has: ["--ff-only"], mode: "hold", once: true });
    const t0 = Date.now();
    const held = batchVerdictOfOp(mgr.orch, [a.id, b.id], { timeoutMs: 100000 });
    held.catch(() => {});
    await waitFor(async () => (await list(c)).json.items.length === 1, { what: "the quarantine latch", timeoutMs: 120000 });
    const calls = c.daemon.gitShim.calls();
    c.check("setup sanity: exactly one git call was intercepted and a holder was left running for it", calls.length === 1 && calls[0].mode === "hold" && c.daemon.gitShim.holders().length === 1, JSON.stringify(calls));
    const target = calls[0].argv.at(-1);
    const item = (await list(c)).json.items[0];
    c.eq("the latch is named for the batch fast-forward", [item.repoPath, item.branch, item.reason, item.placeholder, item.registered], [repo, "(batch fast-forward)", `fast-forward merge could not be confirmed dead after a kill — ${GUIDANCE}`, false, true]);
    c.check("its id is the 24-hex latch file id and its time is inside this run", /^[0-9a-f]{24}$/.test(item.id) && item.enteredAt >= t0 && item.enteredAt <= Date.now(), JSON.stringify(item));
    const why = `fast-forward merge's git process tree could not be confirmed dead after a kill — refusing further cleanup to avoid racing it (canonical main may already be at ${target} if the merge itself landed before the kill); canonical repo may need manual inspection: git merge --ff-only (canonical, batch fast-forward) exceeded 15000ms, killed, but did not die within 15000ms — giving up (hung git child?)`;
    const held1 = await held;
    c.check("the raising batch's op id is a uuid", UUID.test(held1.opId ?? ""), String(held1.opId));
    c.eq("the latch carries the op id of the batch that raised it (pinned to primary 16a82d114, record 6f5a5505)", item.opId, held1.opId);
    // fetched on both branches, asserted only when pending: the answered branch's verdict assertions cover the outcome
    const gateEvents = (await c.api.get(`/api/orchestration/events?managerId=${mgr.sess.id}`)).json.filter((e) => e.kind === "build_gate" && e.detail?.opId === held1.opId);
    await batchRaiseChecks(c, mgr, held1, ["pass", true, undefined, undefined, 2, false], () => {
      const verdict = held1.verdict;
      c.eq("the batch's own verdict lands nothing, is flagged quarantined and says main may already be at the target", [verdict.ok, verdict.landed, verdict.quarantined, verdict.reason], [false, [], true, why]);
      c.check("the verdict carries a per-candidate fallback list", Array.isArray(verdict.fallback), JSON.stringify(verdict));
      c.eq("every candidate is reported as not started, with that reason", (verdict.fallback ?? []).map((f) => [f.workerSessionId, f.started, f.reason]).sort(), [[a.id, false, `${why} (batch cancelled — not started)`], [b.id, false, `${why} (batch cancelled — not started)`]].sort());
    }, (note) => {
      const expected = batchFailedHead(held1.opId, why, 2) + [a, b].map((w) => `worker ${w.id.slice(0, 8)}: ${clip(why + NOT_STARTED)}`).join("; ") + ".";
      c.check("the manager's settle note says the batch landed nothing, states main may already be at the target, and lists both candidates, in the order the batch was given them, as not started with that reason", note.startsWith(expected), note.slice(0, 900));
      c.eq("the batch's gate ran: one build_gate event carries the batch op id, passed, for both branches", gateEvents.map((e) => [e.detail.passed, e.detail.batched, e.detail.branchCount]), [[true, true, 2]]);
    });
    c.eq("main did not move (the held call never ran git) and the canonical tree is clean", [git(repo, "rev-parse", "HEAD").trim(), git(repo, "status", "--porcelain")], [head0, ""]);
    c.eq("both workers' worktrees were kept", [fs.existsSync(a.worktreePath), fs.existsSync(b.worktreePath)], [true, true]);
    const replayed = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.eq("the same batch asked again while its latch stands gets the raising op's own verdict, landing nothing", [replayed.ok, replayed.opId, replayed.landed, (replayed.fallback ?? []).map((f) => [f.workerSessionId, f.started, f.reason]).sort()], [false, held1.opId, [], [[a.id, false, `${why} (batch cancelled — not started)`], [b.id, false, `${why} (batch cancelled — not started)`]].sort()]);
    const refused = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, other.id] })).data;
    c.eq("a batch of a different candidate set is refused with the standing reason", refused, { error: refusalText(item) });
    const solo = (await confirm(mgr, a)).data;
    c.eq("and so is a solo confirm", [solo.merged, solo.quarantined, solo.reason], [false, true, refusalText(item)]);
    const headA = git(a.worktreePath, "rev-parse", "HEAD").trim();
    execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit", "--allow-empty"], { cwd: a.worktreePath, env: { ...process.env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }, stdio: "ignore" });
    c.check("setup sanity: the first candidate's branch head moved, so the same candidates now have another identity", git(a.worktreePath, "rev-parse", "HEAD").trim() !== headA, headA);
    const moved = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.eq("the same candidates with a moved branch head are judged afresh, not handed the raising op's verdict (record 6f5a5505)", moved, movedHeadVerdict(a, b, headA, git(a.worktreePath, "rev-parse", "HEAD").trim()));
    git(a.worktreePath, "reset", "-q", "--hard", headA);
    const cleared = (await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id })).json;
    c.eq("the credentialed clear lifts it", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths], [true, true, [repo]]);
    const again = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("the same batch is a real attempt now and lands both branches", [again.ok, again.landedCount, again.landed.map((l) => l.workerSessionId), again.fallback], [true, 2, [a.id, b.id], []]);
    c.eq("main holds both landings, in order", git(repo, "log", "--format=%s", "-2").trim().split("\n"), ["feat(judge): batch b", "feat(judge): batch a"]);
  }),

  shimOwn("merge-quarantine-batch-candidate-commit-raise", "an unconfirmed kill of a batch candidate's commit aborts the whole batch before any gate runs and latches the repo; main does not move, and after a clear the same batch lands both branches and runs its gate", ["merge_batch", "POST /internal/merge-quarantine/clear"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const repo = mgr.p.repoPath;
    try { git(repo, "merge-tree", "--write-tree", "HEAD", "HEAD"); } catch { c.skip("the batch landing", "this host's git lacks merge-tree --write-tree (needs git >= 2.38)"); return; }
    const marker = path.join(c.daemon.loomHome, "batch-gate-ran.txt");
    await setGate(c, mgr.p, `node -e "require('fs').writeFileSync(process.argv[1], 'ran')" "${marker}"`);
    const a = await ready(c, mgr, "feat(judge): commit hold a", "a.txt");
    const b = await ready(c, mgr, "feat(judge): commit hold b", "b.txt");
    const other = await ready(c, mgr, "feat(judge): commit hold other", "other.txt");
    const head0 = git(repo, "rev-parse", "HEAD").trim();
    c.daemon.gitShim.arm({ sub: "commit", has: ["--author"], mode: "hold", once: true });
    const held = batchVerdictOfOp(mgr.orch, [a.id, b.id], { timeoutMs: 100000 });
    held.catch(() => {});
    await waitFor(async () => (await list(c)).json.items.length === 1, { what: "the quarantine latch", timeoutMs: 120000 }).catch(() => {});
    c.eq("the unconfirmed kill raised one latch", (await list(c)).json.items.length, 1);
    const calls = c.daemon.gitShim.calls();
    c.check("setup sanity: exactly one git commit was intercepted and held", calls.length === 1 && calls[0].mode === "hold", JSON.stringify(calls));
    const item = (await list(c)).json.items[0];
    c.check("the latch names the repo and a commit that could not be confirmed dead", item.repoPath === repo && /commit/.test(item.reason ?? ""), JSON.stringify(item));
    c.eq("no gate ran for the aborted batch", fs.existsSync(marker), false);
    c.eq("main did not move and the canonical tree is clean", [git(repo, "rev-parse", "HEAD").trim(), git(repo, "status", "--porcelain")], [head0, ""]);
    c.eq("both workers' worktrees were kept", [fs.existsSync(a.worktreePath), fs.existsSync(b.worktreePath)], [true, true]);
    const held2 = await held;
    await batchRaiseChecks(c, mgr, held2, ["skipped", false, "all-candidates-dropped", ALL_DROPPED, 0, false], () => {
      const verdict = held2.verdict;
      c.check("the held batch's own verdict carries a per-candidate fallback list", Array.isArray(verdict.fallback), JSON.stringify(verdict));
      const fallback = verdict.fallback ?? [];
      c.check("the held batch's own verdict lands nothing and names the commit that could not be confirmed dead", verdict.ok === false && verdict.landed?.length === 0 && fallback.some((f) => /commit failed landing [0-9a-f]{7} — its git process tree could not be confirmed dead/.test(f.reason)), JSON.stringify(verdict));
      c.eq("every candidate is told the batch did not start for it", fallback.map((f) => f.started), fallback.map(() => false));
    }, (note) => {
      const head = batchFailedHead(held2.opId, ABORT_REASON, 2);
      c.check("the manager's settle note says the batch landed nothing, names the candidate's unconfirmed kill as the reason, and counts both candidates as not started", note.startsWith(head), note.slice(0, 900));
      const listed = note.startsWith(head) ? note.slice(head.length).split("; worker ").map((seg, i) => (i === 0 ? seg.replace(/^worker /, "") : seg)) : [];
      const killed = new RegExp(`^[0-9a-f]{8}: loom/[0-9a-f]{12}: commit failed landing [0-9a-f]{7} — its git process tree could not be confirmed dead after a kill`);
      const others = (seg) => /^[0-9a-f]{8}: /.test(seg) && seg.slice(10).startsWith(`${ABORT_REASON}${NOT_STARTED}`);
      c.eq("the candidates are listed in the order the batch was given them: the first, whose commit was killed, names that commit, and the second carries the abort reason and is not started", [listed.length, listed[0]?.slice(0, 8), killed.test(listed[0] ?? ""), listed[1]?.slice(0, 8), others(listed[1] ?? "")], [2, a.id.slice(0, 8), true, b.id.slice(0, 8), true]);
    });
    c.check("the raising batch's op id is a uuid", UUID.test(held2.opId ?? ""), String(held2.opId));
    c.eq("the latch carries the op id of the batch that raised it (pinned to primary 16a82d114, record 6f5a5505)", item.opId, held2.opId);
    const replayed = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.check("the same batch asked again while its latch stands gets the raising op's own verdict: nothing landed, and it names the commit that could not be killed", replayed.ok === false && replayed.opId === held2.opId && replayed.landed?.length === 0 && (replayed.fallback ?? []).some((f) => /commit failed landing [0-9a-f]{7} — its git process tree could not be confirmed dead/.test(f.reason)), JSON.stringify(replayed).slice(0, 600));
    const refused = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, other.id] })).data;
    c.eq("a batch of a different candidate set is refused with the standing reason", refused, { error: refusalText(item) });
    const headA = git(a.worktreePath, "rev-parse", "HEAD").trim();
    execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "--no-edit", "--allow-empty"], { cwd: a.worktreePath, env: { ...process.env, GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" }, stdio: "ignore" });
    c.check("setup sanity: the first candidate's branch head moved, so the same candidates now have another identity", git(a.worktreePath, "rev-parse", "HEAD").trim() !== headA, headA);
    const moved = (await mgr.orch.callSettled("merge_batch", { workerSessionIds: [a.id, b.id] })).data;
    c.eq("the same candidates with a moved branch head are judged afresh, not handed the raising op's verdict (record 6f5a5505)", moved, movedHeadVerdict(a, b, headA, git(a.worktreePath, "rev-parse", "HEAD").trim()));
    git(a.worktreePath, "reset", "-q", "--hard", headA);
    const cleared = (await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id })).json;
    c.eq("the credentialed clear lifts it", [cleared.ok, cleared.wasQuarantined], [true, true]);
    const again = (await batchResultOfLanded(mgr.orch, [a.id, b.id])).data;
    c.eq("the same batch is a real attempt now and lands both branches", [again.ok, again.landedCount], [true, 2]);
    c.eq("and its gate ran this time", fs.existsSync(marker), true);
  }),

  shimOwn("merge-quarantine-git-writer-raise", "an unconfirmed kill of the human git commit latches the repo: the commit is refused, later git writes are refused by the latch, and once the held process is gone the latch lifts and the commit lands", ["POST /api/projects/:id/git/commit", "POST /api/projects/:id/git/branch", "POST /api/projects/:id/git/checkout"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const repo = c.makeRepo();
    git(repo, "config", "user.email", "judge@loom.test"); git(repo, "config", "user.name", "judge");
    const p = await c.project(c.uniq("gw"), { repoPath: repo });
    const b = `/api/projects/${p.id}/git`;
    fs.writeFileSync(path.join(repo, "w.txt"), "w\n");
    const head0 = git(repo, "rev-parse", "HEAD").trim();
    c.daemon.gitShim.arm({ sub: "commit", has: ["-F"], mode: "hold", once: true });
    const t0 = Date.now();
    const first = await c.api.post(`${b}/commit`, { message: "feat(judge): writer commit" });
    c.eq("the commit is refused in the body (not as an HTTP error) with the kill's give-up text", [first.status, first.json], [200, { ok: false, error: "git commit exceeded 15000ms, killed, but did not die within 15000ms — giving up (hung git child?)" }]);
    const calls = c.daemon.gitShim.calls();
    c.check("setup sanity: exactly one git call was intercepted and a holder was left running for it", calls.length === 1 && calls[0].mode === "hold" && c.daemon.gitShim.holders().length === 1, JSON.stringify(calls));
    const item = (await list(c)).json.items[0];
    c.eq("one latch is listed, named for the writer's commit and carrying no op id", [(await list(c)).json.items.length, item.repoPath, item.branch, item.opId, item.placeholder, item.registered, item.reason], [1, repo, "(GitWriter commit)", null, false, true, `git commit could not be confirmed dead after a kill: git commit exceeded 15000ms, killed, but did not die within 15000ms — giving up (hung git child?) — ${GUIDANCE}`]);
    c.check("its time is inside this run", item.enteredAt >= t0 && item.enteredAt <= Date.now(), JSON.stringify(item));
    const refusal = refusalText(item);
    const second = await c.api.post(`${b}/commit`, { message: "feat(judge): second" });
    c.eq("a second commit is refused by the latch", [second.status, second.json], [200, { ok: false, error: refusal }]);
    const br = await c.api.post(`${b}/branch`, { name: "feat/blocked" });
    c.eq("a branch create is refused by the latch and cuts no branch", [br.json, git(repo, "branch", "--list", "feat/blocked")], [{ ok: false, error: refusal }, ""]);
    const co = await c.api.post(`${b}/checkout`, { branch: "feat/none" });
    c.eq("a checkout is refused by the latch, not for the missing branch", co.json, { ok: false, error: refusal });
    c.eq("HEAD did not move and the file the commit staged is still staged", [git(repo, "rev-parse", "HEAD").trim(), git(repo, "status", "--porcelain")], [head0, "A  w.txt\n"]);
    await c.daemon.gitShim.killHolders();
    const lifted = await waitFor(async () => (await list(c)).json.items.length === 0, { what: "the latch to lift itself", timeoutMs: 40000 }).then(() => true, () => false);
    c.eq("the latch lifted itself once the held process was gone", [lifted, (await list(c)).json.items.length], [true, 0]);
    const third = await c.api.post(`${b}/commit`, { message: "feat(judge): third" });
    c.eq("a later commit lands and names the file the killed commit had staged as residue", [third.json.ok, third.json.residue, third.json.warning], [true, ["w.txt"], "1 file(s) were already staged before this commit — not necessarily part of what you asked to commit: w.txt."]);
    c.eq("the commit holds that file", [git(repo, "log", "--format=%s", "-1").trim(), git(repo, "show", "--name-only", "--format=", "HEAD").trim()], ["feat(judge): third", "w.txt"]);
  }),

  shimOwn("merge-quarantine-corrupt-latch-still-refuses-after-a-restart", "a latch file truncated to zero bytes while the daemon is down still quarantines that repo at the next boot (fail closed), and a human clear lifts it", ["GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear"], async (c) => {
    if (!gitShimAvailable()) { c.skip("raising a quarantine", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const mgr = await c.manager();
    const w1 = await ready(c, mgr, "feat(judge): one", "one.txt");
    await raise(c, mgr, w1);
    const before = (await list(c)).json.items[0];
    await c.daemon.stop({ keep: true });
    const latchFiles = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.startsWith(before.id)) latchFiles.push(f); } };
    walk(c.daemon.loomHome);
    c.check("setup sanity: exactly one durable latch file carries the latch id", latchFiles.length === 1, JSON.stringify(latchFiles));
    for (const f of latchFiles) fs.writeFileSync(f, "");
    await c.daemon.start();
    const after = (await list(c)).json.items;
    c.eq("the repo is latched again, as a boot placeholder naming the corrupt latch file", after.map((i) => [i.id, i.repoPath, i.branch, i.reason, i.opId, i.placeholder, i.registered]), [[before.id, before.repoPath, "(unknown — corrupt boot-time latch)", `boot found a CORRUPT/unparsable quarantine latch (${before.id}.json) matching this repo's hash — fail-closed rather than risk discarding a real quarantine`, null, true, true]]);
    const cleared = (await c.api.post("/internal/merge-quarantine/clear", { projectId: mgr.p.id })).json;
    c.eq("the human clear lifts it", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths], [true, true, [before.repoPath]]);
    c.eq("the list is empty", (await list(c)).json.items, []);
  }),
];
