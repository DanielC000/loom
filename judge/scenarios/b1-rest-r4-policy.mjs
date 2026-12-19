// B1 REST round 4, card policies: the human waiver routes, the batched status read, the policy read routes and the card-id resolution on a config write (TS tests card-policy-waiver-route, card-policy-status-batch and card-policy-board-routes).
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own, S } from "../lib/runner.mjs";

const policy = (over = {}) => ({ id: "p1", name: "Feat policy", match: { types: ["feat"] }, require: [{ kind: "code-review-report" }], ...over });
const setPolicies = (c, p, list) => c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: list } } });
const card = async (c, p, title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, columnKey: "in_progress" })).json;
const viewOf = async (c, id) => (await c.api.get(`/api/tasks/${id}/policy`)).json?.policy;
const statusOf = async (c, id, requirement) => (await viewOf(c, id))?.find((r) => r.requirement === requirement)?.status;
const waiveEvents = async (c) => (await c.api.get("/api/orchestration/events?kinds=card_policy_waived")).json;
const plantConfig = (c, p, config) => downgradeAndBoot(c, (db) => db.prepare("UPDATE projects SET config_json = ? WHERE id = ?").run(JSON.stringify(config), p.id));
const agentResolve = async (c, mgr, questionId, chosenOption) => {
  const owner = `owner says ${chosenOption}`;
  await c.idle(mgr.sess.id).catch(() => {});
  await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: owner });
  await waitFor(() => c.promptsOf(mgr.sess.id).some((t) => t.includes(owner)), { what: "owner turn reached the manager" });
  return (await mgr.orch.call("question_resolve", { questionId, chosenOption })).data;
};
const blockingOf =(rows) => rows.filter((r) => r.status === "unmet" || r.status === "unreadable").length;

