// B1 REST round 10, companion routes: the provision endpoint's pre-spawn home refusals (TS test companion-refusal-cause-message-branching, its provision legs), the unbind and rebind routes against the stored home (companion-unbind-reconcile) and the composer route's refusal of a companion session (companion-owner-attribution-boundary, its REST leg).
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { own } from "../lib/runner.mjs";

const NUMERIC = (id) => `home chatId must be a numeric Telegram chat id (got ${JSON.stringify(id)}) — Telegram private chat ids are always numbers`;
const BINDS = (channel, id) => `home (channel=${channel}, chatId=${id}) must be the chat this provision binds (allowedChatId) or in-app — no other route exists yet for this call to bind a home to`;
const IN_APP = "home cannot target the in-app channel before the session exists — its in-app route is bound automatically to the new session's own id once it's created";
const NO_BINDING = (short, chatId) => `no live binding for (channel=telegram, chatId=${chatId}) on session ${short} — pair or bind this chat first (Companion → Access, or DM pairing)`;
const FLAGGED = (short, chatId) => `(channel=telegram, chatId=${chatId}) on session ${short} is flagged non-private — delivery to it is refused; if this is genuinely a shared chat, re-bind it with scope "group" (re-submitting the same scope will not clear the flag); otherwise remove and re-add this channel (this also clears any home/reminder pinned to it) or pick a different route`;
const COMPOSER = "This is a Companion session — it's driven through Chat, not a raw terminal. Message it from the Chat tab instead.";

const provision = async (c, extra = {}) => c.api.post("/api/companion/provision", { name: c.uniq("rc"), ...extra });

