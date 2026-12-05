// B1 DB round 1: the Requests table opened in place after a release that predates its newer columns (TS tests questions-legacy-boot, questions-type-migration, question-read-at-migration,
// question-acknowledged-until-migration, question-filed-by-session-id-migration, question-fulfillment-target-migration). Pre-migration shape = the daemon's own schema minus the migrated columns.
import { columnsOf, dropColumns, openRead, rebootManager as reboot } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const Q = (c, id) => c.api.get(`/api/questions/${id}`).then((r) => r.json);
const ask = async (mgr, args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "b", ...args })).data;

export default [
  S("db-legacy-questions-table-created-at-boot", "a DB with no questions table gets one at boot with a working ask, answer and pull cycle", ["question_ask", "question_pull", "POST /api/questions/:id/answer", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    await reboot(c, mgr, (db) => { db.exec("DROP TABLE questions"); });
    c.eq("the old Requests are gone with the table", (await c.api.get("/api/questions")).json.filter((q) => q.sessionId === mgr.sess.id), []);
    const q = (await ask(mgr, { options: ["yes", "no"] })).questionId;
    c.eq("a Request filed on the recreated table reads pending", (await Q(c, q)).state, "pending");
    const ans = await c.api.post(`/api/questions/${q}/answer`, { chosenOption: "yes", note: "ok" });
    c.eq("answering flips it to answered", [ans.status, (await Q(c, q)).state], [200, "answered"]);
    const pulled = (await mgr.orch.call("question_pull", {})).data;
    c.eq("a pull returns it once, scoped to the asking session", pulled.questions.map((x) => [x.questionId, x.chosenOption, x.note]), [[q, "yes", "ok"]]);
    c.eq("and the pull consumed it", (await Q(c, q)).state, "consumed");
  }),

  S("db-legacy-questions-columns-migrate-in-place", "a questions table without read_at, acknowledged_until, type, filed_by_session_id or fulfillment_target opens in place: old rows keep their answers, new columns read null or the decision default, and the human writes and pulls work on them", ["POST /api/questions/mark-read", "POST /api/questions/:id/acknowledge", "POST /api/questions/:id/answer", "question_ask", "question_pull", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    const pending = (await ask(mgr, { body: "pure blocker, no options" })).questionId;
    const answered = (await ask(mgr, { options: ["yes", "no"] })).questionId;
    const perm = (await ask(mgr, { type: "permission", action: "force-push origin/main", scope: "standing" })).questionId;
    const ack = "2099-01-01T00:00:00.000Z";
    const esc = "2026-01-02T00:00:00.000Z";

    await reboot(c, mgr, (db) => {
      db.prepare("UPDATE questions SET acknowledged_until = ?, escalated_at = ? WHERE id = ?").run(ack, esc, pending);
      dropColumns(db, "questions", ["read_at"]);
    });
    const r0 = await Q(c, pending);
    c.eq("a never-read row reads readAt null and keeps its snooze, state and body", [r0.readAt, r0.acknowledgedUntil, r0.state, r0.body], [null, ack, "pending", "pure blocker, no options"]);
    const m1 = await c.api.post("/api/questions/mark-read", { ids: [pending] });
    c.eq("mark-read reports the id it updated", [m1.status, m1.json], [200, { updated: [pending] }]);
    const readAt1 = (await Q(c, pending)).readAt;
    c.check("the stamp is stored on a fresh read", typeof readAt1 === "string" && readAt1.length > 0, String(readAt1));
    c.eq("marking it again reports nothing updated", (await c.api.post("/api/questions/mark-read", { ids: [pending] })).json, { updated: [] });
    c.eq("and the first stamp is kept", (await Q(c, pending)).readAt, readAt1);
    c.eq("an unknown id and an empty list update nothing", [(await c.api.post("/api/questions/mark-read", { ids: ["no-such-id"] })).json, (await c.api.post("/api/questions/mark-read", { ids: [] })).json], [{ updated: [] }, { updated: [] }]);

    await reboot(c, mgr, (db) => { dropColumns(db, "questions", ["acknowledged_until"]); });
    const r1 = await Q(c, pending);
    c.eq("a never-snoozed row reads acknowledgedUntil null and keeps escalatedAt, state and body", [r1.acknowledgedUntil, r1.escalatedAt, r1.state, r1.body], [null, esc, "pending", "pure blocker, no options"]);
    const future = "2099-06-01T00:00:00.000Z";
    const snoozed = await c.api.post(`/api/questions/${pending}/acknowledge`, { until: future });
    c.eq("a snooze answers with the new date and leaves the Request pending and answerable", [snoozed.status, snoozed.json.acknowledgedUntil, snoozed.json.state], [200, future, "pending"]);
    c.eq("and it is stored", [(await Q(c, pending)).acknowledgedUntil, (await Q(c, pending)).state], [future, "pending"]);
    c.eq("null un-snoozes", [(await c.api.post(`/api/questions/${pending}/acknowledge`, { until: null })).json.acknowledgedUntil, (await Q(c, pending)).acknowledgedUntil], [null, null]);
    c.status("snoozing an unknown id", await c.api.post("/api/questions/no-such-id/acknowledge", { until: future }), 404);

    await reboot(c, mgr, (db) => {
      db.prepare("UPDATE questions SET state = 'answered', chosen_option = 'yes', note = 'go', answered_at = ? WHERE id = ?").run(esc, answered);
      dropColumns(db, "questions", ["type", "task_id", "permission_action", "permission_scope", "permission_expires_at", "decided_scope", "decided_expires_at", "answered_via", "credential_env_var", "secret_blob", "attachments_json", "last_surfaced_state", "last_surfaced_at"]);
    });
    const a1 = await Q(c, answered);
    const p1 = await Q(c, pending);
    c.eq("old rows backfill to the decision type with no task and no credential variable", [a1.type, p1.type, a1.taskId, a1.credentialEnvVar], ["decision", "decision", null, null]);
    c.eq("a row from before the attachments column reads an empty attachments array, never null, on the single read and the list", [a1.attachments, (await c.api.get("/api/questions")).json.find((x) => x.id === answered)?.attachments], [[], []]);
    const qcols = (() => { const db = openRead(c.daemon.loomHome); try { return columnsOf(db, "questions"); } finally { db.close(); } })();
    c.eq("the columns the step adds are back exactly once: the type group, the credential variable and sealed blob, and the attachments and last-surfaced columns", ["type", "task_id", "permission_action", "permission_scope", "permission_expires_at", "decided_scope", "decided_expires_at", "answered_via", "credential_env_var", "secret_blob", "attachments_json", "last_surfaced_state", "last_surfaced_at"].map((n) => qcols.filter((x) => x === n).length), Array(13).fill(1));
    const pulled = (await mgr.orch.call("question_pull", {})).data;
    const got = pulled.questions.find((x) => x.questionId === answered);
    c.check("a pull returns the answered legacy row, intact and typed decision", got?.type === "decision" && got?.chosenOption === "yes" && got?.note === "go", JSON.stringify(pulled).slice(0, 300));
    c.eq("and consumes it", (await Q(c, answered)).state, "consumed");
    const ans = await c.api.post(`/api/questions/${pending}/answer`, { note: "later" });
    c.eq("a pending legacy row can still be answered", [ans.status, (await Q(c, pending)).state], [200, "answered"]);
    c.eq("and pulls typed decision", (await mgr.orch.call("question_pull", {})).data.questions.map((x) => [x.questionId, x.type]), [[pending, "decision"]]);

    await reboot(c, mgr, (db) => { dropColumns(db, "questions", ["filed_by_session_id"]); });
    c.eq("a row filed before the column existed reads filedBySessionId null and keeps its session", [(await Q(c, answered)).filedBySessionId, (await Q(c, answered)).sessionId], [null, mgr.sess.id]);
    const fresh = (await ask(mgr, {})).questionId;
    c.eq("a new ask on the migrated DB records its filer", [(await Q(c, fresh)).filedBySessionId, (await Q(c, fresh)).sessionId], [mgr.sess.id, mgr.sess.id]);

    await reboot(c, mgr, (db) => {
      db.prepare("UPDATE questions SET type = 'permission', state = 'answered', chosen_option = 'authorize', decided_scope = 'standing', permission_action = 'force-push origin/main' WHERE id = ?").run(perm);
      dropColumns(db, "questions", ["fulfillment_target"]);
    });
    const f = (await mgr.orch.call("question_pull", {})).data.questions.find((x) => x.questionId === perm) ?? {};
    c.eq("a permission row from before the column reads fulfillmentTarget null and fulfillment unknown, never not_yet_done", [(await Q(c, perm)).fulfillmentTarget, f.fulfillment?.state, f.fulfillment?.detail], [null, "unknown", null]);
    const kept = await Q(c, perm);
    c.eq("its answer survives untouched", [kept.decidedScope, kept.chosenOption, kept.permissionAction, kept.state], ["standing", "authorize", "force-push origin/main", "consumed"]);
  }),
];
