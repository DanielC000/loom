// B1 MCP round 14: a card whose title carries an HTML entity cannot be landed by a solo worker_merge_confirm (TS test merge-title-entity-backstop).
// The title is the squash commit's subject, so the refusal is the last line of defence against an entity reaching mainline history. The entity is written the way the TS test's own seed does it: past the create boundary (REST edit of an existing card).
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, holdGate, landByHand, setCfg } from "../lib/fsgit.mjs";

const ENTITY_TITLE = "feat(judge): add &lt;id&gt; param to question_ask";
const PRE_GATE_REASON = "task title contains an HTML entity — would become a permanent, unrewritable mainline commit subject; retitle the card and re-confirm";
const QUOTE_TITLE = "fix(judge): release list shows literal &quot;X&quot;";
const retitle = async (c, w, title) => c.status(`(setup) the card of ${w.id} is retitled over REST`, await c.api.post(`/api/tasks/${w.task.id}`, { title }), 200);
const branchExists = (repo, branch) => gitOk(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
const refusals = async (c, f, w) => (await events(c, f.mgr, "merge_rejected")).filter((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id);
const doneCount = async (c, f, w) => (await events(c, f.mgr, "merge_done")).filter((e) => e.workerSessionId === w.id || e.detail?.workerSessionId === w.id).length;
const taskColumn = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;

export default [
  S("mcp-a-solo-merge-confirm-refuses-a-card-title-carrying-an-html-entity-and-lands-a-clean-one", "worker_merge_confirm refuses a card whose title carries an HTML entity, whether the entity came from an edit or from a per-call allow at the write boundary, leaving main, the branch and the card untouched and recording one merge_rejected event, lands a clean title with that title as the one squash subject, and does not refuse an entity title whose content already landed out of band", ["worker_merge_confirm", "POST /api/tasks/:id", "tasks_update"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const head = () => git(f.repo, "rev-parse", "HEAD");

    const a = await doneWorker(c, f.mgr, { "entity.txt": "entity\n" }, "feat(judge): entity card");
    await retitle(c, a, ENTITY_TITLE);
    const mainA = head();
    const rA = await confirm(f.mgr, a);
    c.eq("(1) the confirm of an entity title is refused", rA.merged, false);
    c.eq("(1) the refusal reason is the pre-gate entity refusal, whole", rA.reason, PRE_GATE_REASON);
    c.eq("(1) main did not move and the entity file is not on it", [head(), gitOk(f.repo, "cat-file", "-e", "HEAD:entity.txt")], [mainA, false]);
    c.eq("(1) the worker's branch is kept and the card is not done", [branchExists(f.repo, a.branch), await taskColumn(c, a)], [true, "review"]);
    c.eq("(1) no merge_done was recorded", await doneCount(c, f, a), 0);
    c.eq("(1) one merge_rejected event names title_html_entity", (await refusals(c, f, a)).map((e) => e.detail?.reason), ["title_html_entity"]);

    const tasks = c.mcp(f.mgr.sess);
    await tasks.init();
    const b = await doneWorker(c, f.mgr, { "allowed.txt": "allowed\n" }, "feat(judge): per-call allow card");
    const set = await tasks.call("tasks_update", { id: b.task.id, title: QUOTE_TITLE, allowHtmlEntities: true, baseVersion: (await c.api.get(`/api/tasks/${b.task.id}`)).json.version });
    c.check("(setup) the write boundary accepted the entity title for that one call", !set.isError && set.data?.error === undefined, JSON.stringify(set.data));
    c.eq("(setup) the stored title still carries the entity afterwards", (await c.api.get(`/api/tasks/${b.task.id}`)).json.title, QUOTE_TITLE);
    const mainB = head();
    const rB = await confirm(f.mgr, b);
    c.eq("(2) the confirm is refused for the entity the write boundary once allowed, with the same whole reason", [rB.merged, rB.reason], [false, PRE_GATE_REASON]);
    c.eq("(2) main did not move and one title_html_entity refusal was recorded", [head(), (await refusals(c, f, b)).map((e) => e.detail?.reason)], [mainB, ["title_html_entity"]]);

    const clean = "feat(judge): add id param to question_ask";
    const cw = await doneWorker(c, f.mgr, { "clean.txt": "clean\n" }, clean);
    const mainC = head();
    const rC = await confirm(f.mgr, cw);
    c.eq("(3) a clean title lands", rC.merged, true);
    c.eq("(3) it landed as exactly one non-merge commit whose subject is the card title", [git(f.repo, "rev-list", "--count", `${mainC}..HEAD`), git(f.repo, "rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/).length, git(f.repo, "log", "-1", "--format=%s")], ["1", 2, clean]);
    c.eq("(3) its branch is gone and its card is done", [branchExists(f.repo, cw.branch), await taskColumn(c, cw)], [false, "done"]);
    c.eq("(3) merge_done was recorded once", await doneCount(c, f, cw), 1);

    const pw = await doneWorker(c, f.mgr, { "prior.txt": "prior\n" }, "feat(judge): prior landing card");
    await retitle(c, pw, ENTITY_TITLE);
    landByHand(f.repo, pw.branch, "chore(judge): out-of-band landing");
    const rP = await confirm(f.mgr, pw);
    c.eq("(4) an entity title whose content already landed out of band is finalised, not refused", rP.merged, true);
    c.eq("(4) its card is done", await taskColumn(c, pw), "done");
    c.eq("(4) no title_html_entity refusal was recorded for it", (await refusals(c, f, pw)).filter((e) => e.detail?.reason === "title_html_entity").length, 0);
  }),

  S("mcp-a-card-retitled-with-an-html-entity-while-its-gate-runs-is-refused-at-the-squash-and-leaves-main-clean", "a card whose title was clean when worker_merge_confirm began and gained an HTML entity over REST while the gate held is refused at the squash, leaving main, the branch, the card and the canonical working tree untouched", ["worker_merge_confirm", "POST /api/tasks/:id"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" }, { gate: false });
    const hold = holdGate(c);
    c.onDone(async () => { hold.release(); });
    c.status("(setup) the holding gate is installed", await setCfg(c, f.p, { gateCommand: hold.command }), 200);
    const w = await doneWorker(c, f.mgr, { "late.txt": "late\n" }, "feat(judge): clean while the gate starts");
    const mainBefore = git(f.repo, "rev-parse", "HEAD");
    const inflight = f.mgr.orch.call("worker_merge_confirm", { workerSessionId: w.id });
    await waitFor(() => hold.runs() >= 1, { what: "the held gate running for the confirm", timeoutMs: 60000 });
    c.eq("(setup) the gate began with the clean title, so the pre-gate check had passed", (await refusals(c, f, w)).length, 0);
    await retitle(c, w, ENTITY_TITLE);
    hold.release();
    const settled = (await inflight).data;
    c.check("(setup) the confirm settled instead of answering pending", settled?.status !== "pending", JSON.stringify(settled).slice(0, 200));
    const REASON = `squash subject contains an HTML entity ("&lt;") — would become a PERMANENT, unrewritable mainline commit subject (this has already happened once: commit fe2c1c6b). Retitle the card (tasks_update) to a clean subject, then re-confirm. Squash phase aborted before landing; canonical repo restored to its pre-merge state.`;
    c.eq("(1) the confirm answers not merged with the squash refusal that names the entity, whole", [settled.merged, settled.reason], [false, REASON]);
    c.eq("(1) one merge_rejected event is filed for the worker, under the generic squash-failure reason", (await refusals(c, f, w)).map((e) => e.detail?.reason), ["merge_failed"]);
    c.eq("(1) main did not move and the late file is not on it", [git(f.repo, "rev-parse", "HEAD"), gitOk(f.repo, "cat-file", "-e", "HEAD:late.txt")], [mainBefore, false]);
    c.eq("(1) the canonical working tree is clean", git(f.repo, "status", "--porcelain"), "");
    c.eq("(1) the branch is kept, the card is not done and no merge_done was recorded", [branchExists(f.repo, w.branch), await taskColumn(c, w), await doneCount(c, f, w)], [true, "review", 0]);
  }),
];