export default [
  own("rest-companion-provision-refuses-a-home-it-cannot-bind-with-the-message-of-its-own-cause", "POST /api/companion/provision refuses a home before any session exists: an in-app home, a numeric telegram home that is not the chat the call binds, an other-channel home, a malformed home, a non-numeric and a group-shaped telegram home each get their own 400 text and create no companion, while a provision with no home still creates one", ["POST /api/companion/provision", "GET /api/companion/config"], async (c) => {
    const count = async () => (await c.api.get("/api/companion/config")).json.length;
    const before = await count();
    const sessions = async () => (await c.api.get("/api/sessions")).json.length;
    const sessionsBefore = await sessions();
    const cases = [
      ["in-app", { channel: "in-app", chatId: "any" }, IN_APP],
      ["numeric telegram not bound by the call", { channel: "telegram", chatId: "343343343" }, BINDS("telegram", "343343343")],
      ["numeric telegram that is not the chat the call binds, with a token and chat", { channel: "telegram", chatId: "343343343" }, BINDS("telegram", "343343343"), { botToken: "123456:fake-token-r10-1", allowedChatId: "121121121" }],
      ["other channel not bound by the call", { channel: "slack", chatId: "C123" }, BINDS("slack", "C123")],
      ["non-numeric telegram", { channel: "telegram", chatId: "@notaprivatechat" }, NUMERIC("@notaprivatechat")],
      ["group-shaped telegram", { channel: "telegram", chatId: "-100555" }, NUMERIC("-100555")],
      ["missing chatId", { channel: "telegram" }, "home must be { channel, chatId } non-empty strings"],
    ];
    const got = [];
    for (const [, home, , extra] of cases) {
      const r = await provision(c, { home, ...extra });
      got.push([r.status, r.json]);
    }
    c.eq("(1) each refused home is a 400 with the whole text of its own cause", got, cases.map(([, , msg]) => [400, { error: msg }]));
    c.eq("(1) none of the refusals created a companion or started a session", [await count(), await sessions()], [before, sessionsBefore]);
    const ok = await provision(c);
    c.eq("(1 control) the same provision without a home is a 201", ok.status, 201);
    c.eq("(1 control) and it created exactly one companion and started exactly one session, where the refusals created none", [await count(), await sessions()], [before + 1, sessionsBefore + 1]);
  }),

  own("rest-companion-bindings-unbind-and-rebind-clear-a-home-naming-the-revoked-chat-and-spare-an-in-app-home", "a telegram home needs a live binding to be set; re-binding the channel to another chat or unbinding it clears the home that named the old chat, unbinding a never-bound channel or all channels leaves an in-app home, and the in-app binding survives a per-channel unbind", ["POST /api/companion/bindings", "DELETE /api/companion/bindings/:sessionId", "PUT /api/companion/home", "GET /api/companion/home", "GET /api/companion/bindings"], async (c) => {
    const sid = (await provision(c)).json.sessionId;
    const short = sid.slice(0, 8);
    const home = async () => (await c.api.get(`/api/companion/home?sessionId=${sid}`)).json;
    const bindings = async () => (await c.api.get("/api/companion/bindings")).json.filter((b) => b.sessionId === sid).map((b) => `${b.channel}:${b.chatId}`).sort();
    const bind = (chatId) => c.api.post("/api/companion/bindings", { sessionId: sid, channel: "telegram", chatId, scope: "dm" });
    const setHome = (channel, chatId) => c.api.put("/api/companion/home", { sessionId: sid, channel, chatId });
    const unbind = (q = "?channel=telegram") => c.api.del(`/api/companion/bindings/${sid}${q}`);
    const inApp = `in-app:${sid}`;
    const seen = new Set();
    const cleared = async () => (await c.api.get(`/api/orchestration/events?managerId=${sid}`)).json.filter((e) => e.kind === "companion_home_cleared" && !seen.has(e.id)).map((e) => { seen.add(e.id); return e.detail; });
    c.eq("(events) a fresh companion has filed no home-cleared event", await cleared(), []);

    const refused = await setHome("telegram", "777888999");
    c.eq("(8) a home on a telegram chat with no binding is a 400 naming the missing binding", [refused.status, refused.json], [400, { error: NO_BINDING(short, "777888999") }]);
    c.eq("(8) and the session holds only its in-app binding", await bindings(), [inApp]);
    const start = await home();
    c.eq("(8) the refusal wrote no telegram home", start, null);
    c.eq("(8) and filed no home-cleared event", await cleared(), []);

    c.eq("(8 control) binding the chat is a 201", (await bind("777888999")).status, 201);
    const ok = await setHome("telegram", "777888999");
    c.eq("(8 control) the same home is now a 200 returning it", [ok.status, ok.json], [200, { channel: "telegram", chatId: "777888999" }]);
    c.eq("(8 control) and the home read returns it", await home(), { channel: "telegram", chatId: "777888999" });
    c.eq("(8 control) setting a home filed no home-cleared event", await cleared(), []);

    c.eq("(7) re-binding the channel to another chat is a 201", (await bind("444555666")).status, 201);
    c.eq("(7) the binding now names the new chat only", await bindings(), [inApp, "telegram:444555666"].sort());
    c.eq("(7) the home that named the old chat is cleared, not left on a chat nothing routes to", await home(), null);
    c.eq("(7) and exactly one home-cleared event names the cleared route", await cleared(), [{ channel: "telegram", chatId: "777888999" }]);

    await setHome("telegram", "444555666");
    c.eq("(1 setup) the home names the live telegram chat", await home(), { channel: "telegram", chatId: "444555666" });
    const un = await unbind();
    c.eq("(1) unbinding the telegram channel answers 200 ok", [un.status, un.json], [200, { ok: true }]);
    c.eq("(1) the home naming the revoked chat is cleared", await home(), null);
    c.eq("(1) the in-app binding survived the per-channel unbind", await bindings(), [inApp]);
    c.eq("(1) and exactly one new home-cleared event names the revoked route", await cleared(), [{ channel: "telegram", chatId: "444555666" }]);

    const own1 = await setHome("in-app", sid);
    c.eq("(3 setup) an in-app home is set", [own1.status, await home()], [200, { channel: "in-app", chatId: sid }]);
    const noop = await unbind();
    c.eq("(3) unbinding a channel that is not bound is a 200", noop.status, 200);
    c.eq("(3) a home on a route that is still live is untouched", await home(), { channel: "in-app", chatId: sid });
    c.eq("(3) and no home-cleared event was filed", await cleared(), []);

    c.eq("(4 setup) a telegram binding is added beside the in-app home", [(await bind("800800800")).status, await bindings()], [201, [inApp, "telegram:800800800"].sort()]);
    const all = await unbind("");
    c.eq("(4) unbinding every channel answers 200 ok and removes every binding", [all.status, all.json, await bindings()], [200, { ok: true }, []]);
    c.eq("(4) the in-app home survives a full unbind, since in-app has no unbound state", await home(), { channel: "in-app", chatId: sid });
    c.eq("(4) and no home-cleared event was filed", await cleared(), []);

    const handle = "@ourgrouphandle";
    const groupBind = await c.api.post("/api/companion/bindings", { sessionId: sid, channel: "telegram", chatId: handle, scope: "group" });
    c.eq("(11 setup) a group-scope binding on an @handle chat is a 201", [groupBind.status, groupBind.json.scope], [201, "group"]);
    const groupHome = await setHome("telegram", handle);
    c.eq("(11 setup) the group exemption lets the @handle be set as the home", [groupHome.status, groupHome.json, await home()], [200, { channel: "telegram", chatId: handle }, { channel: "telegram", chatId: handle }]);
    c.eq("(11 setup) setting it filed no home-cleared event", await cleared(), []);
    c.eq("(11 setup) unbinding the telegram channel succeeds", (await unbind()).status, 200);
    c.eq("(11) the @handle home, now backed by no live binding, is cleared: the group exemption only applied while the group binding existed", await home(), null);
    c.eq("(11) and exactly one home-cleared event names the cleared @handle route", await cleared(), [{ channel: "telegram", chatId: handle }]);
  }),

  own("rest-session-input-refuses-a-companion-session-and-delivers-to-a-manager", "POST /api/sessions/:id/input at a companion session is a 403 with the owner-facing text and nothing reaches its engine, while the same route at a manager session is a 200 and its engine receives the text", ["POST /api/sessions/:id/input"], async (c) => {
    const owner = await rig(c);
    const comp = owner.sid;
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const MARK_C = `CONFIRM-${c.uniq("c")} approve the pending deploy`;
    const MARK_M = `CONFIRM-${c.uniq("m")} approve the pending deploy`;
    const stdinOf = (id) => c.eventsOfBoot(c.bootOf(id)).filter((e) => e.ev === "stdin-raw").map((e) => e.chunk).join("");
    await c.idle(comp);

    const refused = await c.api.post(`/api/sessions/${comp}/input`, { text: MARK_C });
    c.eq("(1) the companion session's composer input is a 403 with the whole owner-facing text", [refused.status, refused.json], [403, { error: COMPOSER }]);
    const ok = await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: MARK_M });
    c.eq("(2 control) the same text at a manager session is a 200", ok.status, 200);
    await waitFor(() => stdinOf(mgr.sess.id).includes(MARK_M), { what: "the manager engine's stdin carrying the text" });
    c.eq("(2 control) and the manager's engine received it", stdinOf(mgr.sess.id).includes(MARK_M), true);
    const MARK_OWN = `OWNER-${c.uniq("o")} hello companion`;
    owner.say(MARK_OWN);
    await waitFor(() => stdinOf(comp).includes(MARK_OWN), { what: "the companion engine's stdin carrying the owner's own chat line" });
    c.eq("(1 control) a line the owner sends through the chat socket after the refusal does reach the companion's engine, so its stdin read can see a delivery", stdinOf(comp).includes(MARK_OWN), true);
    c.eq("(1) the companion's engine stdin, read after that delivery, carries neither the refused text nor the manager's", [stdinOf(comp).includes(MARK_C), stdinOf(comp).includes(MARK_M)], [false, false]);
    await owner.close();
  }),

  own("rest-companion-status-and-home-put-refuse-a-home-on-a-binding-flagged-non-private-by-plant", "a companion whose telegram home sits on a live binding reads homeRouteRefused false and accepts the same home again, and once the binding row is PLANTED as flagged non-private the status read says homeRouteRefused true and the same home PUT is a 400 naming the flag, not a missing binding", ["POST /api/companion/bindings", "PUT /api/companion/home", "GET /api/companion/status/:sessionId"], async (c) => {
    const sid = (await provision(c)).json.sessionId;
    const short = sid.slice(0, 8);
    const status = async () => (await c.api.get(`/api/companion/status/${sid}`)).json.homeRouteRefused;
    const setHome = () => c.api.put("/api/companion/home", { sessionId: sid, channel: "telegram", chatId: "131131131" });
    c.eq("(setup) binding the chat is a 201", (await c.api.post("/api/companion/bindings", { sessionId: sid, channel: "telegram", chatId: "131131131", scope: "dm" })).status, 201);
    c.eq("(setup) the home on it is a 200", (await setHome()).status, 200);
    c.eq("(3a control) with the binding unflagged the status read says the home route is not refused", await status(), false);
    c.eq("(3b control) and the same home PUT is accepted again", (await setHome()).status, 200);

    const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
    try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("UPDATE companion_bindings SET flagged_non_private = 1 WHERE session_id = ? AND channel = 'telegram'").run(sid); } finally { db.close(); }
    c.eq("(3a) with the binding PLANTED as flagged non-private the status read says the home route is refused", await status(), true);
    const refused = await setHome();
    c.eq("(3b) the same home PUT is a 400 naming the flag, not a missing binding", [refused.status, refused.json], [400, { error: FLAGGED(short, "131131131") }]);
  }),
];
