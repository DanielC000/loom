// The companion (assistant-role chat bridge) REST surface and its in-app WebSocket. A companion is made with POST
// /api/companion/provision; every config here is `enabled:false` or tokenless so nothing dials a chat network.
import { waitFor, wsCollect, wsProtocols } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const NOT_COMPANION = { error: "not a companion (assistant-role) session" };
const FAKE_TOKEN = "123456:judge-fake-token-ABCD";

const provision = async (c, name = c.uniq("comp")) => {
  const r = await c.api.post("/api/companion/provision", { name });
  if (r.status !== 201) throw new Error(`provision failed ${r.status}: ${r.text}`);
  return r.json;
};

export default [
  S("companion-provision-config-and-status", "provisioning makes a companion with an in-app route, config reads mask the token, edits validate and keep the stored token, status lists it, and deleting the config retires the session", ["POST /api/companion/provision", "POST /api/companion/config", "PUT /api/companion/config/:sessionId", "DELETE /api/companion/config/:sessionId", "GET /api/companion/config/:sessionId", "GET /api/companion/status/:sessionId"], async (c) => {
    c.eq("a non-string name is refused", (await c.api.post("/api/companion/provision", { name: 5 })).json, { error: "name must be a string of at most 200 characters" });
    c.eq("an unknown agent is refused", (await c.api.post("/api/companion/provision", { agentId: UNKNOWN })).json, { error: "agent not found" });
    const made = await provision(c, "judge-companion");
    c.eq("a provisioned companion is configured without a token on the in-app channel", [made.configured, made.tokenConfigured, made.provisioned, made.channel, made.name], [true, false, true, "in-app", "judge-companion"]);
    const sid = made.sessionId;

    const cfg = await c.api.get(`/api/companion/config/${sid}`);
    c.status("config read", cfg, 200);
    c.eq("it is the same masked config", [cfg.json.sessionId, cfg.json.tokenConfigured, cfg.json.autoRecycleOnExhaustion], [sid, false, false]);
    c.check("the session is listed in the status list", (await c.api.get("/api/companion/status")).json.some((x) => x.sessionId === sid));
    c.eq("config list holds it too", (await c.api.get("/api/companion/config")).json.some((x) => x.sessionId === sid), true);

    c.eq("a config post needs a sessionId", (await c.api.post("/api/companion/config", {})).json, { error: "sessionId must be a non-empty string" });
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    c.eq("a config for a session that is not a companion is refused", (await c.api.post("/api/companion/config", { sessionId: plain.id, botToken: FAKE_TOKEN, allowedChatId: "1" })).json, NOT_COMPANION);
    const set = await c.api.post("/api/companion/config", { sessionId: sid, botToken: FAKE_TOKEN, allowedChatId: "777", enabled: false });
    c.status("posting a token onto an existing config updates it", set, 200);
    c.eq("the token is configured and only its last four characters show", [set.json.tokenConfigured, set.json.tokenLast4, set.json.allowedChatId, set.json.enabled], [true, "ABCD", "777", false]);
    c.check("the token itself is never in any config response", !set.text.includes(FAKE_TOKEN) && !(await c.api.get("/api/companion/config")).text.includes(FAKE_TOKEN));
    const put = await c.api.put(`/api/companion/config/${sid}`, { heartbeatIntervalMinutes: 5 });
    c.status("a tokenless edit", put, 200);
    c.eq("keeps the stored token and applies the cadence", [put.json.tokenLast4, put.json.heartbeatIntervalMinutes], ["ABCD", 5]);
    c.eq("a negative cadence is refused", (await c.api.put(`/api/companion/config/${sid}`, { heartbeatIntervalMinutes: -1 })).json, { error: "heartbeatIntervalMinutes must be an integer in [0, 525600]" });
    c.status("an edit for an unknown session is 404", await c.api.put(`/api/companion/config/${UNKNOWN}`, {}), 404);
    c.eq("status reflects the disabled flag", (await c.api.get(`/api/companion/status/${sid}`)).json.enabled, false);
    c.eq("an unknown session has no status", (await c.api.get(`/api/companion/status/${UNKNOWN}`)).json, { error: "no companion config for that session" });
    c.status("an unknown session has no config", await c.api.get(`/api/companion/config/${UNKNOWN}`), 404);

    const del = await c.api.del(`/api/companion/config/${sid}`);
    c.status("delete the config", del, 200);
    c.eq("it retires the companion session", del.json, { ok: true, retiredSession: true });
    c.status("the config is gone", await c.api.get(`/api/companion/config/${sid}`), 404);
  }),

  S("companion-bindings-senders-home-pairing", "a chat binding needs a companion, a channel, a numeric DM chat id and a scope, a route binds once, allowed senders and pairing codes validate, and a home needs a live binding", ["POST /api/companion/bindings", "DELETE /api/companion/bindings/:sessionId", "POST /api/companion/allowed-senders", "DELETE /api/companion/allowed-senders/:id", "PUT /api/companion/home", "DELETE /api/companion/home", "POST /api/companion/pairing"], async (c) => {
    const a = (await provision(c)).sessionId;
    const b = (await provision(c)).sessionId;
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    const bind = (o) => c.api.post("/api/companion/bindings", { sessionId: a, channel: "telegram", chatId: "424242", scope: "dm", ...o });
    c.eq("a binding needs a sessionId", (await c.api.post("/api/companion/bindings", {})).json, { error: "sessionId must be a non-empty string" });
    c.eq("a plain session cannot be bound", (await bind({ sessionId: plain.id })).json, NOT_COMPANION);
    c.status("an unknown session is 404", await bind({ sessionId: UNKNOWN }), 404);
    c.eq("a scope is required", (await bind({ scope: undefined })).json, { error: "scope is required and must be 'dm' or 'group'" });
    c.check("a DM chat id must be numeric", /a dm-scope telegram binding's chatId must be numeric/.test((await bind({ chatId: "abc" })).json?.error ?? ""));
    const ok = await bind({});
    c.status("bind", ok, 201);
    c.eq("the binding names its route", [ok.json.sessionId, ok.json.channel, ok.json.chatId, ok.json.scope], [a, "telegram", "424242", "dm"]);
    c.check("it is listed", (await c.api.get("/api/companion/bindings")).json.some((x) => x.sessionId === a && x.channel === "telegram"));
    const taken = await bind({ sessionId: b });
    c.status("the same route cannot bind a second companion", taken, 409);
    c.check("saying the route is already bound", /that \(channel, chatId\) route is already bound to another session/.test(taken.json?.error ?? ""), taken.text);
    c.eq("a blank channel on unbind is refused", (await c.api.del(`/api/companion/bindings/${a}?channel=%20`)).json, { error: "channel must be a non-empty string" });

    const sender = await c.api.post("/api/companion/allowed-senders", { sessionId: a, channel: "telegram", senderId: "42", label: " Bob " });
    c.status("add an allowed sender", sender, 201);
    c.eq("the label is trimmed", [sender.json.senderId, sender.json.label], ["42", "Bob"]);
    c.eq("a sender needs an id", (await c.api.post("/api/companion/allowed-senders", { sessionId: a, channel: "telegram" })).json, { error: "senderId must be a non-empty string" });
    c.eq("a sender for a plain session is refused", (await c.api.post("/api/companion/allowed-senders", { sessionId: plain.id, channel: "telegram", senderId: "1" })).json, NOT_COMPANION);
    c.eq("the sender is listed for its session", (await c.api.get(`/api/companion/allowed-senders?sessionId=${a}`)).json.map((x) => x.id), [sender.json.id]);
    c.status("remove the sender", await c.api.del(`/api/companion/allowed-senders/${sender.json.id}`), 200);
    c.eq("the sender is gone", (await c.api.get(`/api/companion/allowed-senders?sessionId=${a}`)).json, []);

    c.eq("a home needs a channel", (await c.api.put("/api/companion/home", { sessionId: a })).json, { error: "channel must be a non-empty string" });
    c.check("a home on a chat with no live binding is refused", /no live binding for \(channel=telegram, chatId=555\)/.test((await c.api.put("/api/companion/home", { sessionId: a, channel: "telegram", chatId: "555" })).json?.error ?? ""));
    const home = await c.api.put("/api/companion/home", { sessionId: a, channel: "telegram", chatId: "424242" });
    c.status("a home on the bound chat", home, 200);
    c.eq("is set", [home.json.channel, home.json.chatId], ["telegram", "424242"]);
    c.eq("and read back", (await c.api.get(`/api/companion/home?sessionId=${a}`)).json?.chatId, "424242");
    c.eq("clearing a home needs a session", (await c.api.del("/api/companion/home")).json, { error: "sessionId query param is required" });
    c.status("clear the home", await c.api.del(`/api/companion/home?sessionId=${a}`), 200);
    c.eq("no home remains", (await c.api.get(`/api/companion/home?sessionId=${a}`)).json, null);

    c.eq("a pairing needs a session", (await c.api.post("/api/companion/pairing", {})).json, { error: "sessionId must be a non-empty string" });
    c.eq("a pairing needs a grant type", (await c.api.post("/api/companion/pairing", { sessionId: a, grantType: "x" })).json, { error: "grantType is required and must be 'dm-bind' or 'group-sender'" });
    c.eq("a pairing ttl is capped", (await c.api.post("/api/companion/pairing", { sessionId: a, grantType: "dm-bind", ttlMinutes: 99 })).json, { error: "ttlMinutes must be a number in (0, 15]" });
    const code = await c.api.post("/api/companion/pairing", { sessionId: a, grantType: "dm-bind", ttlMinutes: 5 });
    c.status("mint a pairing code", code, 201);
    c.check("the code names its id and expires in the future", code.json.code.startsWith(`pair_${code.json.codeId}.`) && Date.parse(code.json.expiresAt) > Date.now(), code.text);

    c.status("unbind", await c.api.del(`/api/companion/bindings/${a}`), 200);
    c.eq("the unbound route is free for another companion", (await bind({ sessionId: b })).status, 201);
  }),

  S("companion-capability-grants", "grants are per capability and project, validate the capability, mode and project, warn when co-granted risky levers, update only what exists, and delete by capability", ["GET /api/companion/:sessionId/grants", "POST /api/companion/:sessionId/grants", "PUT /api/companion/:sessionId/grants", "DELETE /api/companion/:sessionId/grants"], async (c) => {
    const sid = (await provision(c)).sessionId;
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    c.eq("a plain session has no grants", (await c.api.get(`/api/companion/${plain.id}/grants`)).json, NOT_COMPANION);
    const none = (await c.api.get(`/api/companion/${sid}/grants`)).json;
    c.eq("a fresh companion holds none and warns of nothing", [none.grants, none.warnings], [[], []]);
    c.check("and reports its live process start", typeof none.liveProcessStartedAt === "string", JSON.stringify(none));

    const bad = (await c.api.post(`/api/companion/${sid}/grants`, { capability: "nope" })).json.error;
    c.check("an unknown capability is refused with the list", /^capability is required and must be one of: session-status, decisions-relay, /.test(bad), bad);
    c.eq("a mode the capability does not support is refused", (await c.api.post(`/api/companion/${sid}/grants`, { capability: "session-status", mode: "act" })).json, { error: 'capability "session-status" does not support mode "act" — it only supports: read' });
    c.eq("an unknown project is refused", (await c.api.post(`/api/companion/${sid}/grants`, { capability: "session-status", projectId: "nope" })).json, { error: 'no project "nope"' });
    const steer = await c.api.post(`/api/companion/${sid}/grants`, { capability: "session-steer", mode: "act" });
    c.status("grant a steer lever", steer, 201);
    c.eq("the grant is act-mode on the companion's own project", [steer.json.capability, steer.json.mode, steer.json.projectId], ["session-steer", "act", null]);
    c.eq("alone it warns of nothing", steer.json.warnings, []);
    const read = await c.api.post(`/api/companion/${sid}/grants`, { capability: "transcript-read" });
    c.status("grant transcript reading", read, 201);
    c.check("together they raise the launder warning", read.json.warnings.some((w) => w.code === "transcript-steer-launder"), JSON.stringify(read.json.warnings));
    c.status("update an existing grant", await c.api.put(`/api/companion/${sid}/grants`, { capability: "transcript-read", mode: "read" }), 200);
    c.eq("update of a grant that does not exist is a 404", (await c.api.put(`/api/companion/${sid}/grants`, { capability: "vault-read" })).json, { error: "no existing grant for that (capability, projectId) — POST to create one" });
    c.eq("both grants are listed", (await c.api.get(`/api/companion/${sid}/grants`)).json.grants.map((g) => g.capability).sort(), ["session-steer", "transcript-read"]);
    c.check("delete needs a valid capability", /^capability query param is required and must be one of:/.test((await c.api.del(`/api/companion/${sid}/grants`)).json?.error ?? ""));
    const del = await c.api.del(`/api/companion/${sid}/grants?capability=session-steer`);
    c.status("delete a grant", del, 200);
    c.eq("the remaining grants are returned", del.json.grants.map((g) => g.capability), ["transcript-read"]);
  }),

  S("companion-prompt-skills-memory-reminders", "a companion's prompt is editable with a length cap and the base brief shown, and its skills, memory and reminders list empty with 404 for a name that is not there", ["GET /api/companion/prompt/:sessionId", "PUT /api/companion/prompt/:sessionId", "GET /api/companion/skills/:sessionId", "GET /api/companion/skills/:sessionId/:name", "DELETE /api/companion/skills/:sessionId/:name", "GET /api/companion/memory/:sessionId", "GET /api/companion/memory/:sessionId/:name", "DELETE /api/companion/memory/:sessionId/:name"], async (c) => {
    const sid = (await provision(c)).sessionId;
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    const got = (await c.api.get(`/api/companion/prompt/${sid}`)).json;
    c.check("the default prompt and the base brief are shown", got.startupPrompt.length > 0 && got.baseBrief.startsWith("# Loom Companion"), JSON.stringify(got).slice(0, 200));
    const put = await c.api.put(`/api/companion/prompt/${sid}`, { startupPrompt: "judge companion prompt" });
    c.status("edit the prompt", put, 200);
    c.eq("it is stored and echoed", put.json.startupPrompt, "judge companion prompt");
    c.eq("and read back", (await c.api.get(`/api/companion/prompt/${sid}`)).json.startupPrompt, "judge companion prompt");
    c.eq("a non-string prompt is refused", (await c.api.put(`/api/companion/prompt/${sid}`, { startupPrompt: 5 })).json, { error: "startupPrompt must be a string of at most 10000 characters" });
    c.eq("an over-long prompt is refused", (await c.api.put(`/api/companion/prompt/${sid}`, { startupPrompt: "x".repeat(10001) })).status, 400);
    c.eq("the refused edits changed nothing", (await c.api.get(`/api/companion/prompt/${sid}`)).json.startupPrompt, "judge companion prompt");
    c.eq("a plain session has no companion prompt", (await c.api.get(`/api/companion/prompt/${plain.id}`)).json, NOT_COMPANION);

    c.eq("no skills yet", (await c.api.get(`/api/companion/skills/${sid}`)).json, { skills: [] });
    c.eq("a skill that is not there is a 404", (await c.api.get(`/api/companion/skills/${sid}/nope`)).json, { error: 'no skill "nope"' });
    c.eq("and so is deleting it", (await c.api.del(`/api/companion/skills/${sid}/nope`)).json, { error: 'no skill "nope"' });
    c.eq("no memory yet", (await c.api.get(`/api/companion/memory/${sid}`)).json, { memories: [] });
    c.eq("a memory that is not there is a 404", (await c.api.get(`/api/companion/memory/${sid}/nope`)).json, { error: 'no memory "nope"' });
    c.eq("and so is deleting it", (await c.api.del(`/api/companion/memory/${sid}/nope`)).json, { error: 'no memory "nope"' });
    c.eq("skills of a plain session are refused", (await c.api.get(`/api/companion/skills/${plain.id}`)).json, NOT_COMPANION);
    c.eq("memory of a plain session is refused", (await c.api.get(`/api/companion/memory/${plain.id}`)).json, NOT_COMPANION);
  }),

  S("companion-lifecycle-flags-and-logs", "restricted tools, lead mode and auto-recycle are boolean switches set per companion, recycle needs an exhausted context, upgrade answers the session, and the conversation logs start empty", ["GET /api/companion/restricted-tools/:sessionId", "PUT /api/companion/restricted-tools/:sessionId", "GET /api/companion/:sessionId/lead-mode", "PUT /api/companion/:sessionId/lead-mode", "PUT /api/companion/:sessionId/auto-recycle", "POST /api/companion/:sessionId/upgrade", "POST /api/companion/:sessionId/recycle", "GET /api/companion/messages/:sessionId", "GET /api/companion/conversations/:sessionId", "GET /api/companion/conversations/:sessionId/:seq"], async (c) => {
    const sid = (await provision(c)).sessionId;
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    c.eq("a provisioned companion starts with restricted tools on", (await c.api.get(`/api/companion/restricted-tools/${sid}`)).json, { sessionId: sid, restrictedTools: true });
    c.eq("a non-boolean restrictedTools is refused", (await c.api.put(`/api/companion/restricted-tools/${sid}`, { restrictedTools: 1 })).json, { error: "restrictedTools must be a boolean" });
    c.eq("restricted tools turn off", (await c.api.put(`/api/companion/restricted-tools/${sid}`, { restrictedTools: false })).json, { sessionId: sid, restrictedTools: false });
    c.eq("and read back", (await c.api.get(`/api/companion/restricted-tools/${sid}`)).json.restrictedTools, false);
    c.eq("a plain session has no restricted-tools switch", (await c.api.get(`/api/companion/restricted-tools/${plain.id}`)).json, NOT_COMPANION);

    c.eq("lead mode starts off", (await c.api.get(`/api/companion/${sid}/lead-mode`)).json, { sessionId: sid, leadMode: false });
    c.eq("a non-boolean leadMode is refused", (await c.api.put(`/api/companion/${sid}/lead-mode`, { leadMode: "x" })).json, { error: "leadMode must be a boolean" });
    c.eq("lead mode turns on", (await c.api.put(`/api/companion/${sid}/lead-mode`, { leadMode: true })).json, { sessionId: sid, leadMode: true });
    c.eq("and read back", (await c.api.get(`/api/companion/${sid}/lead-mode`)).json.leadMode, true);
    c.eq("lead mode of a plain session is refused", (await c.api.get(`/api/companion/${plain.id}/lead-mode`)).json, NOT_COMPANION);

    c.eq("a non-boolean auto-recycle is refused", (await c.api.put(`/api/companion/${sid}/auto-recycle`, { autoRecycleOnExhaustion: "y" })).json, { error: "autoRecycleOnExhaustion must be a boolean" });
    c.eq("auto-recycle turns on", (await c.api.put(`/api/companion/${sid}/auto-recycle`, { autoRecycleOnExhaustion: true })).json, { sessionId: sid, autoRecycleOnExhaustion: true });
    c.eq("and shows in the config read", (await c.api.get(`/api/companion/config/${sid}`)).json.autoRecycleOnExhaustion, true);

    const recycle = await c.api.post(`/api/companion/${sid}/recycle`, {});
    c.status("recycle of a companion whose context is not exhausted", recycle, 409);
    c.check("says so and changes nothing", /context is not exhausted/.test(recycle.json?.error ?? "") && /nothing was changed/.test(recycle.json?.error ?? ""), recycle.text);
    const upgrade = await c.api.post(`/api/companion/${sid}/upgrade`, {});
    c.status("upgrade", upgrade, 200);
    c.eq("it answers the companion session", [upgrade.json.sessionId, upgrade.json.session.id], [sid, sid]);
    c.eq("upgrade of a plain session is refused", (await c.api.post(`/api/companion/${plain.id}/upgrade`, {})).json, NOT_COMPANION);

    c.eq("no messages yet", (await c.api.get(`/api/companion/messages/${sid}`)).json, { messages: [] });
    c.eq("no conversations yet", (await c.api.get(`/api/companion/conversations/${sid}`)).json, { conversations: [] });
    c.eq("a conversation that does not exist is a 404", (await c.api.get(`/api/companion/conversations/${sid}/1`)).json, { error: "conversation not found" });
    c.eq("a non-integer conversation seq is refused", (await c.api.get(`/api/companion/conversations/${sid}/x`)).json, { error: "seq must be an integer" });
  }),

  S("ws-companion-in-app-chat", "an authenticated in-app chat socket records a user message in the companion log, and an unauthenticated upgrade is refused", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId"], async (c) => {
    const sid = (await provision(c)).sessionId;
    const url = `${c.daemon.wsBase}/ws/companion/${sid}`;
    let socket;
    const open = wsCollect(url, { protocols: wsProtocols(c.daemon.token), timeoutMs: 20000, onOpen: (ws) => { socket = ws; ws.send(JSON.stringify({ type: "chat", text: "hello from the judge" })); } });
    const messages = await waitFor(async () => { const m = (await c.api.get(`/api/companion/messages/${sid}`)).json.messages; return m.length ? m : null; }, { what: "the chat message in the companion log" });
    socket.close();
    await open;
    c.eq("the message is the user's, on the in-app channel, in the first conversation", [messages[0].author, messages[0].text, messages[0].channel, messages[0].conversationSeq, messages[0].proactive], ["user", "hello from the judge", "in-app", 1, false]);
    c.eq("the conversation is now listed", (await c.api.get(`/api/companion/conversations/${sid}`)).json.conversations.map((x) => x.seq), [1]);
    let rejected = false;
    try { await wsCollect(url, { timeoutMs: 4000 }); } catch { rejected = true; }
    c.check("an unauthenticated upgrade is refused", rejected);
  }),
];
