// B1 DB round 3, the project config change history (TS test project-config-history): who is recorded for each writer, what a write names, and what is stored.
import { openRead } from "../lib/legacy-db.mjs";
import { lead, setup } from "../lib/surfaces.mjs";
import { S } from "../lib/runner.mjs";

const rowsOf = (c, projectId) => {
  const db = openRead(c.daemon.loomHome);
  try { return db.prepare("SELECT prior_json, next_json, actor FROM project_config_history WHERE project_id = ? ORDER BY created_at ASC, rowid ASC").all(projectId); } finally { db.close(); }
};
const entries = async (c, projectId) => (await c.api.get(`/api/projects/${projectId}/config/history`)).json.entries;

export default [
  S("db-project-config-history-names-the-writer-and-only-real-changes", "every config writer is recorded as itself (the owner's REST patch, a manager's project_update, the Platform Lead's and the Setup Assistant's project_configure, the Setup Assistant's project_update, and a column re-key through the Lead), a write that changes nothing or is refused records nothing, a multi-key write names its changed keys sorted, the second change to a key records the first as its prior, and the route lists newest first and answers an empty list for a fresh project and 404 for an unknown one", ["PATCH /api/projects/:id/config", "GET /api/projects/:id/config/history", "project_update", "project_configure"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const mgr = await c.manager();
    const patch = (id, config) => c.api.patch(`/api/projects/${id}/config`, { config });
    const fresh = await c.project();
    c.eq("a fresh project has an empty history", [(await c.api.get(`/api/projects/${fresh.id}/config/history`)).status, await entries(c, fresh.id)], [200, []]);
    c.status("an unknown project is a 404", await c.api.get("/api/projects/00000000-0000-4000-8000-000000000000/config/history"), 404);

    const human = await c.project();
    c.status("(human) a REST patch sets docLint", await patch(human.id, { docLint: true }), 200);
    const h1 = await entries(c, human.id);
    c.eq("(human) one entry names docLint, its prior has no docLint, its next has it, and the actor is human", [h1.length, h1[0]?.changedKeys, h1[0]?.prior.docLint, h1[0]?.next.docLint, h1[0]?.actor], [1, ["docLint"], undefined, true, "human"]);
    c.check("(human) the entry carries an id and a timestamp", typeof h1[0]?.id === "string" && h1[0].id.length > 0 && Number.isFinite(Date.parse(h1[0]?.createdAt)), JSON.stringify(h1[0]));
    c.status("(human) the same patch again", await patch(human.id, { docLint: true }), 200);
    c.eq("(human) a patch that changes nothing records nothing", (await entries(c, human.id)).length, 1);
    c.status("(human) a refused patch", await patch(human.id, { bogusTopLevelKey: 1 }), 400);
    c.eq("(human) a refused patch records nothing", (await entries(c, human.id)).length, 1);
    c.status("(human) docLint is turned off and a sessionEnv value set in one write", await c.api.patch(`/api/projects/${human.id}/config`, { config: { docLint: false, sessionEnv: { A: "1" } } }), 200);
    const h2 = await entries(c, human.id);
    c.eq("(human) the multi-key write is one entry naming both keys sorted, newest first, and docLint's prior is the earlier value", [h2.length, h2[0].changedKeys, h2[0].prior.docLint, h2[0].next.docLint, h2[1].next.docLint], [2, ["docLint", "sessionEnv"], true, false, true]);
    c.status("(human) only the sessionEnv value changes", await c.api.patch(`/api/projects/${human.id}/config`, { config: { sessionEnv: { A: "22" } } }), 200);
    c.eq("(human) an untouched sibling key is not named as changed", (await entries(c, human.id))[0].changedKeys, ["sessionEnv"]);

    const ord = await c.project();
    c.status("(order) sessionEnv is stored first", await patch(ord.id, { sessionEnv: { A: "1" } }), 200);
    c.status("(order) docLint is added and sessionEnv changed in one write", await patch(ord.id, { docLint: true, sessionEnv: { A: "22" } }), 200);
    c.eq("(order) the changed keys are sorted whatever order the config stores them in", (await entries(c, ord.id))[0].changedKeys, ["docLint", "sessionEnv"]);

    const lp = await c.project();
    const leadRes = await L.call("project_configure", { projectId: lp.id, config: { docLint: true } });
    c.check("(lead) project_configure accepts docLint", leadRes?.error === undefined, JSON.stringify(leadRes).slice(0, 300));
    const hl = await entries(c, lp.id);
    c.eq("(lead) one entry whose actor names the Lead's session", [hl.length, hl[0]?.actor], [1, `platform:${L.sess.id}`]);

    const sp = await c.project();
    const setupRes = await S1.call("project_configure", { projectId: sp.id, config: { docLint: true } });
    c.check("(setup) project_configure accepts docLint", setupRes?.error === undefined, JSON.stringify(setupRes).slice(0, 300));
    c.eq("(setup) project_configure is recorded as the Setup Assistant's session", (await entries(c, sp.id)).map((e) => e.actor), [`setup:${S1.sess.id}`]);
    const sp2 = await c.project();
    const updRes = await S1.call("project_update", { projectId: sp2.id, config: { docLint: true } });
    c.check("(setup) project_update accepts docLint", updRes?.error === undefined, JSON.stringify(updRes).slice(0, 300));
    c.eq("(setup) project_update is recorded as the Setup Assistant's session too", (await entries(c, sp2.id)).map((e) => e.actor), [`setup:${S1.sess.id}`]);

    const mres = await mgr.orch.call("project_update", { projectId: mgr.p.id, config: { docLint: true } });
    c.check("(manager) project_update accepts docLint", mres.data?.error === undefined, JSON.stringify(mres.data).slice(0, 300));
    c.eq("(manager) project_update is recorded as the manager's session", (await entries(c, mgr.p.id)).map((e) => e.actor), [`manager:${mgr.sess.id}`]);
    await mgr.orch.call("project_update", { projectId: mgr.p.id, config: { docLint: false } });
    const hm = await entries(c, mgr.p.id);
    c.eq("an entry carries exactly id, changedKeys, prior, next, actor and createdAt, the changed keys a list and the two sides objects", [Object.keys(hm[0]).sort(), Array.isArray(hm[0].changedKeys), typeof hm[0].prior, typeof hm[0].next], [["actor", "changedKeys", "createdAt", "id", "next", "prior"], true, "object", "object"]);
    c.eq("(manager) a second change lists first and records the first value as its prior", [hm.length, hm[0].next.docLint, hm[0].prior.docLint], [2, false, true]);
    c.eq("the owner, the Lead, the Setup Assistant and the manager are recorded as four different actors", new Set([h1[0].actor, hl[0].actor, `setup:${S1.sess.id}`, hm[0].actor]).size, 4);

    const rk = await c.project();
    const card = await c.api.post(`/api/projects/${rk.id}/tasks`, { title: "feat(judge): on review", columnKey: "review" });
    c.status("(re-key) a card is placed on the review lane", card, 201);
    const board = [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, { key: "done", label: "Done", role: "terminal" }];
    const rkRes = await L.call("project_configure", { projectId: rk.id, config: { kanbanColumns: board } });
    c.check("(re-key) the Lead drops the review lane", rkRes?.error === undefined, JSON.stringify(rkRes).slice(0, 300));
    const hr = await entries(c, rk.id);
    c.eq("(re-key) the column re-key path records one entry for kanbanColumns under the Lead's actor", [hr.length, hr[0]?.changedKeys, hr[0]?.actor], [1, ["kanbanColumns"], `platform:${L.sess.id}`]);
    c.eq("(re-key) the card is no longer on the dropped lane", (await c.api.get(`/api/tasks/${card.json.id}`)).json.columnKey === "review", false);
  }),

  S("db-project-config-history-stores-secrets-masked-and-keeps-each-projects-ring-bounded", "a rotated sessionEnv value and a rotated alert-webhook url are stored masked on both the prior and the next side of the row (the secret never reaches the database file), and a project's history keeps its 200 newest entries while a quiet sibling project's two entries are untouched", ["PATCH /api/projects/:id/config", "GET /api/projects/:id/config/history"], async (c) => {
    const patch = (id, config) => c.api.patch(`/api/projects/${id}/config`, { config });
    const envA = "sk-rotate-secret-a-not-real";
    const envB = "sk-rotate-secret-b-not-real";
    const env = await c.project();
    c.status("secret A is set", await patch(env.id, { sessionEnv: { API_KEY: envA } }), 200);
    c.status("secret B replaces it", await patch(env.id, { sessionEnv: { API_KEY: envB } }), 200);
    const envRows = rowsOf(c, env.id);
    c.eq("two rows are stored for the two changes", envRows.length, 2);
    const second = envRows[1];
    c.eq("the rotation row holds both sides masked to the length of each secret", [JSON.parse(second.prior_json).sessionEnv.API_KEY, JSON.parse(second.next_json).sessionEnv.API_KEY], ["•".repeat(envA.length), "•".repeat(envB.length)]);
    c.check("neither secret is anywhere in the stored row", ![envA, envB].some((s) => second.prior_json.includes(s) || second.next_json.includes(s) || envRows[0].next_json.includes(s)), second.prior_json);

    const envHist = await entries(c, env.id);
    c.eq("the route lists the rotation masked on both sides, same length as each secret", [envHist[0].prior.sessionEnv.API_KEY, envHist[0].next.sessionEnv.API_KEY], ["•".repeat(envA.length), "•".repeat(envB.length)]);
    c.check("neither secret appears in the route's response (the masked values above prove the entries are there)", ![envA, envB].some((s) => JSON.stringify(envHist).includes(s)), JSON.stringify(envHist).slice(0, 200));

    const urlA ="https://hooks.example.com/services/TAAA/BAAA/rotate-url-a-not-real";
    const urlB = "https://hooks.example.com/services/TBBB/BBBB/rotate-url-b-not-real";
    const hook = await c.project();
    c.status("webhook url A is set", await patch(hook.id, { orchestration: { alertWebhook: { url: urlA, events: ["merge_done"] } } }), 200);
    c.status("webhook url B replaces it", await patch(hook.id, { orchestration: { alertWebhook: { url: urlB, events: ["merge_done"] } } }), 200);
    const hookRows = rowsOf(c, hook.id);
    c.eq("two rows are stored for the two changes", hookRows.length, 2);
    const rot = hookRows[1];
    c.eq("the rotation row holds both urls masked to the scheme, with the events list intact", [JSON.parse(rot.prior_json).orchestration.alertWebhook, JSON.parse(rot.next_json).orchestration.alertWebhook], [{ url: "https://***", events: ["merge_done"] }, { url: "https://***", events: ["merge_done"] }]);
    c.check("neither url is anywhere in the stored row", ![urlA, urlB].some((s) => rot.prior_json.includes(s) || rot.next_json.includes(s) || hookRows[0].next_json.includes(s)), rot.prior_json);

    const hookHist = await entries(c, hook.id);
    c.eq("the route lists the webhook rotation masked to the scheme on both sides", [hookHist[0].prior.orchestration.alertWebhook.url, hookHist[0].next.orchestration.alertWebhook.url], ["https://***", "https://***"]);
    c.check("neither url appears in the route's response (the masked values above prove the entries are there)", ![urlA, urlB].some((s) => JSON.stringify(hookHist).includes(s)), JSON.stringify(hookHist).slice(0, 200));

    const busy = await c.project();
    const quiet = await c.project();
    c.status("(quiet) docLint on", await patch(quiet.id, { docLint: true }), 200);
    c.status("(quiet) docLint off", await patch(quiet.id, { docLint: false }), 200);
    const failures = [];
    for (let i = 0; i < 210; i++) {
      const r = await patch(busy.id, { sessionEnv: { N: String(i) } });
      if (r.status !== 200) failures.push(`${i}:${r.status}`);
    }
    c.eq("every one of the 210 distinct writes is accepted", failures, []);
    const kept = await entries(c, busy.id);
    c.eq("the busy project keeps exactly 200 entries", kept.length, 200);
    c.eq("the newest entry is the last write, masked to its three characters", kept[0].next.sessionEnv.N, "•••");
    c.eq("the oldest kept entry is the eleventh write (two characters), so the ten oldest were the ones dropped", [kept[199].next.sessionEnv.N, kept.filter((e) => e.next.sessionEnv.N.length === 1).length], ["••", 0]);
    const busyRows = rowsOf(c, busy.id);
    c.eq("the stored row count is the same as the route's and the newest stored row holds the last write masked", [busyRows.length, JSON.parse(busyRows[199].next_json).sessionEnv.N, busyRows[199].next_json.includes("209")], [200, "•••", false]);
    const q = await entries(c, quiet.id);
    c.eq("the quiet project's two entries are untouched by the other project's churn", [q.length, q.map((e) => e.next.docLint)], [2, [false, true]]);
  }),
];
