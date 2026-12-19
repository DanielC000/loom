// B1 MCP round 2: cards deferred behind other cards or requests (TS tests task-defer-until, task-defer-until-multi, task-defer-until-redefer, task-defer-stuck-event) and the Lead's cross-project hold flag (project-task-held).
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { S, own } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";
import { rebootManager } from "../lib/legacy-db.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const taskKey = (id) => crypto.createHash("sha256").update(id).digest("hex").slice(0, 12);
const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString();
const stored = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

async function board(c) {
  const mgr = await c.manager();
  const mcp = c.mcp(mgr.sess);
  await mcp.init();
  const call = async (tool, args = {}) => (await mcp.call(tool, args)).data;
  const text = async (tool, args = {}) => (await mcp.call(tool, args)).raw?.result?.content?.[0]?.text ?? "";
  const rows = async (args = {}) => { const parsed = (await text("tasks_list", args)).split("\n").filter(Boolean).map((l) => JSON.parse(l)); return parsed.length === 1 && Array.isArray(parsed[0].rows) ? parsed[0].rows : parsed; };
  const card = async (title, extra = {}) => (await call("tasks_create", { title, ...extra }));
  const land = (blocker, subject) => gitIn(mgr.p.repoPath, "commit", "--allow-empty", "-q", "-m", subject, "-m", `Loom-Worker-Branch: loom/${taskKey(blocker.id)}`);
  return { mgr, call, rows, card, land, p: mgr.p };
}

