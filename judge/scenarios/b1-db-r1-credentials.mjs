// B1 DB round 1: credential Requests and the deliveries backfilled from them, opened in place after older releases (TS tests delivered-credentials-migration,
// delivered-credentials-undeliverable-migration, credential-provisioning-migration). Rows are written the way an older release left them, into the DB the judge owns.
import { columnsOf, dropColumns, openRead, rebootManager as reboot } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const Q = (c, id) => c.api.get(`/api/questions/${id}`).then((r) => r.json);
const deliveries = async (c, pid) => (await c.api.get(`/api/projects/${pid}/delivered-credentials`)).json;

export default [
  S("db-legacy-credential-requests-backfill-deliveries", "answered and consumed credential Requests with no delivery rows are backfilled into deliveries once at boot (pending, provisioned and cancelled ones are not), keep their sealed bytes and answer time, a further boot adds none, and a table without undeliverable_notified_at or the provisioning columns opens in place", ["GET /api/projects/:id/delivered-credentials", "question_pull", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    const t1 = "2026-03-01T00:00:00.000Z";
    const t2 = "2026-03-02T00:00:00.000Z";
    const ids = { answered: c.uniq("qa"), consumed: c.uniq("qc"), pending: c.uniq("qp"), provisioned: c.uniq("qv"), cancelled: c.uniq("qx"), decision: c.uniq("qd") };
    await reboot(c, mgr, (db) => {
      db.exec("DELETE FROM delivered_credentials");
      const ins = db.prepare("INSERT INTO questions (id, session_id, project_id, type, title, body, state, credential_env_var, secret_blob, created_at, answered_at, provision_target) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      const cred = (id, state, env, blob, at, conn = null) => ins.run(id, mgr.sess.id, mgr.p.id, "credential", `cred ${env}`, "b", state, env, blob, t1, at, conn);
      cred(ids.answered, "answered", "DB_PASSWORD", "v1:aa:bb:cc", t1);
      cred(ids.consumed, "consumed", "API_TOKEN", "v1:dd:ee:ff", t2);
      cred(ids.pending, "pending", "PENDING_VAR", "", null);
      cred(ids.provisioned, "answered", "PROVISIONED_VAR", "v1:11:22:33", t1, "{\"connection\":{\"name\":\"n\",\"host\":\"h.example.com\"}}");
      cred(ids.cancelled, "cancelled", "CANCELLED_VAR", "", null);
      ins.run(ids.decision, mgr.sess.id, mgr.p.id, "decision", "legacy decision", "b", "pending", null, null, t1, null, null);
      dropColumns(db, "delivered_credentials", ["undeliverable_notified_at"]);
    });
    c.check("(control) the route lists deliveries for the project", Array.isArray(await deliveries(c, mgr.p.id)));
    const list = await deliveries(c, mgr.p.id);
    const by = (src) => list.find((d) => d.sourceQuestionId === src);
    c.eq("exactly the answered and the consumed credential were backfilled", list.map((d) => d.sourceQuestionId).sort(), [ids.answered, ids.consumed].sort());
    c.eq("the answered one keeps its variable and answer time and is live", [by(ids.answered)?.credentialEnvVar, by(ids.answered)?.deliveredAt, by(ids.answered)?.revokedAt], ["DB_PASSWORD", t1, null]);
    c.eq("the consumed one keeps its variable and answer time and is live", [by(ids.consumed)?.credentialEnvVar, by(ids.consumed)?.deliveredAt, by(ids.consumed)?.revokedAt], ["API_TOKEN", t2, null]);
    c.check("no delivery was made for a pending, provisioned or cancelled credential", [ids.pending, ids.provisioned, ids.cancelled].every((s) => !by(s)), JSON.stringify(list.map((d) => d.sourceQuestionId)));
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { blobs: db.prepare("SELECT source_question_id AS s, secret_blob AS b FROM delivered_credentials ORDER BY s").all().map((r) => [r.s, r.b]), cols: columnsOf(db, "delivered_credentials"), qcols: columnsOf(db, "questions"), notified: columnsOf(db, "delivered_credentials").includes("undeliverable_notified_at") ? db.prepare("SELECT undeliverable_notified_at AS n FROM delivered_credentials").all().map((r) => r.n) : "column missing" }; } finally { db.close(); } };
    const s1 = stored();
    c.eq("the sealed bytes were copied exactly", s1.blobs, [[ids.answered, "v1:aa:bb:cc"], [ids.consumed, "v1:dd:ee:ff"]].sort());
    c.eq("undeliverable_notified_at was added back and reads null on both", [s1.cols.filter((n) => n === "undeliverable_notified_at").length, s1.notified], [1, [null, null]]);

    await reboot(c, mgr, (db) => { db.prepare("DELETE FROM questions WHERE id = ?").run(ids.provisioned); dropColumns(db, "questions", ["provision_target", "provision_connection_id", "provision_binding_state"]); });
    c.eq("the provisioning columns were added back on the Requests table", ["provision_target", "provision_connection_id", "provision_binding_state"].map((n) => stored().qcols.filter((x) => x === n).length), [1, 1, 1]);
    const legacy = await Q(c, ids.answered);
    c.eq("a credential Request from before the provisioning columns reads null target and connection and the none binding state", [legacy.provisionTarget, legacy.provisionConnectionId, legacy.provisionBindingState, (await Q(c, ids.decision)).provisionBindingState], [null, null, "none", "none"]);
    c.eq("its own fields survive untouched", [legacy.credentialEnvVar, legacy.state, legacy.type], ["DB_PASSWORD", "answered", "credential"]);
    const pulled = (await mgr.orch.call("question_pull", {})).data.questions.find((x) => x.questionId === ids.answered);
    c.check("the answered credential still pulls as a credential with the non-provisioning defaults", pulled?.type === "credential" && !pulled.provisionTarget, JSON.stringify(pulled));
    c.eq("and the pull consumed it", (await Q(c, ids.answered)).state, "consumed");
    c.eq("the legacy decision can still be answered", (await c.api.post(`/api/questions/${ids.decision}/answer`, { note: "ok" })).status, 200);

    await reboot(c, mgr, () => {});
    c.eq("a further boot backfills nothing more and duplicates nothing", (await deliveries(c, mgr.p.id)).map((d) => d.sourceQuestionId).sort(), [ids.answered, ids.consumed].sort());
    c.eq("and the stored deliveries are unchanged", stored().blobs, s1.blobs);
  }),
];
