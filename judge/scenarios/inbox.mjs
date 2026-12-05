// The Requests inbox: a manager asks over MCP, the human answers/dismisses/snoozes over REST, the manager pulls the answer back.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const ask = async (mgr, args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "judge body", ...args })).data;
const question = async (c, id) => (await c.api.get(`/api/questions/${id}`)).json;

export default [
  S("requests-decision-ask-answer-pull", "a decision ask is listed, the human's answer is validated against the offered options, and the manager's pull returns it once", ["question_ask", "question_pull", "requests_list", "GET /api/questions", "GET /api/questions/:id", "POST /api/questions/:id/answer"], async (c) => {
    const mgr = await c.manager();
    const made = await ask(mgr, { type: "decision", options: ["alpha", "beta"], recommendation: "alpha" });
    c.check("question_ask returns a question id", typeof made?.questionId === "string", JSON.stringify(made));
    const id = made.questionId;
    const row = await question(c, id);
    c.eq("the new request is pending and carries its options", [row.state, row.type, row.options, row.title], ["pending", "decision", ["alpha", "beta"], "judge ask"]);
    c.check("the open list includes it", (await c.api.get("/api/questions")).json.some((q) => q.id === id));
    c.status("an unknown request is a 404", await c.api.get(`/api/questions/${UNKNOWN}`), 404);

    c.status("answer of an unknown request", await c.api.post(`/api/questions/${UNKNOWN}/answer`, { note: "x" }), 404);
    const notOffered = await c.api.post(`/api/questions/${id}/answer`, { chosenOption: "gamma" });
    c.status("an option that was not offered", notOffered, 400);
    c.eq("names the offered options", notOffered.json, { error: "chosenOption must be one of: alpha, beta" });
    const empty = await c.api.post(`/api/questions/${id}/answer`, {});
    c.status("an empty answer", empty, 400);
    c.eq("says an answer is required", empty.json, { error: "an answer is required — pick an option or type a note" });
    c.eq("refused answers left it pending", (await question(c, id)).state, "pending");
    c.eq("requests_list shows it pending with no answer yet", (await mgr.orch.call("requests_list", { state: "pending" })).data.items.filter((i) => i.id === id).map((i) => [i.state, i.chosenOption ?? null]), [["pending", null]]);
    const pullEarly = (await mgr.orch.call("question_pull", {})).data;
    c.eq("a pending request is not pulled", pullEarly.questions.length, 0);

    const answered = await c.api.post(`/api/questions/${id}/answer`, { chosenOption: "beta", note: "because" });
    c.status("answer", answered, 200);
    c.eq("the row is answered with the choice and note", [answered.json.state, answered.json.chosenOption, answered.json.note], ["answered", "beta", "because"]);
    const again = await c.api.post(`/api/questions/${id}/answer`, { chosenOption: "alpha" });
    c.status("answering twice", again, 400);
    c.eq("says it is already answered", again.json, { error: "question is already answered, not pending" });

    const pulled = (await mgr.orch.call("question_pull", {})).data;
    c.eq("the pull returns the answer with nothing left over", [pulled.questions.map((q) => [q.questionId, q.chosenOption, q.note]), pulled.remaining], [[[id, "beta", "because"]], 0]);
    c.eq("a second pull is empty: the first consumed it", (await mgr.orch.call("question_pull", {})).data.questions.length, 0);
    c.eq("the row is now consumed", (await question(c, id)).state, "consumed");
    c.check("a consumed request leaves the default open list", !(await c.api.get("/api/questions")).json.some((q) => q.id === id));
    c.check("includeConsumed brings it back", (await c.api.get("/api/questions?includeConsumed=true")).json.some((q) => q.id === id));
    const listed = (await mgr.orch.call("requests_list", { includeConsumed: true, mine: true })).data;
    c.eq("requests_list with includeConsumed shows it consumed with the choice", listed.items.filter((i) => i.id === id).map((i) => [i.state, i.chosenOption]), [["consumed", "beta"]]);
  }),

  S("requests-input-and-note-only-answers", "an input ask takes a free-text note, a decision with options also accepts a note alone, and an option on an option-less ask is refused", ["question_ask", "question_pull", "POST /api/questions/:id/answer"], async (c) => {
    const mgr = await c.manager();
    const input = (await ask(mgr, { type: "input" })).questionId;
    const noOpt = await c.api.post(`/api/questions/${input}/answer`, { chosenOption: "x", note: "n" });
    c.status("an option on an ask that offers none", noOpt, 400);
    c.eq("says so", noOpt.json, { error: "this question has no options — chosenOption must be null (answer via note)" });
    c.status("a whitespace-only note is empty", await c.api.post(`/api/questions/${input}/answer`, { note: "   " }), 400);
    c.status("a note answers an input ask", await c.api.post(`/api/questions/${input}/answer`, { note: "the free text" }), 200);
    const decision = (await ask(mgr, { type: "decision", options: ["a", "b"] })).questionId;
    const noteOnly = await c.api.post(`/api/questions/${decision}/answer`, { note: "neither, do c" });
    c.status("a decision with options accepts a note alone", noteOnly, 200);
    c.eq("with no chosen option", [noteOnly.json.chosenOption, noteOnly.json.note], [null, "neither, do c"]);
    const pulled = (await mgr.orch.call("question_pull", {})).data.questions;
    c.eq("both come back in one pull, the note-only one with a null choice", pulled.map((q) => [q.questionId, q.chosenOption, q.note]).sort((a, b) => a[0].localeCompare(b[0])), [[input, null, "the free text"], [decision, null, "neither, do c"]].sort((a, b) => a[0].localeCompare(b[0])));
  }),

  S("requests-permission-and-credential-answers", "a permission answer is validated and records scope and expiry, and a credential answer is acknowledged without ever echoing the secret", ["question_ask", "question_pull", "POST /api/questions/:id/answer"], async (c) => {
    const mgr = await c.manager();
    const perm = (await ask(mgr, { type: "permission", action: "push the branch" })).questionId;
    const bad = await c.api.post(`/api/questions/${perm}/answer`, { decision: "maybe" });
    c.status("an unknown decision", bad, 400);
    c.eq("lists the allowed decisions", bad.json, { error: "decision must be one of: authorize, deny" });
    c.status("an unknown scope", await c.api.post(`/api/questions/${perm}/answer`, { decision: "authorize", scope: "forever" }), 400);
    c.status("an unparseable expiry", await c.api.post(`/api/questions/${perm}/answer`, { decision: "authorize", expiresAt: "not a date" }), 400);
    const expiresAt = new Date(Date.now() + 86400000).toISOString();
    const ok = await c.api.post(`/api/questions/${perm}/answer`, { decision: "authorize", scope: "standing", expiresAt, note: "ok" });
    c.status("authorize standing", ok, 200);
    c.eq("the human's decided grant is stored", [ok.json.chosenOption, ok.json.decidedScope, ok.json.decidedExpiresAt], ["authorize", "standing", expiresAt]);

    const denied = (await ask(mgr, { type: "permission", action: "delete the repo" })).questionId;
    const no = await c.api.post(`/api/questions/${denied}/answer`, { decision: "deny", scope: "standing", expiresAt });
    c.status("deny", no, 200);
    c.eq("a denial grants nothing: no scope, no expiry", [no.json.decidedScope, no.json.decidedExpiresAt], [null, null]);

    const cred = (await ask(mgr, { type: "credential", envVar: "JUDGE_TOKEN" })).questionId;
    c.status("a credential answer needs a secret", await c.api.post(`/api/questions/${cred}/answer`, {}), 400);
    const secret = "judge-secret-value-12345";
    const given = await c.api.post(`/api/questions/${cred}/answer`, { secret });
    c.status("credential answer", given, 200);
    c.check("the answer response never echoes the secret", !given.text.includes(secret), given.text);
    c.check("nor does the request read back with it", !(await c.api.get(`/api/questions/${cred}`)).text.includes(secret));

    const pulled = (await mgr.orch.call("question_pull", {})).data.questions;
    const byId = Object.fromEntries(pulled.map((q) => [q.questionId, q]));
    c.eq("the permission pull reports approval, scope and expiry", [byId[perm]?.approved, byId[perm]?.scope, byId[perm]?.expiresAt, byId[perm]?.lapsed], [true, "standing", expiresAt, false]);
    c.eq("the denial pulls as not approved", byId[denied]?.approved, false);
    c.check("the credential pull carries an ack and no secret", byId[cred]?.ack !== undefined && !JSON.stringify(pulled).includes(secret), JSON.stringify(byId[cred]));
  }),

  S("requests-question-resolve-uses-the-owners-words", "question_resolve records the owner's own latest message as the answer, refuses without one, and never for an option that was not offered; clear-ssh-approval refuses a non-ssh request", ["question_resolve", "POST /api/questions/:id/clear-ssh-approval", "POST /api/sessions/:id/input"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id).catch(() => {});
    const q = (await ask(mgr, { type: "decision", options: ["yes", "no"] })).questionId;
    const none = (await mgr.orch.call("question_resolve", { questionId: q, chosenOption: "yes" })).data;
    c.check("with no owner message yet there is nothing to attest", !!none.error, JSON.stringify(none));
    c.eq("and the request is still pending", (await question(c, q)).state, "pending");
    const owner = "owner says go ahead";
    await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: owner });
    await waitFor(() => c.promptsOf(mgr.sess.id).some((t) => t.includes(owner)), { what: "owner turn reached the manager" });
    const bad = (await mgr.orch.call("question_resolve", { questionId: q, chosenOption: "maybe" })).data;
    c.check("an option that was not offered is refused", !!bad.error, JSON.stringify(bad));
    const done = (await mgr.orch.call("question_resolve", { questionId: q, chosenOption: "yes" })).data;
    c.eq("resolved with the owner's exact words", [done.resolved, done.questionId, done.chosenOption, done.note], [true, q, "yes", owner]);
    const row = await question(c, q);
    c.eq("the row is answered with that text", [row.state, row.chosenOption, row.note], ["answered", "yes", owner]);
    c.check("resolving it again is refused", !!(await mgr.orch.call("question_resolve", { questionId: q, chosenOption: "no" })).data.error);

    const perm = (await ask(mgr, { type: "permission", action: "do a thing" })).questionId;
    c.eq("clear-ssh-approval refuses a request that is not an ssh approval", [(await c.api.post(`/api/questions/${perm}/clear-ssh-approval`, {})).status, (await c.api.post(`/api/questions/${perm}/clear-ssh-approval`, {})).json], [400, { error: "not an ssh command approval" }]);
    c.status("and an unknown request", await c.api.post(`/api/questions/${UNKNOWN}/clear-ssh-approval`, {}), 404);
  }),

  S("requests-cancel-amend-and-dismiss", "a manager amends then cancels its own pending ask, the human dismisses another, and neither can clobber an answer", ["question_amend", "question_cancel", "POST /api/questions/:id/dismiss", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    const a = (await ask(mgr, { type: "decision", options: ["x", "y"] })).questionId;
    const amended = (await mgr.orch.call("question_amend", { questionId: a, title: "amended title", options: ["x", "y", "z"] })).data;
    c.eq("amend answers", [amended.amended, amended.questionId], [true, a]);
    const row = await question(c, a);
    c.eq("the same row carries the amendment", [row.id, row.title, row.options, row.state], [a, "amended title", ["x", "y", "z"], "pending"]);
    c.check("amend with nothing to change is an error", !!(await mgr.orch.call("question_amend", { questionId: a })).data.error);
    c.check("amend of an unknown id is an error", !!(await mgr.orch.call("question_amend", { questionId: UNKNOWN, title: "t" })).data.error);
    const cancelled = (await mgr.orch.call("question_cancel", { questionId: a, reason: "moot" })).data;
    c.eq("cancel answers", [cancelled.cancelled, cancelled.questionId], [true, a]);
    const cancelledRow = await question(c, a);
    c.eq("the row is cancelled with the reason, by the agent", [cancelledRow.state, cancelledRow.cancelledReason, cancelledRow.cancelledBy], ["cancelled", "moot", "agent"]);
    c.check("cancelling twice is refused", !!(await mgr.orch.call("question_cancel", { questionId: a })).data.error);
    c.check("an amend of a cancelled ask is refused", !!(await mgr.orch.call("question_amend", { questionId: a, title: "late" })).data.error);
    c.status("answering a cancelled ask", await c.api.post(`/api/questions/${a}/answer`, { note: "late" }), 400);

    const b = (await ask(mgr, { type: "input" })).questionId;
    const dismissed = await c.api.post(`/api/questions/${b}/dismiss`, { reason: "superseded" });
    c.status("dismiss", dismissed, 200);
    c.eq("the human's dismissal is a cancelled row", dismissed.json.state, "cancelled");
    c.status("dismissing twice conflicts", await c.api.post(`/api/questions/${b}/dismiss`, {}), 409);
    c.status("dismissing an unknown request", await c.api.post(`/api/questions/${UNKNOWN}/dismiss`, {}), 404);

    const d = (await ask(mgr, { type: "input" })).questionId;
    await c.api.post(`/api/questions/${d}/answer`, { note: "answered" });
    c.status("a human dismiss never discards an answer", await c.api.post(`/api/questions/${d}/dismiss`, {}), 409);
    c.check("nor does the manager's cancel", !!(await mgr.orch.call("question_cancel", { questionId: d })).data.error);
    c.eq("the answer survives both", (await question(c, d)).state, "answered");
  }),

  S("requests-acknowledge-read-and-notices", "a pending request can be snoozed and un-snoozed, marked read in a batch, and a notice is terminal until the human dismisses it", ["POST /api/questions/:id/acknowledge", "POST /api/questions/mark-read", "POST /api/questions/dismiss-notices", "question_ask", "requests_list"], async (c) => {
    const mgr = await c.manager();
    const q = (await ask(mgr, { type: "input" })).questionId;
    c.status("acknowledge needs an until", await c.api.post(`/api/questions/${q}/acknowledge`, {}), 400);
    c.status("acknowledge with a bad until", await c.api.post(`/api/questions/${q}/acknowledge`, { until: "soon" }), 400);
    c.status("acknowledge of an unknown request", await c.api.post(`/api/questions/${UNKNOWN}/acknowledge`, { until: null }), 404);
    const until = new Date(Date.now() + 3600000).toISOString();
    const snoozed = await c.api.post(`/api/questions/${q}/acknowledge`, { until });
    c.status("snooze", snoozed, 200);
    c.eq("it stays pending with the snooze stamped", [snoozed.json.state, snoozed.json.acknowledgedUntil], ["pending", until]);
    const woken = await c.api.post(`/api/questions/${q}/acknowledge`, { until: null });
    c.eq("a null until un-snoozes", [woken.json.state, woken.json.acknowledgedUntil], ["pending", null]);

    c.status("mark-read needs an id array", await c.api.post("/api/questions/mark-read", { ids: "x" }), 400);
    c.status("mark-read rejects a non-string id", await c.api.post("/api/questions/mark-read", { ids: [1] }), 400);
    const read = await c.api.post("/api/questions/mark-read", { ids: [q, UNKNOWN] });
    c.status("mark-read", read, 200);
    c.eq("it names only the rows that exist", read.json, { updated: [q] });
    c.eq("the request still pending after being read", (await question(c, q)).state, "pending");

    const note = (await ask(mgr, { type: "notice", title: "fyi", body: "just so you know" }));
    c.check("a notice is filed", typeof note?.questionId === "string", JSON.stringify(note));
    const nrow = await question(c, note.questionId);
    c.eq("a notice lands in its own terminal state", nrow.state, "notice");
    c.eq("a notice is never pulled", (await mgr.orch.call("question_pull", {})).data.questions.length, 0);
    c.check("it shows in the notice filter", (await mgr.orch.call("requests_list", { state: "notice" })).data.items.some((i) => i.id === note.questionId));
    c.status("dismiss-notices needs an id array", await c.api.post("/api/questions/dismiss-notices", {}), 400);
    c.eq("dismiss-notices names only the notice", (await c.api.post("/api/questions/dismiss-notices", { ids: [note.questionId, q] })).json, { updated: [note.questionId] });
    c.eq("a pending request is not a notice and is left alone", (await question(c, q)).state, "pending");
    c.check("the dismissed notice drops out of the default list", !(await mgr.orch.call("requests_list", {})).data.items.some((i) => i.id === note.questionId));
  }),

  S("requests-attachments-serve-and-track-opens", "a file attached to an ask is served with a sandbox policy, HEAD answers headers only, ids are shape-checked, and the first open is stamped once", ["question_ask", "GET /api/questions/:id/attachments/:attachmentId", "HEAD /api/questions/:id/attachments/:attachmentId", "POST /api/questions/:id/attachments/:attachmentId/opened"], async (c) => {
    const p = await c.project();
    const mgr = await c.manager(p);
    const html = path.join(p.repoPath, "mock.html");
    const png = path.join(p.repoPath, "note.txt");
    fs.writeFileSync(html, "<h1>judge mock</h1>\n");
    fs.writeFileSync(png, "plain text attachment\n");
    const outside = await ask(mgr, { type: "input", attachments: [{ path: path.join(c.daemon.loomHome, "gateway-loopback.key") }] });
    c.check("a path under the data dir is refused and nothing is filed", !!outside?.error && !outside.questionId, JSON.stringify(outside));
    const relative = await ask(mgr, { type: "input", attachments: [{ path: "mock.html" }] });
    c.check("a relative path is refused", !!relative?.error && !relative.questionId, JSON.stringify(relative));
    const missing = await ask(mgr, { type: "input", attachments: [{ path: path.join(p.repoPath, "absent.txt") }] });
    c.check("a missing file is refused", !!missing?.error && !missing.questionId, JSON.stringify(missing));
    const made = await ask(mgr, { type: "input", attachments: [{ path: html, label: "the mock" }, { path: png }] });
    c.check("an attached ask is filed", typeof made?.questionId === "string", JSON.stringify(made));
    const row = await question(c, made.questionId);
    c.eq("the row lists both attachments with label and kind", row.attachments?.map((a) => [a.label, a.kind]), [["the mock", "html"], ["note.txt", "text"]]);
    const [a0, a1] = row.attachments.map((a) => a.id);
    const url = (aid) => `/api/questions/${made.questionId}/attachments/${aid}`;

    const got = await c.api.get(url(a0));
    c.status("GET serves the html", got, 200);
    c.eq("with the bytes", got.text, "<h1>judge mock</h1>\n");
    c.eq("a sandbox policy that lets scripts run but not connect out", got.headers.get("content-security-policy"), "sandbox allow-scripts; form-action 'none'; connect-src 'none'");
    c.eq("nosniff and no referrer", [got.headers.get("x-content-type-options"), got.headers.get("referrer-policy")], ["nosniff", "no-referrer"]);
    const txt = await c.api.get(url(a1));
    c.eq("a text attachment is served under the strict policy as a download", [txt.status, txt.headers.get("content-security-policy"), /^attachment/.test(txt.headers.get("content-disposition") ?? "")], [200, "sandbox; default-src 'none'", true]);
    const head = await c.api.req("HEAD", url(a0));
    c.eq("HEAD answers the same headers with no body", [head.status, head.text, head.headers.get("content-length")], [200, "", String("<h1>judge mock</h1>\n".length)]);
    c.status("an unknown attachment", await c.api.get(url("99")), 404);
    c.status("a malformed attachment id", await c.api.get(url("not-a-number")), 400);
    c.status("a malformed question id", await c.api.get("/api/questions/not-a-uuid/attachments/0"), 400);

    c.status("opened on a malformed id", await c.api.post("/api/questions/not-a-uuid/attachments/0/opened", {}), 400);
    c.status("opened on an unknown attachment", await c.api.post(`${url("99")}/opened`, {}), 404);
    const first = await c.api.post(`${url(a0)}/opened`, {});
    c.status("first open", first, 200);
    c.check("it stamps openedAt", typeof first.json.openedAt === "string" && first.json.id === a0, first.text);
    const second = await c.api.post(`${url(a0)}/opened`, {});
    c.eq("a repeat open keeps the first stamp", second.json.openedAt, first.json.openedAt);
    c.eq("the other attachment is still unopened", ((await question(c, made.questionId)).attachments.find((a) => a.id === a1)).openedAt ?? null, null);
  }),
];