export default [
  S("mcp-deferral-behind-a-blocker-card-clears-only-when-it-lands", "a card deferred behind one blocker card stays deferred until the blocker's branch lands on main, then clears once (persisted, nulling the blocker id, with no further write on later reads, from a list read as well as a get), a held flag survives the clear, a dangling blocker leaves it deferred, a plain deferral never clears, and a re-deferral after the clear sticks", ["tasks_update", "tasks_get", "tasks_list"], async (c) => {
    const { p, call, rows, card, land } = await board(c);
    const blocker = await card("feat(judge): blocker card");
    const dependent = await card("feat(judge): dependent card");
    c.check("the worker branch naming is the one used to land a blocker", taskKey(blocker.id).length === 12);
    const set = await call("tasks_update", { id: dependent.id, deferred: true, deferredUntilTaskId: blocker.id });
    c.check("(1) setting deferred and a blocker is accepted", !errOf(set) && set.deferred === true, JSON.stringify(set).slice(0, 300));
    const before = await call("tasks_get", { id: dependent.id });
    const listBefore = (await rows({})).find((t) => t.id === dependent.id);
    c.check("(1) tasks_get and tasks_list both read it deferred while the blocker is open, and so does the stored row", before.deferred === true && listBefore?.deferred === true && (await stored(c, dependent.id)).deferred === true, JSON.stringify([before.deferred, listBefore?.deferred]));
    const rawBefore = await stored(c, dependent.id);

    land(blocker, "feat(judge): blocker landed");
    const landedSha = gitIn(p.repoPath, "log", "-1", "--format=%H").trim();
    const after = await call("tasks_get", { id: dependent.id });
    c.check("(2) tasks_get reads it cleared once the blocker has landed, in the same response", after.deferred === false && after.deferredUntilTaskId === null, JSON.stringify([after.deferred, after.deferredUntilTaskId]));
    const rawAfter = await stored(c, dependent.id);
    c.check("(2) the clear is persisted: the stored row is not deferred, its blocker id is null and its update time moved", rawAfter.deferred === false && rawAfter.deferredUntilTaskId === null && rawAfter.updatedAt !== rawBefore.updatedAt, JSON.stringify([rawAfter.deferred, rawAfter.deferredUntilTaskId, rawBefore.updatedAt, rawAfter.updatedAt]));
    const second = await call("tasks_get", { id: dependent.id });
    const rowSecond = (await rows({})).find((t) => t.id === dependent.id);
    const rawSecond = await stored(c, dependent.id);
    c.check("(3) later reads stay cleared and write nothing more", second.deferred === false && rowSecond?.deferred === false && rawSecond.updatedAt === rawAfter.updatedAt, JSON.stringify([second.deferred, rowSecond?.deferred, rawAfter.updatedAt, rawSecond.updatedAt]));

    const blocker2 = await card("feat(judge): second blocker card");
    const dependent2 = await card("feat(judge): list-discovered dependent");
    await call("tasks_update", { id: dependent2.id, deferred: true, deferredUntilTaskId: blocker2.id });
    land(blocker2, "feat(judge): second blocker landed");
    const first = (await rows({})).find((t) => t.id === dependent2.id);
    const rawFirst = await stored(c, dependent2.id);
    const again = (await rows({})).find((t) => t.id === dependent2.id);
    c.check("(3b) a tasks_list read that discovers the landing clears it, and a second list read writes nothing", first?.deferred === false && again?.deferred === false && (await stored(c, dependent2.id)).updatedAt === rawFirst.updatedAt && rawFirst.deferred === false, JSON.stringify([first?.deferred, again?.deferred]));

    const blocker3 = await card("feat(judge): third blocker card");
    const heldDependent = await card("feat(judge): held and deferred card");
    await call("tasks_update", { id: heldDependent.id, held: true, deferred: true, deferredUntilTaskId: blocker3.id });
    land(blocker3, "feat(judge): third blocker landed");
    const heldGot = await call("tasks_get", { id: heldDependent.id });
    c.check("(4) the clear leaves the held flag alone", heldGot.deferred === false && heldGot.held === true && (await stored(c, heldDependent.id)).held === true, JSON.stringify([heldGot.deferred, heldGot.held]));

    const selfRef = await card("feat(judge): self-referencing card");
    const rSelf = await call("tasks_update", { id: selfRef.id, deferred: true, deferredUntilTaskId: selfRef.id });
    c.check("(5) a self reference is refused", errOf(rSelf) !== "", JSON.stringify(rSelf).slice(0, 300));
    c.check("(5) and the refused self reference wrote nothing", (await stored(c, selfRef.id)).deferredUntilTaskId === null && (await stored(c, selfRef.id)).deferred === false);
    const unknownRef = await card("feat(judge): card behind an unknown blocker");
    const rUnknown = await call("tasks_update", { id: unknownRef.id, deferred: true, deferredUntilTaskId: "00000000-0000-0000-0000-000000000000" });
    c.check("(5) an unknown blocker id is refused", errOf(rUnknown) !== "", JSON.stringify(rUnknown).slice(0, 300));
    c.check("(5) and the refused write left no blocker id", (await stored(c, unknownRef.id)).deferredUntilTaskId === null && (await stored(c, unknownRef.id)).deferred === false);

    const dangling = await card("feat(judge): blocker to be deleted");
    const orphan = await card("feat(judge): dependent of a deleted blocker");
    await call("tasks_update", { id: orphan.id, deferred: true, deferredUntilTaskId: dangling.id });
    c.status("a human deletes the blocker card", await c.api.del(`/api/tasks/${dangling.id}`), 200);
    const orphanGot = await call("tasks_get", { id: orphan.id });
    c.check("(6) a dangling blocker leaves the card deferred without an error", !errOf(orphanGot) && orphanGot.deferred === true, JSON.stringify(orphanGot).slice(0, 300));

    const plain = await card("feat(judge): plain deferral");
    await call("tasks_update", { id: plain.id, deferred: true, deferredReason: "owner-gated, no blocker card" });
    gitIn(p.repoPath, "commit", "--allow-empty", "-q", "-m", "chore(judge): unrelated landing");
    const plainGot = await call("tasks_get", { id: plain.id });
    c.check("(7) a deferral with no blocker never clears and reads no blocker id", plainGot.deferred === true && (plainGot.deferredUntilTaskId === null || plainGot.deferredUntilTaskId === undefined), JSON.stringify([plainGot.deferred, plainGot.deferredUntilTaskId]));

    const redefer = await call("tasks_update", { id: dependent.id, deferred: true, deferredReason: "re-deferred for an unrelated reason" });
    c.check("(R1) a re-deferral after the clear is accepted", !errOf(redefer) && redefer.deferred === true, JSON.stringify(redefer).slice(0, 300));
    c.check("(R1) and does not resurrect a blocker id", (await stored(c, dependent.id)).deferred === true && (await stored(c, dependent.id)).deferredUntilTaskId === null);
    const stuck = await call("tasks_get", { id: dependent.id });
    const stuckRow = (await rows({})).find((t) => t.id === dependent.id);
    c.check("(R2) the re-deferral sticks on the next get and list reads and in the stored row", stuck.deferred === true && stuckRow?.deferred === true && (await stored(c, dependent.id)).deferred === true, JSON.stringify([stuck.deferred, stuckRow?.deferred]));
    const blocker4 = await card("feat(judge): fresh unmerged blocker");
    await call("tasks_update", { id: dependent.id, deferred: true, deferredUntilTaskId: blocker4.id });
    const fresh = await call("tasks_get", { id: dependent.id });
    c.check("(control) a re-deferral behind a new open blocker stays deferred and names it", fresh.deferred === true && fresh.deferredUntilTaskId === blocker4.id, JSON.stringify([fresh.deferred, fresh.deferredUntilTaskId]));
    const landedGot = await call("tasks_get", { id: blocker.id });
    c.check("(merged) tasks_get on the landed blocker resolves merged to its landing commit", landedGot.merged?.sha === landedSha.slice(0, 7), JSON.stringify(landedGot.merged));
    c.check("(merged) tasks_list on the landed blocker resolves merged to the same commit", (await rows({})).find((t) => t.id === blocker.id)?.merged?.sha === landedSha.slice(0, 7));
  }),

  S("mcp-deferral-behind-several-blockers-needs-all-of-them", "a card deferred behind a list of blockers stays deferred until every one has landed, a dangling or zero-commit-closed blocker marks it stuck even with a healthy sibling, two open blockers are not stuck, a one-element or duplicated list collapses to a single id, an empty list is refused, and an unrelated update keeps the list", ["tasks_update", "tasks_get"], async (c) => {
    const { call, card, land, rows } = await board(c);
    const A = await card("feat(judge): blocker A");
    const B = await card("feat(judge): blocker B");
    const dependent = await card("feat(judge): blocked on A and B");
    const set = await call("tasks_update", { id: dependent.id, deferred: true, deferredUntilTaskId: [A.id, B.id] });
    c.check("(1) a two-blocker deferral is accepted and echoes both ids", !errOf(set) && Array.isArray(set.deferredUntilTaskId) && set.deferredUntilTaskId.length === 2, JSON.stringify(set).slice(0, 300));
    c.eq("(1) it is deferred while both are open", (await call("tasks_get", { id: dependent.id })).deferred, true);
    land(A, "feat(judge): blocker A landed");
    const afterOne = await call("tasks_get", { id: dependent.id });
    const rowAfterOne = (await rows({})).find((t) => t.id === dependent.id);
    c.check("(1) after only one of the two has landed it is still deferred, on get and list alike", afterOne.deferred === true && rowAfterOne?.deferred === true, JSON.stringify([afterOne.deferred, rowAfterOne?.deferred]));
    land(B, "feat(judge): blocker B landed");
    const afterBoth = await call("tasks_get", { id: dependent.id });
    const rawBoth = await stored(c, dependent.id);
    c.check("(1) once both have landed it clears, persisted, with the id list nulled", afterBoth.deferred === false && rawBoth.deferred === false && rawBoth.deferredUntilTaskId === null, JSON.stringify([afterBoth.deferred, rawBoth.deferred, rawBoth.deferredUntilTaskId]));

    const C = await card("feat(judge): blocker C (deleted)");
    const D = await card("feat(judge): blocker D (open)");
    const dep2 = await card("feat(judge): one dangling, one pending");
    await call("tasks_update", { id: dep2.id, deferred: true, deferredUntilTaskId: [C.id, D.id] });
    c.status("a human deletes blocker C", await c.api.del(`/api/tasks/${C.id}`), 200);
    const got2 = await call("tasks_get", { id: dep2.id });
    c.check("(2) a dangling blocker among several does not throw, keeps it deferred and marks it stuck", !errOf(got2) && got2.deferred === true && got2.deferredStuck === true, JSON.stringify([got2.deferred, got2.deferredStuck]));

    const E = await card("feat(judge): blocker E (closes with no commit)");
    const F = await card("feat(judge): blocker F (open)");
    const dep3 = await card("feat(judge): one closed empty, one pending");
    await call("tasks_update", { id: dep3.id, deferred: true, deferredUntilTaskId: [E.id, F.id] });
    await call("tasks_update", { id: E.id, columnKey: "done" });
    const got3 = await call("tasks_get", { id: dep3.id });
    c.check("(3) a blocker closed with no commit marks the card stuck while it stays deferred, and the mark is persisted", got3.deferred === true && got3.deferredStuck === true && (await stored(c, dep3.id)).deferredStuck === true, JSON.stringify([got3.deferred, got3.deferredStuck]));

    const G = await card("feat(judge): blocker G (open)");
    const H = await card("feat(judge): blocker H (open)");
    const dep4 = await card("feat(judge): both pending");
    await call("tasks_update", { id: dep4.id, deferred: true, deferredUntilTaskId: [G.id, H.id] });
    const got4 = await call("tasks_get", { id: dep4.id });
    c.check("(4) control: two open blockers are deferred and not stuck", got4.deferred === true && got4.deferredStuck === false, JSON.stringify([got4.deferred, got4.deferredStuck]));

    const I = await card("feat(judge): blocker I");
    const dep5 = await card("feat(judge): one-element list");
    const set5 = await call("tasks_update", { id: dep5.id, deferred: true, deferredUntilTaskId: [I.id] });
    c.check("(5) a one-element list collapses to a bare id on the ack and in the stored row", set5.deferredUntilTaskId === I.id && (await stored(c, dep5.id)).deferredUntilTaskId === I.id, JSON.stringify(set5.deferredUntilTaskId));
    const dep5b = await card("feat(judge): duplicated list");
    const set5b = await call("tasks_update", { id: dep5b.id, deferred: true, deferredUntilTaskId: [I.id, I.id] });
    c.eq("(5) a list of the same id twice collapses too", set5b.deferredUntilTaskId, I.id);
    const dep6 = await card("feat(judge): empty list");
    const set6 = await call("tasks_update", { id: dep6.id, deferred: true, deferredReason: "placeholder", deferredUntilTaskId: [] });
    c.check("(6) an empty list is refused", !!errOf(set6) || set6.isError === true, JSON.stringify(set6).slice(0, 300));
    c.check("(6) and the refused empty list wrote nothing", (await stored(c, dep6.id)).deferredUntilTaskId === null && (await stored(c, dep6.id)).deferred === false);

    const J = await card("feat(judge): blocker J");
    const K = await card("feat(judge): blocker K");
    const dep8 = await card("feat(judge): list kept through an unrelated update");
    await call("tasks_update", { id: dep8.id, deferred: true, deferredUntilTaskId: [J.id, K.id] });
    const todo = (await c.api.get(`/api/projects/${dep8.projectId}/board`)).json.columns.find((x) => x.key === "todo" || x.role === "workReady")?.key;
    const edit = await call("tasks_update", { id: dep8.id, columnKey: todo });
    const raw8 = await stored(c, dep8.id);
    c.check("(8) an unrelated update keeps the id list, in order, and still applies", !errOf(edit) && Array.isArray(raw8.deferredUntilTaskId) && raw8.deferredUntilTaskId[0] === J.id && raw8.deferredUntilTaskId[1] === K.id && raw8.columnKey === todo && (await call("tasks_get", { id: dep8.id })).deferred === true, JSON.stringify(raw8.deferredUntilTaskId));
  }),

  own("mcp-deferral-with-a-legacy-bare-blocker-id-still-reads-and-clears", "a card whose stored blocker column holds a bare id from before blocker lists reads that id back as a plain string, stays deferred while the blocker is open and clears when it lands", ["tasks_get"], async (c) => {
    const { mgr, card, land, p } = await board(c);
    const blocker = await card("feat(judge): legacy blocker");
    const legacy = await card("feat(judge): legacy dependent");
    await rebootManager(c, mgr, (db) => {
      db.prepare("UPDATE tasks SET deferred = 1, deferred_until_task_id = ? WHERE id = ?").run(blocker.id, legacy.id);
      db.prepare("DELETE FROM app_meta WHERE key = ?").run("task_deferral_edges_backfill_done");
    });
    const mcp = c.mcp(mgr.sess);
    await mcp.init();
    const get = async () => (await mcp.call("tasks_get", { id: legacy.id })).data;
    c.check("the bare id reads back as a plain string, not a list", (await stored(c, legacy.id)).deferredUntilTaskId === blocker.id, JSON.stringify((await stored(c, legacy.id)).deferredUntilTaskId));
    c.check("it stays deferred while the blocker is unlanded", (await get()).deferred === true);
    land({ id: blocker.id }, "feat(legacy): blocker landed");
    c.check("it clears once the blocker lands", (await get()).deferred === false, p.id);
  }),

  S("mcp-deferral-behind-a-request-marks-an-unfireable-one-stuck", "a card deferred until a request is answered reads stuck when that request was dismissed, never existed or is a notice, and not stuck while it is pending or once it is answered, and a gate-fail-naming deferral is never stuck even with a dismissed request's id as its key", ["tasks_update", "tasks_get", "question_ask"], async (c) => {
    const { mgr, call, card, rows, land } = await board(c);
    const ask = async (type, title) => (await mgr.orch.call("question_ask", { title, body: "judge body", type, ...(type === "decision" ? { options: ["a", "b"] } : {}) })).data;
    const dismissed = (await ask("decision", "to be dismissed")).questionId;
    const pending = (await ask("decision", "left pending")).questionId;
    const answered = (await ask("decision", "to be answered")).questionId;
    const notice = (await ask("notice", "a notice")).questionId;
    const consumed = (await ask("decision", "to be answered and pulled")).questionId;
    c.check("the five requests were filed", [dismissed, pending, answered, notice, consumed].every((x) => typeof x === "string" && x.length > 0), JSON.stringify([dismissed, pending, answered, notice, consumed]));
    c.status("a human dismisses one", await c.api.post(`/api/questions/${dismissed}/dismiss`, {}), 200);
    c.status("a human answers another", await c.api.post(`/api/questions/${answered}/answer`, { chosenOption: "a" }), 200);
    c.status("and a third, which the manager then pulls", await c.api.post(`/api/questions/${consumed}/answer`, { chosenOption: "b" }), 200);
    const pulled = (await mgr.orch.call("question_pull", {})).data;
    c.check("the pull consumed an answered request", Array.isArray(pulled.questions) && pulled.questions.some((q) => q.questionId === consumed), JSON.stringify(pulled).slice(0, 300));
    const defer = async (title, key, kind = "request-answered") => {
      const t = await card(title);
      const set = await call("tasks_update", { id: t.id, deferred: true, deferredReason: "waiting", deferredUntilEvent: { kind, key } });
      c.check(`${title}: the deferral is accepted`, !errOf(set), JSON.stringify(set).slice(0, 300));
      return call("tasks_get", { id: t.id });
    };
    const A = await defer("feat(judge): waits on a dismissed request", dismissed);
    c.check("(A) a dismissed request marks the card stuck, still deferred", A.deferred === true && A.deferredStuck === true, JSON.stringify([A.deferred, A.deferredStuck]));
    const B = await defer("feat(judge): waits on a request that never existed", "00000000-0000-4000-8000-000000000000");
    c.check("(B) an unknown request key marks it stuck", B.deferred === true && B.deferredStuck === true, JSON.stringify([B.deferred, B.deferredStuck]));
    const C = await defer("feat(judge): waits on a pending request", pending);
    c.check("(C) control: a pending request is not stuck", C.deferred === true && C.deferredStuck === false, JSON.stringify([C.deferred, C.deferredStuck]));
    const D = await defer("feat(judge): waits on an answered request", answered);
    c.check("(D) control: an answered request is not stuck (it already fired) and stays deferred for a reader to release", D.deferred === true && D.deferredStuck === false, JSON.stringify([D.deferred, D.deferredStuck]));
    const E = await defer("feat(judge): waits on an answered and pulled request", consumed);
    c.check("(E) control: a consumed request is not stuck either", E.deferred === true && E.deferredStuck === false, JSON.stringify([E.deferred, E.deferredStuck]));
    const I = await defer("feat(judge): waits on a notice", notice);
    c.check("(I) a notice can never be answered, so it marks the card stuck", I.deferred === true && I.deferredStuck === true, JSON.stringify([I.deferred, I.deferredStuck]));
    const F = await defer("feat(judge): waits on a gate failure with a request id as its key", dismissed, "gate-fail-naming");
    c.check("(F) control: a gate-fail-naming key is never resolved as a request, even a dismissed one's id", F.deferred === true && F.deferredStuck === false, JSON.stringify([F.deferred, F.deferredStuck]));
    const stampBefore = (await stored(c, A.id)).updatedAt;
    const again = await call("tasks_get", { id: A.id });
    c.check("(A) a second read is still stuck", again.deferredStuck === true);
    c.check("(A) and the second read wrote nothing (the stored update time did not move)", (await stored(c, A.id)).updatedAt === stampBefore, stampBefore);
    const listA = (await rows({})).find((t) => t.id === A.id);
    const rawA = await stored(c, A.id);
    c.check("(A) the board list shows it stuck too, and the stored row carries the mark with its deferral and event key untouched", listA?.deferredStuck === true && rawA.deferredStuck === true && rawA.deferred === true && rawA.deferredUntilEvent?.key === dismissed, JSON.stringify([listA?.deferredStuck, rawA.deferredStuck, rawA.deferred, rawA.deferredUntilEvent]));

    const blocker = await card("feat(judge): task blocker beside a dismissed request");
    const both = await card("feat(judge): blocked on a card and on a dismissed request");
    const setBoth = await call("tasks_update", { id: both.id, deferred: true, deferredReason: "waiting", deferredUntilTaskId: blocker.id, deferredUntilEvent: { kind: "request-answered", key: dismissed } });
    c.check("(G) a deferral naming both a blocker card and an event is accepted", !errOf(setBoth), JSON.stringify(setBoth).slice(0, 300));
    const gBefore = await call("tasks_get", { id: both.id });
    c.check("(G) while the blocker is open the dismissed request marks it stuck", gBefore.deferred === true && gBefore.deferredStuck === true, JSON.stringify([gBefore.deferred, gBefore.deferredStuck]));
    land(blocker, "feat(judge): task blocker landed");
    const gAfter = await call("tasks_get", { id: both.id });
    c.check("(G) once the blocker lands the card clears whatever the event says, and the stuck mark resets", gAfter.deferred === false && gAfter.deferredStuck === false, JSON.stringify([gAfter.deferred, gAfter.deferredStuck]));
  }),

  S("mcp-lead-sets-and-clears-the-hold-flag-on-another-projects-card", "the Lead's project_task_update sets held true, sets it false, and leaves it alone when the patch omits it, on a card of another project", ["project_task_create", "project_task_update"], async (c) => {
    const L = await lead(c);
    const other = await c.project();
    const created = await L.call("project_task_create", { projectId: other.id, title: "fix(judge): needs a hold" });
    c.check("the card is created on the other project, not held", created.projectId === other.id && !created.held, JSON.stringify(created).slice(0, 300));
    const on = await L.call("project_task_update", { projectId: other.id, taskId: created.id, held: true });
    c.check("(1) held true is returned and stored", on.held === true && !errOf(on) && (await stored(c, created.id)).held === true, JSON.stringify(on).slice(0, 300));
    const off = await L.call("project_task_update", { projectId: other.id, taskId: created.id, held: false });
    c.check("(2) held false is returned and stored", off.held === false && !errOf(off) && (await stored(c, created.id)).held === false, JSON.stringify(off).slice(0, 300));
    await L.call("project_task_update", { projectId: other.id, taskId: created.id, held: true });
    const omitted = await L.call("project_task_update", { projectId: other.id, taskId: created.id, priority: "p0" });
    const row = await stored(c, created.id);
    c.check("(3) a patch that omits held leaves it true, in the response and the stored row, while its own field lands", omitted.held === true && row.held === true && row.priority === "p0", JSON.stringify([omitted.held, row.held, row.priority]));
  }),
];
