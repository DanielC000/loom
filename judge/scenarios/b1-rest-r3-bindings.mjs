// B1 REST round 3, the pending credential bindings queue (TS test pending-bindings).
import { S } from "../lib/runner.mjs";

export default [
  S("rest-pending-bindings-queue-lists-requested-bindings-until-the-requesting-agent-is-granted", "an answered provisioning credential ask with a binding is listed on GET /api/pending-bindings with resolved connection, profile, agent and project names, no secret and alreadyGranted false, and stays listed after the answer is consumed; its connection reads autoProvisioned true beside a hand-made one false; only the requesting agent's grant of the connection through POST /api/agents/:id applies the binding and leaves the queue, without granting the named profile, with a fresh-spawn note on a granting save only; an ask with no binding queues nothing; a dangling profile id is listed under its raw id", ["GET /api/pending-bindings", "GET /api/connections", "POST /api/questions/:id/answer", "POST /api/agents/:id", "question_ask", "question_pull"], async (c) => {
    const mgr = await c.manager();
    const profile = (await c.api.post("/api/profiles", { name: c.uniq("Payments Worker"), role: "worker" })).json;
    const ask = async (title, provisionTo) => (await mgr.orch.call("question_ask", { title, body: "judge body", type: "credential", provisionTo })).data;
    const answer = (id, secret) => c.api.post(`/api/questions/${id}/answer`, { secret });
    const queue = async () => (await c.api.get("/api/pending-bindings")).json;
    const mine = async (id) => (await queue()).filter((b) => b.questionId === id);
    const conns = async () => (await c.api.get("/api/connections")).json;
    const connName = c.uniq("Stripe Prod");

    const a = await ask("Need the Stripe key", { connection: { name: connName, host: "api.stripe.com" }, binding: { profileId: profile.id } });
    const ans = await answer(a.questionId, "sk_live_secret_A");
    c.eq("(A) the provisioning answer is 200", ans.status, 200);
    const listed = await c.api.get("/api/pending-bindings");
    const row = (listed.json ?? []).find((b) => b.questionId === a.questionId) ?? {};
    const provisioned = (await conns()).find((x) => x.name === connName);
    c.eq("(A) the queue answers 200 with the request's binding resolved from the live rows", [listed.status, row.connectionId === provisioned?.id, row.connectionName, row.connectionHost, row.profileId, row.profileName, row.agentName, row.projectName, row.alreadyGranted, typeof row.requestedAt === "string" && row.requestedAt.length > 0], [200, true, connName, "api.stripe.com", profile.id, profile.name, mgr.agent.name, mgr.p.name, false, true]);
    c.eq("(A) no row of the queue carries the plaintext secret", JSON.stringify(listed.json).includes("sk_live_secret_A"), false);

    const manual = (await c.api.post("/api/connections", { name: c.uniq("Manual Key"), host: "api.manual.com", authScheme: "api-key", secret: "sk_manual" })).json;
    const after = await conns();
    c.eq("(B) the hand-created connection reads autoProvisioned false and the provisioned one true", [after.find((x) => x.id === manual.id)?.autoProvisioned, after.find((x) => x.id === provisioned.id)?.autoProvisioned], [false, true]);

    c.eq("(C) before the grant the binding is queued", (await mine(a.questionId)).length, 1);
    const other = await c.agent(mgr.p.id, c.uniq("Other Agent"));
    await c.api.post(`/api/agents/${other.id}`, { connections: [provisioned.id] });
    c.eq("(C2) a different agent granting the same connection does not apply this binding", (await mine(a.questionId)).length, 1);
    const grant = await c.api.post(`/api/agents/${mgr.agent.id}`, { connections: [provisioned.id] });
    c.eq("(C) the requesting agent's grant answers 200 with the fresh-spawn note and the binding leaves the queue", [grant.status, (grant.json?.connectionsFreshSpawnNote ?? "").includes("spawned FRESH"), (await mine(a.questionId)).length], [200, true, 0]);
    c.eq("(C) the named profile gained no connection grant", (await c.api.get(`/api/profiles/${profile.id}`)).json?.connections ?? [], []);
    const remove = await c.api.post(`/api/agents/${mgr.agent.id}`, { connections: [] });
    c.eq("(C) removing the connection later never re-queues the binding and carries no fresh-spawn note", [(await mine(a.questionId)).length, "connectionsFreshSpawnNote" in (remove.json ?? {})], [0, false]);

    const solo = await ask("No binding", { connection: { name: c.uniq("Solo Conn"), host: "api.solo.com" } });
    await answer(solo.questionId, "sk_solo");
    c.eq("(D) an ask with no binding queues nothing", (await mine(solo.questionId)).length, 0);
    c.eq("(D) but its connection is still marked auto-provisioned", (await conns()).some((x) => x.host === "api.solo.com" && x.autoProvisioned === true), true);

    const kept = await ask("Consume me", { connection: { name: c.uniq("Persist Conn"), host: "api.persist.com" }, binding: { profileId: profile.id } });
    await answer(kept.questionId, "sk_persist");
    c.eq("(E) the binding is queued while the answer waits", (await mine(kept.questionId)).length, 1);
    const pulled = (await mgr.orch.call("question_pull", {})).data.questions;
    c.eq("(E) the answer is consumed by the manager's pull", pulled.some((q) => q.questionId === kept.questionId || q.id === kept.questionId), true);
    c.eq("(E) the binding is still queued after the consume", (await mine(kept.questionId)).length, 1);

    const ghost = await ask("Ghost profile", { connection: { name: c.uniq("Ghost Conn"), host: "api.ghost.com" }, binding: { profileId: "does-not-exist" } });
    await answer(ghost.questionId, "sk_ghost");
    const ghostRow = (await mine(ghost.questionId))[0];
    c.eq("(F) a dangling profile id is listed under its raw id and never already granted", [ghostRow?.profileName, ghostRow?.alreadyGranted], ["does-not-exist", false]);
  }, { own: true }),
];