export default [
  own("rest-card-policy-waiver-routes-validate-record-audit-and-revoke", "the human waiver routes refuse a bad body with a 400 and record nothing, a valid waiver flips the requirement to waived and files a waive event, a re-post updates in place, a revoke flips it back, files a revoke event and leaves the sibling kind waived, and a no-op revoke files nothing", ["POST /api/tasks/:id/policy-waivers", "DELETE /api/tasks/:id/policy-waivers", "GET /api/tasks/:id/policy", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    c.status("(setup) the policy requires two kinds", await setPolicies(c, p, [policy({ require: [{ kind: "approved-request" }, { kind: "code-review-report" }] })]), 200);
    const t = await card(c, p, "feat(judge): waiver card");
    const url = `/api/tasks/${t.id}/policy-waivers`;
    const post = (body, u = url) => c.api.post(u, body);
    const del = (body, u = url) => c.api.req("DELETE", u, body);
    c.eq("(W0) the approved-request requirement is unmet before any waiver", await statusOf(c, t.id, "approved-request"), "unmet");
    const bad = [];
    for (const [label, res] of [
      ["unknown task", await post({ policyId: "p1", requirement: "approved-request", reason: "r" }, "/api/tasks/nope/policy-waivers")],
      ["missing reason", await post({ policyId: "p1", requirement: "approved-request" })],
      ["blank reason", await post({ policyId: "p1", requirement: "approved-request", reason: "   " })],
      ["unknown requirement kind", await post({ policyId: "p1", requirement: "teleport", reason: "r" })],
      ["malformed policy id", await post({ policyId: "has space", requirement: "approved-request", reason: "r" })],
      ["a policy id no configured policy has", await post({ policyId: "ghost", requirement: "approved-request", reason: "r" })],
    ]) bad.push([label, res.status]);
    c.eq("(W1) every bad waiver is refused with the right status", bad, [["unknown task", 404], ["missing reason", 400], ["blank reason", 400], ["unknown requirement kind", 400], ["malformed policy id", 400], ["a policy id no configured policy has", 400]]);
    const ghost = await post({ policyId: "ghost", requirement: "approved-request", reason: "r" });
    c.check("(W1) the unknown policy id is named in the refusal", /ghost/.test(ghost.json?.error ?? ""), JSON.stringify(ghost.json));
    c.eq("(W1) no rejected call recorded a waiver or filed an event", [await statusOf(c, t.id, "approved-request"), (await waiveEvents(c)).length], ["unmet", 0]);

    const ok = await post({ policyId: "p1", requirement: "approved-request", reason: "owner approved out of band" });
    c.eq("(W2) a valid waiver answers 200 with ok true", [ok.status, ok.json], [200, { ok: true }]);
    const ev = await waiveEvents(c);
    c.eq("(W2) exactly one waive event names the card, policy, requirement, reason and project", ev.map((e) => [e.taskId, e.detail?.action, e.detail?.policyId, e.detail?.requirement, e.detail?.reason, e.detail?.projectId]), [[t.id, "waive", "p1", "approved-request", "owner approved out of band", p.id]]);
    c.eq("(W3) the requirement now reads waived", await statusOf(c, t.id, "approved-request"), "waived");
    const again = await post({ policyId: "p1", requirement: "approved-request", reason: "updated reason" });
    c.eq("(W4) a second post for the same requirement is accepted and the requirement stays waived", [again.status, await statusOf(c, t.id, "approved-request")], [200, "waived"]);
    const other = await post({ policyId: "p1", requirement: "code-review-report", reason: "r2" });
    c.eq("(W5) a waiver for the other requirement kind is accepted separately", [other.status, await statusOf(c, t.id, "code-review-report")], [200, "waived"]);

    const gone = await del({ policyId: "p1", requirement: "approved-request" });
    c.eq("(W6) a revoke answers 200 with removed true and the requirement is unmet again", [gone.status, gone.json?.removed, await statusOf(c, t.id, "approved-request")], [200, true, "unmet"]);
    c.eq("(W6) revoking one kind leaves the sibling kind waived", await statusOf(c, t.id, "code-review-report"), "waived");
    const revoke = (await waiveEvents(c)).filter((e) => e.detail?.action === "revoke");
    c.eq("(W6) the revoke filed one event naming the requirement and the project", revoke.map((e) => [e.detail?.requirement, e.detail?.projectId]), [["approved-request", p.id]]);
    const eventsBefore = (await waiveEvents(c)).length;
    const noop = await del({ policyId: "p1", requirement: "approved-request" });
    c.eq("(W7) revoking a waiver that does not exist answers removed false and files no event", [noop.status, noop.json?.removed, (await waiveEvents(c)).length], [200, false, eventsBefore]);
    c.eq("(W7) a revoke needs no reason but still validates the requirement kind", (await del({ policyId: "p1", requirement: "teleport" })).status, 400);

    await plantConfig(c, p, { orchestration: { cardPolicies: "not-a-list" } });
    const eventsBeforeUnreadable = (await waiveEvents(c)).length;
    c.eq("(W1) with an unreadable stored policy list a waiver cannot be validated and is refused", (await post({ policyId: "p1", requirement: "approved-request", reason: "r" })).status, 400);
    c.eq("(W1) the refused waiver filed no event", (await waiveEvents(c)).length, eventsBeforeUnreadable);
  }),

  S("rest-card-policy-approved-request-counts-only-a-human-authorization", "a permission Request linked to a card satisfies its approved-request requirement only once the human authorizes it over REST, and a denial, an unanswered Request or an authorize the agent wrote through question_resolve leaves it unmet", ["POST /api/questions/:id/answer", "GET /api/tasks/:id/policy", "question_ask"], async (c) => {
    const mgr = await c.manager();
    c.status("(setup) the project requires an approved Request", await setPolicies(c, mgr.p, [policy({ require: [{ kind: "approved-request" }] })]), 200);
    const ask = async (taskId) => (await mgr.orch.call("question_ask", { type: "permission", title: "judge permission", body: "b", action: "do the thing", taskId })).data.questionId;
    const tAuth = await card(c, mgr.p, "feat(judge): authorized");
    const tDeny = await card(c, mgr.p, "feat(judge): denied");
    const tOpen = await card(c, mgr.p, "feat(judge): unanswered");
    const qAuth = await ask(tAuth.id);
    const qDeny = await ask(tDeny.id);
    const qOpen = await ask(tOpen.id);
    c.eq("(A1) setup: all three cards are unmet while their Requests are pending", [await statusOf(c, tAuth.id, "approved-request"), await statusOf(c, tDeny.id, "approved-request"), await statusOf(c, tOpen.id, "approved-request")], ["unmet", "unmet", "unmet"]);
    const stamp = async (id) => (await c.api.get(`/api/questions/${id}`)).json.answeredVia;
    c.eq("(A2 control) before any answer every Request reads no human stamp", [await stamp(qAuth), await stamp(qDeny), await stamp(qOpen)], [null, null, null]);
    c.status("(A1) the human authorizes the first", await c.api.post(`/api/questions/${qAuth}/answer`, { decision: "authorize" }), 200);
    c.status("(A1) the human denies the second", await c.api.post(`/api/questions/${qDeny}/answer`, { decision: "deny" }), 200);
    c.eq("(A1) the authorized card is met, the denied and the unanswered stay unmet", [await statusOf(c, tAuth.id, "approved-request"), await statusOf(c, tDeny.id, "approved-request"), await statusOf(c, tOpen.id, "approved-request")], ["met", "unmet", "unmet"]);

    const tAgent = await card(c, mgr.p, "feat(judge): agent written");
    const qAgent = await ask(tAgent.id);
    const agentAnswer = await agentResolve(c, mgr, qAgent, "authorize");
    c.eq("(A1) the manager's own question_resolve recorded an authorize answer on its Request", [agentAnswer.resolved, (await c.api.get(`/api/questions/${qAgent}`)).json.state], [true, "answered"]);
    c.eq("(A1) an authorize the agent wrote through question_resolve does not satisfy the requirement", await statusOf(c, tAgent.id, "approved-request"), "unmet");
    c.eq("(A2) the Request read stamps the human authorize and the human denial 'human' and leaves the agent-written answer and the unanswered Request null", [await stamp(qAuth), await stamp(qDeny), await stamp(qAgent), await stamp(qOpen)], ["human", "human", null, null]);
  }),

  own("rest-card-policy-status-read-equals-the-per-card-view-and-keeps-the-trust-rules", "the project's card-policy status lists exactly the cards a policy applies to with blocking equal to the per-card view's unmet and unreadable rows, counts a human authorization, one the manager already pulled (consumed) and a standing grant not yet lapsed, and ignores an agent-written authorize, a lapsed grant, a denial, a decision-type Request and a Request filed by another project", ["GET /api/projects/:id/card-policy-status", "GET /api/tasks/:id/policy", "question_ask", "POST /api/questions/:id/answer"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    c.status("(setup) one policy needs an approved Request on feat cards", await setPolicies(c, p, [policy({ id: "ap", name: "Approve", require: [{ kind: "approved-request" }] })]), 200);
    const cards = {};
    for (const k of ["human", "lapsed", "standing", "deny", "decision", "none", "consumed", "agent"]) cards[k] = (await card(c, p, `feat(judge): ${k}`)).id;
    cards.plain = (await card(c, p, "docs(judge): plain")).id;
    const ask = async (m, taskId, extra = {}) => (await m.orch.call("question_ask", { title: "judge ask", body: "b", taskId, ...extra })).data;
    const permission = (taskId) => ask(mgr, taskId, { type: "permission", action: "do the thing" }).then((d) => d.questionId);
    const answer = (id, body) => c.api.post(`/api/questions/${id}/answer`, body);
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const consumedId = await permission(cards.consumed);
    c.status("(setup) a human authorization the manager then pulls", await answer(consumedId, { decision: "authorize" }), 200);
    const pulledNow = (await mgr.orch.call("question_pull", {})).data;
    c.eq("(setup) the pull consumed that Request and the row is now consumed", [pulledNow.questions?.some((x) => x.questionId === consumedId || x.id === consumedId), (await c.api.get(`/api/questions/${consumedId}`)).json.state], [true, "consumed"]);
    const agentQ = await permission(cards.agent);
    const agentAnswer = await agentResolve(c, mgr, agentQ, "authorize");
    c.eq("(setup) the manager's own question_resolve recorded an authorize answer", [agentAnswer.resolved, (await c.api.get(`/api/questions/${agentQ}`)).json.state], [true, "answered"]);
    c.status("(setup) a plain human authorization", await answer(await permission(cards.human), { decision: "authorize" }), 200);
    c.status("(setup) a standing grant that has already lapsed", await answer(await permission(cards.lapsed), { decision: "authorize", scope: "standing", expiresAt: past }), 200);
    c.status("(setup) a standing grant that is still in force", await answer(await permission(cards.standing), { decision: "authorize", scope: "standing", expiresAt: future }), 200);
    c.status("(setup) a denial", await answer(await permission(cards.deny), { decision: "deny" }), 200);
    const decision = (await ask(mgr, cards.decision, { type: "decision", options: ["approve", "reject"] })).questionId;
    c.status("(setup) a decision-type Request answered approve", await answer(decision, { chosenOption: "approve" }), 200);
    const other = await c.manager();
    const foreign = await ask(other, cards.none, { type: "permission", action: "do the thing" });
    c.check("(T6) another project's manager cannot link a Request to this project's card at all", foreign.questionId === undefined && typeof foreign.error === "string" && /task/i.test(foreign.error), JSON.stringify(foreign).slice(0, 300));

    const batched = (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json.tasks;
    const mismatches = [];
    for (const id of Object.values(cards)) {
      const view = await viewOf(c, id);
      const want = view?.length ? { blocking: blockingOf(view), total: view.length } : undefined;
      if (JSON.stringify(batched[id]) !== JSON.stringify(want)) mismatches.push([id, batched[id], want]);
    }
    c.eq("(E1) every card's batched entry equals the per-card view's blocking and total", mismatches, []);
    const blocking = (k) => batched[cards[k]]?.blocking;
    c.eq("(T1) a human authorization counts", blocking("human"), 0);
    c.eq("(T3) a standing grant still in force counts", blocking("standing"), 0);
    c.eq("(T4) a lapsed grant, a denial and a decision-type Request do not count", [blocking("lapsed"), blocking("deny"), blocking("decision")], [1, 1, 1]);
    c.eq("(T2) an authorize the agent wrote through question_resolve does not count", blocking("agent"), 1);
    c.eq("(T3) a human authorization already consumed by the manager's pull still counts", blocking("consumed"), 0);
    c.eq("(T6) another project's authorized Request for this card id does not count", blocking("none"), 1);
    c.eq("(T8) a card no policy matches is absent from the status", cards.plain in batched, false);
  }),

  own("rest-card-policy-config-write-resolves-card-ids-and-refuses-unknown-ones", "a policy config write stores a card id prefix as the card's full id, refuses an id that matches no card on the project, collapses repeats, leaves a write that does not touch the list alone, keeps a deleted card's exact stored id but refuses a new unknown one, and a project create refuses a card id", ["PATCH /api/projects/:id/config", "POST /api/projects", "POST /api/setup/project-init", "GET /api/projects"], async (c) => {
    const p = await c.project();
    const alpha = await card(c, p, "chore(judge): alpha");
    const beta = await card(c, p, "chore(judge): beta");
    const q = await c.project();
    const foreign = await card(c, q, "feat(judge): foreign");
    const withCards = (cardIds) => [policy({ id: "pc", match: { cardIds }, require: [{ kind: "approved-request" }] })];
    const stored = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config?.orchestration?.cardPolicies;
    const refused = async (res) => [res.status, /matches no card/.test(res.json?.error ?? "")];

    const r1 = await setPolicies(c, p, withCards([alpha.id.slice(0, 10)]));
    c.eq("(R1) an unambiguous prefix is accepted and STORED as the card's full id", [r1.status, (await stored())?.[0]?.match?.cardIds], [200, [alpha.id]]);
    const before = JSON.stringify(await stored());
    c.eq("(R3) an id matching no card is refused naming that, and nothing is stored", [await refused(await setPolicies(c, p, withCards(["deadbeef-0000"]))), JSON.stringify(await stored()) === before], [[400, true], true]);
    c.eq("(R4) a card on another project never resolves, even by its full id", [await refused(await setPolicies(c, p, withCards([foreign.id]))), JSON.stringify(await stored()) === before], [[400, true], true]);
    const dup = await setPolicies(c, p, withCards([alpha.id, alpha.id.slice(0, 10), beta.id]));
    c.eq("(R5) full ids pass and two entries naming one card collapse to one", [dup.status, (await stored())?.[0]?.match?.cardIds], [200, [alpha.id, beta.id]]);
    const typesOnly = await setPolicies(c, p, [policy({ id: "pt", match: { types: ["feat"] }, require: [{ kind: "approved-request" }] })]);
    c.eq("(R7) a list with no card ids is stored as written", [typesOnly.status, await stored()], [200, [{ id: "pt", name: "Feat policy", match: { types: ["feat"] }, require: [{ kind: "approved-request" }] }]]);

    await plantConfig(c, p, { orchestration: { cardPolicies: withCards(["zzzzzzzz-gone"]) } });
    const other = await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { maxConcurrentWorkers: 7 } } });
    c.eq("(R6) a write that does not touch the list is not refused by a stale stored entry, and the entry is kept", [other.status, (await stored())?.[0]?.match?.cardIds], [200, ["zzzzzzzz-gone"]]);

    const gone = await card(c, p, "chore(judge): will be deleted");
    const keep = await card(c, p, "chore(judge): stays");
    c.status("(S0) both ids are stored while both cards exist", await setPolicies(c, p, withCards([gone.id, keep.id])), 200);
    c.status("(S1) setup: the card is deleted", await c.api.del(`/api/tasks/${gone.id}`), 200);
    const resave = await setPolicies(c, p, withCards([gone.id, keep.id]));
    c.eq("(S1) re-saving the list with the since-deleted exact id is accepted and keeps it", [resave.status, (await stored())?.[0]?.match?.cardIds], [200, [gone.id, keep.id]]);
    c.eq("(S2) a NEW unknown id beside it is still refused", (await refused(await setPolicies(c, p, withCards([gone.id, keep.id, "feedface-0000-dead"])))), [400, true]);
    c.eq("(S3) a prefix of the deleted id is not accepted", (await setPolicies(c, p, withCards([gone.id.slice(0, 10)]))).status, 400);
    c.eq("(S4) the same id under a DIFFERENT policy id is not covered by the first policy's stored entry", (await setPolicies(c, p, [policy({ id: "other-pol", match: { cardIds: [gone.id] }, require: [{ kind: "approved-request" }] })])).status, 400);

    const cfg = { orchestration: { cardPolicies: withCards(["cpf-t-alph"]) } };
    const before2 = (await c.api.get("/api/projects")).json.length;
    const a = await c.api.post("/api/projects", { name: c.uniq("cpc"), repoPath: c.makeRepo(), config: cfg });
    c.eq("(C1) a project create with a card id is refused", await refused(a), [400, true]);
    const b = await c.api.post("/api/setup/project-init", { name: c.uniq("cpc-init"), config: cfg });
    c.eq("(C2) a project-init with a card id is refused", await refused(b), [400, true]);
    c.eq("(C3) neither route created a project", (await c.api.get("/api/projects")).json.length, before2);
    const okCreate = await c.api.post("/api/projects", { name: c.uniq("cpc-ok"), repoPath: c.makeRepo(), config: { orchestration: { cardPolicies: [policy({ id: "ty", match: { types: ["feat"] }, require: [{ kind: "approved-request" }] })] } } });
    c.check("(C4) control: a create whose policies carry no card ids succeeds", okCreate.status === 200 || okCreate.status === 201, `${okCreate.status} ${okCreate.text.slice(0, 200)}`);
  }),

  own("rest-card-policy-read-routes-render-the-view-and-fail-closed", "the drawer read answers the same rows as the status badge counts, an empty policy list answers no tasks, a bad task or project is a 404, and an unreadable stored list makes every card show one blocking row", ["GET /api/tasks/:id/policy", "GET /api/projects/:id/card-policy-status", "POST /api/tasks/:id/policy-waivers"], async (c) => {
    const p = await c.project();
    const feat = await card(c, p, "feat(judge): one");
    const plain = await card(c, p, "docs(judge): unrelated");
    c.status("(setup) a feat policy with two requirements", await setPolicies(c, p, [policy({ id: "pf", name: "Feat gate", require: [{ kind: "approved-request" }, { kind: "code-review-report" }] })]), 200);
    const g = await c.api.get(`/api/tasks/${feat.id}/policy`);
    c.eq("(G1) approved-request is unmet and the code review is deferred to merge", [g.status, g.json.policy.find((r) => r.requirement === "approved-request")?.status, g.json.policy.find((r) => r.requirement === "code-review-report")?.status], [200, "unmet", "deferred"]);
    c.eq("(G1) a card no policy applies to answers an empty policy list", [(await c.api.get(`/api/tasks/${plain.id}/policy`)).json], [{ policy: [] }]);
    c.eq("(G1) an unknown task is a 404", (await c.api.get("/api/tasks/nope/policy")).status, 404);
    const status = async () => (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json.tasks;
    const s = await status();
    c.eq("(G2) the status lists the matching card with blocking 1 and total 2 and omits the other", [s[feat.id], plain.id in s], [{ blocking: 1, total: 2 }, false]);
    c.eq("(G2) an unknown project is a 404", (await c.api.get("/api/projects/nope/card-policy-status")).status, 404);
    c.status("(G3) a waiver for the approved-request requirement", await c.api.post(`/api/tasks/${feat.id}/policy-waivers`, { policyId: "pf", requirement: "approved-request", reason: "owner ok" }), 200);
    c.eq("(G3) the badge count drops to 0 with the total unchanged and the drawer shows waived", [(await status())[feat.id], await statusOf(c, feat.id, "approved-request")], [{ blocking: 0, total: 2 }, "waived"]);
    await plantConfig(c, p, { orchestration: { cardPolicies: "not-a-list" } });
    const unreadable = await status();
    c.eq("(G4) an unreadable stored list fails closed: every card shows one blocking row", [feat.id, plain.id].map((id) => unreadable[id]?.blocking), [1, 1]);
    const drawer = await Promise.all([feat.id, plain.id].map((id) => viewOf(c, id)));
    c.eq("(G4) the drawer's one row is the configuration verdict, unreadable", drawer.map((rows) => rows?.map((r) => r.status)), [["unreadable"], ["unreadable"]]);
    c.status("(G5) setup: the list is emptied", await setPolicies(c, p, []), 200);
    c.eq("(G5) an empty list answers no tasks", await status(), {});
    const q = await c.project();
    c.eq("(G5) a project with no list at all answers no tasks", (await c.api.get(`/api/projects/${q.id}/card-policy-status`)).json, { tasks: {} });
  }),
];
