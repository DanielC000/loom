// B1 strengthening: Requests amend and typed-object rules (TS tests question-amend, requests-typed-object).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const err = (d) => (typeof d === "string" ? d : d?.error ?? "");
const ask = async (mgr, args) => (await mgr.orch.call("question_ask", { title: "judge ask", body: "original body", ...args })).data;
const question = async (c, id) => (await c.api.get(`/api/questions/${id}`)).json;

export default [
  S("requests-amend-ownership-state-lineage-and-event", "an amend keeps untouched fields, clears options with an empty list, is refused for another agent, a cancelled, answered or non-decision ask without touching the answer, and files a question_amended event with the new title", ["question_amend", "GET /api/questions/:id"], async (c) => {
    const mgr = await c.manager();
    const other = { orch: c.mcp(await c.session((await c.agent(mgr.p.id, "mgr2")).id, "manager"), "loom-orchestration") };
    await other.orch.init();
    const a = (await ask(mgr, { type: "decision", options: ["yes", "no"] })).questionId;
    const t1 = (await mgr.orch.call("question_amend", { questionId: a, title: "Corrected title" })).data;
    c.eq("a title-only amend answers amended", t1.amended, true);
    const r1 = await question(c, a);
    c.eq("it keeps body and options", [r1.title, r1.body, r1.options], ["Corrected title", "original body", ["yes", "no"]]);
    await mgr.orch.call("question_amend", { questionId: a, options: [] });
    const r2 = await question(c, a);
    c.eq("an empty options list clears them to null and the earlier amend survives", [r2.options, r2.title, r2.body], [null, "Corrected title", "original body"]);

    const foreign = (await other.orch.call("question_amend", { questionId: a, title: "hijack" })).data;
    c.check("another agent cannot amend it and is told the ask is not its lineage's", /own agent lineage/.test(foreign.error ?? "") && !foreign.amended, JSON.stringify(foreign));
    c.eq("and the title is untouched", (await question(c, a)).title, "Corrected title");

    const noteOnly = (await ask(mgr, { type: "input" })).questionId;
    const badOptions = (await mgr.orch.call("question_amend", { questionId: noteOnly, options: ["a", "b"] })).data;
    c.check("options on a non-decision ask are refused naming decision", typeof badOptions.error === "string" && /decision/.test(badOptions.error), JSON.stringify(badOptions));
    c.eq("and the ask is untouched", (await question(c, noteOnly)).options ?? null, null);

    const answered = (await ask(mgr, { type: "decision", options: ["go", "stop"], title: "Racing the human's answer" })).questionId;
    c.status("the human answers", await c.api.post(`/api/questions/${answered}/answer`, { chosenOption: "go", note: "the human's real decision" }), 200);
    const raced = (await mgr.orch.call("question_amend", { questionId: answered, title: "too late" })).data;
    c.check("amending after an answer fails and tells the caller to pull it", typeof raced.error === "string" && !raced.amended && raced.error.includes("question_pull"), JSON.stringify(raced));
    const after = await question(c, answered);
    c.eq("the answer is untouched and the title was never rewritten", [after.state, after.note, after.title], ["answered", "the human's real decision", "Racing the human's answer"]);

    const cancelled = (await ask(mgr, { type: "input" })).questionId;
    await mgr.orch.call("question_cancel", { questionId: cancelled, reason: "moot" });
    c.check("amending a cancelled ask is refused", typeof (await mgr.orch.call("question_amend", { questionId: cancelled, title: "late" })).data.error === "string");
    c.check("amending an unknown id is refused", typeof (await mgr.orch.call("question_amend", { questionId: UNKNOWN, title: "x" })).data.error === "string");

    const ev = (await c.api.get("/api/orchestration/events?kinds=question_amended")).json.filter((e) => e.detail?.questionId === a || e.detail?.title === "Corrected title");
    c.check("a question_amended event was recorded with the post-amend title", ev.length >= 1 && ev.some((e) => e.detail.title === "Corrected title"), JSON.stringify(ev).slice(0, 300));
  }),

  S("requests-typed-ask-and-pull-contract", "an ask defaults to a decision, an input ask drops options, a permission ask stores its payload and needs an action, a pull reports lapsed expiries and fulfilment states, and a credential pull is an ack naming its env var", ["question_ask", "question_pull", "requests_list"], async (c) => {
    const mgr = await c.manager();
    const pulled = async () => Object.fromEntries((await mgr.orch.call("question_pull", {})).data.questions.map((q) => [q.questionId, q]));
    const dec = (await mgr.orch.call("question_ask", { title: "default type", body: "b", options: ["yes", "no"] })).data.questionId;
    c.eq("no type defaults to decision", (await question(c, dec)).type, "decision");
    c.status("answered", await c.api.post(`/api/questions/${dec}/answer`, { chosenOption: "yes" }), 200);
    const inp = (await mgr.orch.call("question_ask", { title: "when", body: "b", type: "input", options: ["a", "b"] })).data.questionId;
    c.eq("an input ask never keeps options", (await question(c, inp)).options ?? null, null);
    c.status("answered with a note", await c.api.post(`/api/questions/${inp}/answer`, { note: "Saturday 2am UTC" }), 200);
    const p1 = await pulled();
    c.eq("the decision pulls with type, option and a null note", [p1[dec]?.type, p1[dec]?.chosenOption, p1[dec]?.note], ["decision", "yes", null]);
    c.eq("the input pulls note-only", [p1[inp]?.type, p1[inp]?.chosenOption, p1[inp]?.note], ["input", null, "Saturday 2am UTC"]);

    c.check("a permission ask without an action is refused", typeof (await mgr.orch.call("question_ask", { title: "p", body: "b", type: "permission" })).data.error === "string");
    const future = new Date(Date.now() + 86400000).toISOString();
    const askPerm = async (extra) => (await mgr.orch.call("question_ask", { title: "perm", body: "b", type: "permission", action: "force-push origin/main", ...extra })).data.questionId;
    const perm = await askPerm({ scope: "once", expiresAt: "2026-08-01T00:00:00.000Z" });
    const asked = await question(c, perm);
    c.eq("the ask-time payload is stored and no decided grant yet", [asked.permissionAction, asked.permissionScopeHint, asked.permissionExpiresAt, asked.decidedScope, asked.decidedExpiresAt], ["force-push origin/main", "once", "2026-08-01T00:00:00.000Z", null, null]);
    c.status("authorised standing with a future expiry", await c.api.post(`/api/questions/${perm}/answer`, { decision: "authorize", scope: "standing", expiresAt: future, note: "go ahead" }), 200);
    const past = await askPerm({});
    c.status("authorised standing with an expiry already past", await c.api.post(`/api/questions/${past}/answer`, { decision: "authorize", scope: "standing", expiresAt: "2020-01-01T00:00:00.000Z" }), 200);
    const denied = await askPerm({});
    c.status("denied", await c.api.post(`/api/questions/${denied}/answer`, { decision: "deny", scope: "standing", expiresAt: future }), 200);
    const p2 = await pulled();
    c.eq("a future expiry pulls approved, standing and not lapsed", [p2[perm]?.approved, p2[perm]?.scope, p2[perm]?.expiresAt, p2[perm]?.lapsed, p2[perm]?.note], [true, "standing", future, false, "go ahead"]);
    c.eq("a past expiry is flagged lapsed and still approved", [p2[past]?.approved, p2[past]?.lapsed], [true, true]);
    c.eq("a denial carries no grant", [p2[denied]?.approved, p2[denied]?.scope, p2[denied]?.expiresAt, p2[denied]?.lapsed], [false, null, null, false]);
    c.eq("a permission with no declared target reports fulfilment unknown", [p2[perm]?.fulfillment?.state, p2[perm]?.fulfillment?.detail], ["unknown", null]);

    const prof = (await c.api.post("/api/profiles", { name: c.uniq("fulfil"), role: "worker", description: "fulfilment probe" })).json;
    c.onDone(() => c.api.del(`/api/profiles/${prof.id}`));
    const fulfil = async (target, label) => {
      const id = await askPerm({ fulfillmentTarget: target });
      c.status(`${label}: authorised`, await c.api.post(`/api/questions/${id}/answer`, { decision: "authorize", scope: "once" }), 200);
      return id;
    };
    const fUnset = await fulfil({ profileId: prof.id, key: "vaultWrite" }, "vaultWrite target");
    const fFalse = await fulfil({ profileId: prof.id, key: "vaultWrite", expectedValue: false }, "expectedValue false target");
    const fBogus = await fulfil({ profileId: prof.id, key: "nonexistentField" }, "bogus field target");
    const p4 = await pulled();
    c.eq("a declared target not yet set reads not_yet_done", p4[fUnset]?.fulfillment?.state, "not_yet_done");
    c.eq("expectedValue false is fulfilled by the default-false live value", p4[fFalse]?.fulfillment?.state, "fulfilled");
    c.eq("a field the profile does not have reads unwritable", p4[fBogus]?.fulfillment?.state, "unwritable");
    c.status("a human sets vaultWrite on the live profile", await c.api.put(`/api/profiles/${prof.id}`, { vaultWrite: true }), 200);
    const fDone = await fulfil({ profileId: prof.id, key: "vaultWrite" }, "vaultWrite target after the write");
    c.eq("an ask whose target now matches the live profile reads fulfilled", (await pulled())[fDone]?.fulfillment?.state, "fulfilled");

    const cred = (await mgr.orch.call("question_ask", { title: "key", body: "b", type: "credential", envVar: "STRIPE_API_KEY" })).data.questionId;
    const generic = await c.api.post(`/api/questions/${cred}/answer`, { note: "just a note" });
    c.check("a generic answer to a credential ask is refused", generic.status === 400, `${generic.status} ${generic.text.slice(0, 200)}`);
    c.eq("and the credential ask stays pending", (await question(c, cred)).state, "pending");
    const secret = "sk_judge_secret_98765";
    c.status("a credential answer", await c.api.post(`/api/questions/${cred}/answer`, { secret }), 200);
    const p3 = await pulled();
    c.check("the credential pull is an ack naming the env var and carrying no secret", p3[cred]?.type === "credential" && typeof p3[cred].ack === "string" && p3[cred].ack.includes("STRIPE_API_KEY") && !JSON.stringify(p3[cred]).includes(secret), JSON.stringify(p3[cred]));
    const listed = await c.api.get("/api/questions");
    c.check("the secret appears in no inbox endpoint", ![listed.text, JSON.stringify((await question(c, cred))), (await c.api.get("/api/questions?state=all")).text].some((t) => t.includes(secret)), "secret leaked");
  }),

  S("requests-stale-flag-follows-the-routing-session", "a pending ask whose routing session is live reads stale:false, once that session exits it reads stale:true, and an answered ask is never stale", ["GET /api/questions", "requests_list"], async (c) => {
    const mgr = await c.manager();
    const pending = (await ask(mgr, { type: "input", title: "stays pending" })).questionId;
    const answered = (await ask(mgr, { type: "input", title: "gets answered" })).questionId;
    c.status("one ask is answered", await c.api.post(`/api/questions/${answered}/answer`, { note: "done" }), 200);
    const watcher = c.mcp(await c.session((await c.agent(mgr.p.id, "watcher")).id, "manager"), "loom-orchestration");
    await watcher.init();
    const flag = async (id) => (await watcher.call("requests_list", { state: "pending" })).data.items.find((i) => i.id === id)?.stale;
    c.eq("with the manager live a pending ask is not stale", await flag(pending), false);
    c.status("the routing manager session is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: "manager stopped" });
    c.eq("once the routing session exited the pending ask is stale", await flag(pending), true);
    const ans = (await watcher.call("requests_list", { state: "answered" })).data.items.find((i) => i.id === answered);
    c.eq("the answered ask is listed and is not stale though its routing session is gone", [!!ans, ans?.stale], [true, false]);
  }),
];
