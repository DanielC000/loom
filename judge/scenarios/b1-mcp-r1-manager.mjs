// B1 MCP round 1: the manager's read and request tools (TS tests events-search-manager-surface, manager-requests-list, question-ask-notice-advisory, question-pull-bounded, held-request-link, held-in-task-summary, task-terminal-lane-request-warning).
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const asText = (d) => (typeof d === "string" ? d : JSON.stringify(d));
const ask = async (mgr, args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "judge body", ...args })).data;
const answer = (c, id, body) => c.api.post(`/api/questions/${id}/answer`, body);
const secondManager = async (c, p, name) => {
  const sess = await c.session((await c.agent(p.id, name)).id, "manager");
  const orch = c.mcp(sess, "loom-orchestration");
  await orch.init();
  return { sess, orch };
};

export default [
  S("mcp-manager-events-search-is-scoped-to-its-own-project", "events_search on the manager surface returns only the caller's project, has no projectId argument, and cannot be steered to another project's rows by kind, session or task filters", ["events_search"], async (c) => {
    const m1 = await c.manager();
    const m2 = await c.manager();
    const w1 = await c.worker(m1, { title: "feat(judge): own card" });
    const w2 = await c.worker(m2, { title: "feat(judge): foreign card" });
    const t1 = w1.task;
    const t2 = w2.task;
    const own1 = (await ask(m1, { title: "own ask one", type: "notice" })).questionId;
    const own2 = (await ask(m1, { title: "own ask two", type: "notice", taskId: t1.id })).questionId;
    const foreign = (await ask(m2, { title: "foreign secret ask", type: "notice", taskId: t2.id })).questionId;
    c.check("all three asks were filed", !!own1 && !!own2 && !!foreign, JSON.stringify([own1, own2, foreign]));

    const all = (await m1.orch.call("events_search", {})).data;
    c.check("a bare read is an envelope with events, total, returned, offset and nextOffset", Array.isArray(all.events) && ["total", "returned", "offset"].every((k) => typeof all[k] === "number") && "nextOffset" in all, JSON.stringify(Object.keys(all)));
    c.eq("its question events are exactly the caller's two", all.events.filter((e) => e.kind === "question_asked").map((e) => e.detail?.questionId).sort(), [own1, own2].sort());
    c.check("every event it holds belongs to the caller's project and its total counts them", all.events.every((e) => e.projectId === m1.p.id) && all.total === all.events.length && all.returned === all.events.length, JSON.stringify(all.events.map((e) => [e.kind, e.projectId])));
    const wire = asText(all);
    c.check("nothing of the other project's id, name, card or ask appears in it", !wire.includes(m2.p.id) && !wire.includes(m2.p.name) && !wire.includes("foreign secret ask") && !wire.includes("foreign card") && !wire.includes(foreign), wire.slice(0, 300));

    const noProject = await m1.orch.call("events_search", { projectId: m2.p.id });
    c.check("a projectId argument is rejected by the schema, not ignored", noProject.isError === true && /projectId/.test(asText(noProject.data)), asText(noProject.data).slice(0, 300));
    const byKind = (await m1.orch.call("events_search", { kind: ["question_asked"] })).data;
    c.eq("a kind filter still returns only the caller's rows", byKind.events.map((e) => e.detail?.questionId).sort(), [own1, own2].sort());
    const foreignSession = (await m1.orch.call("events_search", { sessionId: m2.sess.id })).data;
    c.eq("filtering by the other project's session id returns nothing", [foreignSession.total, foreignSession.events.length], [0, 0]);
    const foreignTask = (await m1.orch.call("events_search", { taskId: t2.id })).data;
    c.eq("filtering by the other project's task id returns nothing, though that project has events naming it", [foreignTask.total, foreignTask.events.length], [0, 0]);
    c.check("which they do (the other manager sees its own rows for that task)", ((await m2.orch.call("events_search", { taskId: t2.id })).data.events ?? []).length >= 1);
    const bogus = (await m1.orch.call("events_search", { sessionId: "00000000-0000-4000-8000-000000000000" })).data;
    c.eq("a session id that matches nothing returns nothing", bogus.total, 0);
    const ownSession = (await m1.orch.call("events_search", { sessionId: m1.sess.id })).data;
    c.eq("filtering by the caller's own session id returns both question rows", ownSession.events.filter((e) => e.kind === "question_asked").map((e) => e.detail?.questionId).sort(), [own1, own2].sort());
    const ownTask = (await m1.orch.call("events_search", { taskId: t1.id })).data;
    c.check("filtering by the caller's own task id returns rows that all name that task, and at least one", ownTask.events.length >= 1 && ownTask.events.every((e) => e.taskId === t1.id), JSON.stringify(ownTask.events.map((e) => [e.kind, e.taskId])));
    c.check("the tool is on the manager surface", (await m1.orch.listTools()).some((t) => t.name === "events_search"));
  }),

  S("mcp-manager-requests-list-filters-hides-consumed-and-never-consumes", "requests_list is scoped to the caller's project with no projectId argument, filters by state and type, hides consumed rows unless asked, narrows to the caller's own agent with mine, and reading never changes a request's state", ["requests_list", "question_pull"], async (c) => {
    const mgr = await c.manager();
    const other = await c.manager();
    const peer = await secondManager(c, mgr.p, "mgr-peer");
    const pending = (await ask(mgr, { title: "still open", type: "decision", options: ["a", "b"] })).questionId;
    const answeredPerm = (await ask(mgr, { title: "needs a go", type: "permission", action: "run the thing" })).questionId;
    const consumed = (await ask(mgr, { title: "already pulled", type: "input" })).questionId;
    const peerOwn = (await ask(peer, { title: "the peer's ask", type: "decision", options: ["x", "y"] })).questionId;
    const foreign = (await ask(other, { title: "another project's ask", type: "decision", options: ["x", "y"] })).questionId;
    c.status("the human answers the input ask", await answer(c, consumed, { note: "done" }), 200);
    const pulled = (await mgr.orch.call("question_pull", {})).data;
    c.check("a pull consumed the answered ask", pulled.questions.some((q) => q.questionId === consumed), JSON.stringify(pulled).slice(0, 300));
    c.status("the human then answers the permission ask", await answer(c, answeredPerm, { decision: "authorize" }), 200);
    c.status("and the peer's ask", await answer(c, peerOwn, { chosenOption: "x" }), 200);
    const list = async (args = {}) => (await mgr.orch.call("requests_list", args)).data.items;
    const ids = (rows) => rows.map((r) => r.id).sort();

    const def = await list();
    c.check("the default read carries the open and the answered rows and never the other project's", def.some((r) => r.id === pending) && def.some((r) => r.id === answeredPerm) && !def.some((r) => r.id === foreign), JSON.stringify(ids(def)));
    c.check("the default read excludes the consumed row", !def.some((r) => r.id === consumed), JSON.stringify(def.map((r) => [r.id, r.state])));
    const wide = [...(await list({})), ...(await list({ includeConsumed: true })), ...(await list({ state: "pending" })), ...(await list({ type: "permission" }))];
    c.check("no filter combination surfaces the other project's request", !wide.some((r) => r.id === foreign || r.projectId === other.p.id));
    const noProject = await mgr.orch.call("requests_list", { projectId: other.p.id });
    c.check("a projectId argument is rejected by the schema", noProject.isError === true && /projectId/.test(asText(noProject.data)), asText(noProject.data).slice(0, 200));

    const pend = await list({ state: "pending" });
    c.check("state pending returns only pending rows and includes the open ask", pend.length > 0 && pend.every((r) => r.state === "pending") && pend.some((r) => r.id === pending), JSON.stringify(pend.map((r) => [r.id, r.state])));
    c.eq("type permission returns only the permission ask", ids(await list({ type: "permission" })), [answeredPerm]);
    c.eq("state and type combine with AND", ids(await list({ state: "answered", type: "permission" })), [answeredPerm]);
    c.eq("an AND that matches nothing is empty", (await list({ state: "pending", type: "permission" })).length, 0);

    c.check("includeConsumed true folds the consumed row in beside the open one", (await list({ includeConsumed: true })).some((r) => r.id === consumed) && (await list({ includeConsumed: true })).some((r) => r.id === pending));
    c.eq("an explicit state consumed shows it without includeConsumed", ids(await list({ state: "consumed" })), [consumed]);
    c.eq("and wins over includeConsumed false", ids(await list({ state: "consumed", includeConsumed: false })), [consumed]);

    const mine = await list({ mine: true });
    c.check("mine returns the caller's own asks and not the peer's, with their states", mine.some((r) => r.id === pending && r.state === "pending") && mine.some((r) => r.id === answeredPerm && r.state === "answered") && !mine.some((r) => r.id === peerOwn) && !mine.some((r) => r.id === foreign), JSON.stringify(mine.map((r) => [r.id, r.state])));
    const peerMine = (await peer.orch.call("requests_list", { mine: true })).data.items;
    c.eq("the peer's mine is its own ask alone", ids(peerMine), [peerOwn]);

    const before = (await c.api.get(`/api/questions/${answeredPerm}`)).json.state;
    const first = ids(await list());
    const second = ids(await list());
    c.eq("reading an answered request leaves it answered", [before, (await c.api.get(`/api/questions/${answeredPerm}`)).json.state], ["answered", "answered"]);
    c.eq("two reads return the same set", second, first);
    c.check("the tool is registered on the manager surface", (await mgr.orch.listTools()).some((t) => t.name === "requests_list"));
  }),

  S("mcp-manager-question-notice-advisory-and-bounded-pull", "a notice that carries action or fulfillmentTarget is filed with a non-blocking advisory (other shapes get none), and question_pull returns an oldest-first prefix within its size budget with a remaining count, consuming only what it returned", ["question_ask", "question_pull"], async (c) => {
    const mgr = await c.manager();
    const state = async (id) => (await c.api.get(`/api/questions/${id}`)).json.state;
    const withAction = await ask(mgr, { title: "fyi with action", type: "notice", action: "approve the deploy" });
    c.check("a notice with an action carries an advisory naming permission", typeof withAction.advisory === "string" && /permission/.test(withAction.advisory), JSON.stringify(withAction).slice(0, 300));
    c.eq("and is still filed, in its own notice state", await state(withAction.questionId), "notice");
    const m0 = { profileId: "00000000-0000-4000-8000-000000000000" };
    const withTarget = await ask(mgr, { title: "fyi with target", type: "notice", fulfillmentTarget: { profileId: m0.profileId, key: "some-key" } });
    c.check("a notice with a fulfillmentTarget carries an advisory too", typeof withTarget.advisory === "string", JSON.stringify(withTarget).slice(0, 300));
    const bare = await ask(mgr, { title: "plain fyi", type: "notice" });
    c.check("a bare notice has none", bare.advisory === undefined && typeof bare.questionId === "string", JSON.stringify(bare));
    const prose = await ask(mgr, { title: "plain fyi two", type: "notice", body: "please approve this and run the deploy for me" });
    c.check("prose that reads like an owner action does not trigger it (the trigger is structural)", prose.advisory === undefined, JSON.stringify(prose));
    const perm = await ask(mgr, { title: "a proper permission", type: "permission", action: "run the migration" });
    c.check("a permission ask with an action has none", perm.advisory === undefined && typeof perm.questionId === "string", JSON.stringify(perm));
    c.check("the advisory does not suggest supersedes", !/supersedes/i.test(withAction.advisory ?? ""), withAction.advisory);
    const blank = await ask(mgr, { title: "blank action", type: "notice", action: "   " });
    c.check("a blank action does not trigger it", blank.advisory === undefined, JSON.stringify(blank));

    const big = "N".repeat(2000);
    const want = 30;
    const created = [];
    for (let i = 0; i < want; i++) created.push((await ask(mgr, { title: `bulk ${i}`, type: "input" })).questionId);
    for (const id of created) {
      const r = await answer(c, id, { note: big });
      if (r.status !== 200) c.status(`answer ${id}`, r, 200);
    }
    const first = (await mgr.orch.call("question_pull", {})).data;
    c.check("the first pull did not return every row", first.questions.length > 0 && first.questions.length < want, `returned ${first.questions.length}`);
    c.eq("remaining is the untouched rest", first.remaining, want - first.questions.length);
    c.check("a note says to pull again", typeof first.note === "string" && first.note.includes("question_pull again"), JSON.stringify(first.note));
    c.check("the returned entries stay within the 48000-character budget", JSON.stringify(first.questions).length <= 48100, String(JSON.stringify(first.questions).length));
    const firstIds = first.questions.map((q) => q.questionId);
    const left = created.filter((id) => !firstIds.includes(id));
    c.eq("exactly the returned rows are consumed", [await Promise.all(firstIds.map(state)).then((s) => s.every((x) => x === "consumed")), await Promise.all(left.map(state)).then((s) => s.every((x) => x === "answered"))], [true, true]);
    c.eq("the returned rows are the oldest first", firstIds, created.slice(0, firstIds.length));
    const second = (await mgr.orch.call("question_pull", {})).data;
    c.eq("the second pull returns exactly the rest, finishes at remaining 0 and carries no note", [second.questions.map((q) => q.questionId), second.remaining, second.note], [left, 0, undefined]);
    c.eq("every row is consumed now", (await Promise.all(created.map(state))).every((s) => s === "consumed"), true);
    const third = (await mgr.orch.call("question_pull", {})).data;
    c.eq("a third pull is empty", [third.questions, third.remaining], [[], 0]);
  }),

  S("mcp-tasks-held-flag-request-link-and-terminal-move-warning", "held and heldBy project on tasks_list, heldRequestId accepts only a real request of the project and resolves live through answering, and moving a card to done names its still-pending requests without blocking", ["tasks_list", "tasks_update", "tasks_get"], async (c) => {
    const mgr = await c.manager();
    const tasks = c.mcp(mgr.sess, "loom-tasks");
    await tasks.init();
    const call = async (tool, args = {}) => (await tasks.call(tool, args)).data;
    const listRows = async () => (await tasks.call("tasks_list", {})).raw.result.content[0].text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const board = (await c.api.get(`/api/projects/${mgr.p.id}/board`)).json.columns;
    const terminal = board.find((x) => x.role === "terminal").key;
    const open = await call("tasks_create", { title: "feat(judge): open card" });
    const byHuman = await call("tasks_create", { title: "feat(judge): held by human" });
    const byAgent = await call("tasks_create", { title: "feat(judge): held by agent" });
    c.status("the human holds one card", await c.api.post(`/api/tasks/${byHuman.id}`, { held: true }), 200);
    c.check("the agent holds another", !errOf(await call("tasks_update", { id: byAgent.id, held: true })));
    const rows = Object.fromEntries((await listRows()).map((r) => [r.id, r]));
    c.eq("a human hold projects held true and heldBy human", [rows[byHuman.id]?.held, rows[byHuman.id]?.heldBy], [true, "human"]);
    c.eq("an agent hold projects held true and heldBy agent", [rows[byAgent.id]?.held, rows[byAgent.id]?.heldBy], [true, "agent"]);
    c.eq("an unheld card reads held false and heldBy null", [rows[open.id]?.held, rows[open.id]?.heldBy], [false, null]);

    const decision = (await ask(mgr, { title: "Which harness for the epic?", type: "decision", options: ["a", "b"] })).questionId;
    const bogus = await call("tasks_update", { id: byAgent.id, heldRequestId: "00000000-0000-4000-8000-000000000000" });
    c.check("an unresolvable heldRequestId is refused", !!errOf(bogus), JSON.stringify(bogus).slice(0, 300));
    c.eq("and nothing was written", (await call("tasks_get", { id: byAgent.id })).heldRequestId ?? null, null);
    const otherMgr = await c.manager();
    const foreign = (await ask(otherMgr, { title: "another project's request", type: "decision", options: ["a", "b"] })).questionId;
    c.check("a request of another project cannot be linked", !!errOf(await call("tasks_update", { id: byAgent.id, heldRequestId: foreign })));
    const linked = await call("tasks_update", { id: byAgent.id, heldRequestId: decision });
    c.check("the trimmed ack echoes the link and lists it as changed", linked.heldRequestId === decision && Array.isArray(linked.changed) && linked.changed.includes("heldRequestId"), JSON.stringify(linked).slice(0, 300));
    const pending = await call("tasks_get", { id: byAgent.id });
    c.check("the link round-trips and resolves live as pending with the request's title", pending.heldRequestId === decision && pending.heldRequestState?.notFound === false && pending.heldRequestState.state === "pending" && pending.heldRequestState.title === "Which harness for the epic?", JSON.stringify(pending.heldRequestState));
    c.eq("the card's own requests summary does not show a request that is not linked by task", pending.requests.total, 0);
    c.status("the human answers it", await answer(c, decision, { chosenOption: "a" }), 200);
    const answered = await call("tasks_get", { id: byAgent.id });
    c.check("after the answer the link is still on the card and resolves live as answered", answered.heldRequestId === decision && answered.heldRequestState?.state === "answered", JSON.stringify(answered.heldRequestState));

    const withPending = await call("tasks_create", { title: "feat(judge): has a pending ask" });
    const linkedAsk = (await ask(mgr, { title: "Blocking question on the card", type: "decision", options: ["a", "b"], taskId: withPending.id })).questionId;
    const moved = await call("tasks_update", { id: withPending.id, columnKey: terminal });
    c.check("a move to done names the still-pending request by id and title", Array.isArray(moved.pendingRequestWarning) && moved.pendingRequestWarning.length === 1 && moved.pendingRequestWarning[0].id === linkedAsk && moved.pendingRequestWarning[0].title === "Blocking question on the card", JSON.stringify(moved).slice(0, 400));
    c.eq("and the move landed anyway", (await c.api.get(`/api/tasks/${withPending.id}`)).json.columnKey, terminal);
    const clean = await call("tasks_create", { title: "feat(judge): nothing pending" });
    const cleanMove = await call("tasks_update", { id: clean.id, columnKey: terminal });
    c.check("a move to done with nothing pending has no warning key at all", !errOf(cleanMove) && !("pendingRequestWarning" in cleanMove), JSON.stringify(cleanMove).slice(0, 300));
    const nonTerminal = await call("tasks_create", { title: "feat(judge): non-terminal move" });
    const reviewKey = board.find((x) => x.key === "review")?.key ?? board.find((x) => x.role !== "terminal" && x.key !== nonTerminal.columnKey).key;
    const askOnNon = (await ask(mgr, { title: "Pending on a non-terminal card", type: "decision", options: ["a", "b"], taskId: nonTerminal.id })).questionId;
    const nonMove = await call("tasks_update", { id: nonTerminal.id, columnKey: reviewKey });
    c.check("a move to a non-terminal lane never warns even with a pending request", !errOf(nonMove) && !("pendingRequestWarning" in nonMove) && !!askOnNon, JSON.stringify(nonMove).slice(0, 300));
    const answeredOnly = await call("tasks_create", { title: "feat(judge): answered ask only" });
    const doneAsk = (await ask(mgr, { title: "An answered one", type: "decision", options: ["a", "b"], taskId: answeredOnly.id })).questionId;
    c.status("the human answers it", await answer(c, doneAsk, { chosenOption: "a" }), 200);
    const answeredMove = await call("tasks_update", { id: answeredOnly.id, columnKey: terminal });
    c.check("a move with only an answered request has no warning key", !errOf(answeredMove) && !("pendingRequestWarning" in answeredMove), JSON.stringify(answeredMove).slice(0, 300));
  }),

  S("mcp-gate-status-redacts-another-projects-settled-op", "gate_status answers a manager of another project for a settled op with its outcome only: steps, gateDetail, reason and validatedHead stay with the owning project, and an op that never existed reads the same to both", ["gate_status"], async (c) => {
    const FAIL = 'node -e "process.exit(3)"';
    const a = await c.manager();
    const b = await c.manager();
    c.status("the owning project's gate command fails", await c.api.patch(`/api/projects/${a.p.id}/config`, { config: { orchestration: { gateCommand: FAIL } } }), 200);
    const w = await c.worker(a, { title: "feat(judge): gate redaction" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "g.txt", "g\n", "feat(judge): gate redaction");
    const wm = await w.mcp();
    const run = (await wm.call("run_gate", {})).data;
    c.check("the worker's self-check ran and failed", run.ran === true && run.passed === false && typeof run.opId === "string", JSON.stringify(run).slice(0, 300));
    const same = (await a.orch.call("gate_status", { opId: run.opId })).data;
    c.check("the owner sees the settled op with its real steps, gate detail, reason and validated head", same.state === "settled" && same.passed === false && Array.isArray(same.steps) && same.steps[0]?.step === FAIL && same.gateDetail?.failedStep === FAIL && same.reason === "build gate failed" && typeof same.validatedHead === "string", JSON.stringify(same).slice(0, 500));
    const foreign = (await b.orch.call("gate_status", { opId: run.opId })).data;
    c.check("the other project's manager can still resolve the op, settled and failed", foreign.state === "settled" && foreign.passed === false && foreign.outcome === "fail" && foreign.gateType === "worker", JSON.stringify(foreign).slice(0, 400));
    for (const key of ["steps", "gateDetail", "reason", "validatedHead", "emittedBuild"]) c.check(`${key} is on the owner's read and not on the foreign read`, key in same && !(key in foreign), JSON.stringify([Object.keys(same), Object.keys(foreign)]));
    c.eq("its keys are exactly the structural ones the owner also sees", Object.keys(foreign).filter((k) => !(k in same)), []);
    c.check("the failing command's text appears in the foreign read only under proximity.step (a leak the TS keeps)", JSON.stringify({ ...foreign, proximity: undefined }).indexOf("process.exit") === -1, JSON.stringify(foreign).slice(0, 400));
    const never = "00000000-0000-4000-8000-000000000000";
    const sameNever = (await a.orch.call("gate_status", { opId: never })).data;
    const foreignNever = (await b.orch.call("gate_status", { opId: never })).data;
    c.eq("a bogus opId reads the same to both managers", [sameNever.state, foreignNever.state], ["never_existed", "never_existed"]);
  }),

  S("mcp-merge-by-a-foreign-manager-is-refused-and-never-cached", "another project's manager is refused worker_merge, worker_merge_confirm and a merge_batch naming a worker it does not own, nothing lands, and the owner's own confirm afterwards lands the worker fresh instead of replaying the refusal", ["worker_merge", "worker_merge_confirm", "merge_batch"], async (c) => {
    const a = await c.manager();
    const b = await c.manager();
    c.status("the owner's gate passes", await c.api.patch(`/api/projects/${a.p.id}/config`, { config: { orchestration: { gateCommand: 'node -e "process.exit(0)"' } } }), 200);
    const w = await c.worker(a, { title: "feat(judge): foreign merge" });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "f.txt", "f\n", "feat(judge): foreign merge");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const notYours = (d) => /not your worker/.test(typeof d === "string" ? d : JSON.stringify(d));
    const review = (await b.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.check("the foreign manager's review is refused", notYours(review), JSON.stringify(review).slice(0, 300));
    const confirm = await b.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id });
    c.check("its confirm is refused as not its worker, with nothing merged", notYours(confirm.data) && confirm.data?.merged !== true, JSON.stringify(confirm.data).slice(0, 300));
    const batch = await b.orch.callSettled("merge_batch", { workerSessionIds: [w.id] });
    c.check("a merge_batch naming that worker is refused the same way", notYours(batch.data) && Array.isArray(batch.data?.landed) && batch.data.landed.length === 0, JSON.stringify(batch.data).slice(0, 400));
    const row = await c.sessionRow(w.id);
    c.check("the worker is still the owner's, untouched by the refusals", row?.parentSessionId === a.sess.id, JSON.stringify([row?.parentSessionId, a.sess.id]));
    const rev = (await a.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.check("the owner's review works and is not the cached refusal", !notYours(rev) && !errOf(rev), JSON.stringify(rev).slice(0, 300));
    const land = { data: await soloVerdictOfOp(c.api, w.id) };
    c.check("the owner's confirm lands the worker for real and does not replay the foreign refusal", land.data?.merged === true && !notYours(land.data), JSON.stringify(land.data).slice(0, 400));
    c.check("and the gate ran for it", land.data?.gateRan === true, JSON.stringify(land.data).slice(0, 300));
  }),
];
