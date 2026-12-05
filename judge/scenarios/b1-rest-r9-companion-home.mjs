// B1 REST round 9, the companion home writers' foreign-session refusal (TS test companion-foreign-home-write-refused): PUT /api/companion/home and the config routes' own `home` field share one guard that refuses an in-app home naming another session's chat.
import { own } from "../lib/runner.mjs";

const provision = async (c) => {
  const r = await c.api.post("/api/companion/provision", { name: c.uniq("home") });
  if (r.status !== 201) throw new Error(`provision ${r.status}: ${r.text}`);
  return r.json.sessionId;
};

export default [
  own("rest-companion-home-writers-refuse-an-in-app-home-naming-another-session-and-keep-the-stored-home", "PUT /api/companion/home and the config routes' home field refuse an in-app chat owned by another session with the same 400 text and leave the stored home as it was, while the session's own chat, an unbound telegram chat and a non-numeric telegram id keep their own messages", ["PUT /api/companion/home", "GET /api/companion/home", "POST /api/companion/config", "PUT /api/companion/config/:sessionId"], async (c) => {
    const a = await provision(c);
    const b = await provision(c);
    const short = a.slice(0, 8);
    const foreign = `(channel=in-app, chatId=${b}) on session ${short} names a route owned by another session — this cannot be set as a home`;
    const home = async (sid) => (await c.api.get(`/api/companion/home?sessionId=${sid}`)).json;
    const put = (body) => c.api.put("/api/companion/home", body);

    const before = await home(a);
    const bad = await put({ sessionId: a, channel: "in-app", chatId: b });
    c.eq("(1) PUT home naming another session's in-app chat is a 400 with the whole foreign-route message", [bad.status, bad.json], [400, { error: foreign }]);
    c.eq("(1) and no home was written for it", await home(a), before);
    const own1 = await put({ sessionId: a, channel: "in-app", chatId: a });
    c.eq("(1 control) PUT home naming the session's own in-app chat is a 200 returning that home", [own1.status, own1.json], [200, { channel: "in-app", chatId: a }]);
    c.eq("(1 control) and the home read returns it", await home(a), { channel: "in-app", chatId: a });
    const ownHome = { channel: "in-app", chatId: a };

    const unbound = await put({ sessionId: a, channel: "telegram", chatId: "600600600" });
    c.eq("(1 control) an unbound telegram chat keeps its own no-live-binding message, not the foreign-route one", [unbound.status, unbound.json], [400, { error: `no live binding for (channel=telegram, chatId=600600600) on session ${short} — pair or bind this chat first (Companion → Access, or DM pairing)` }]);
    const nonNumeric = await put({ sessionId: a, channel: "telegram", chatId: "abc" });
    c.eq("(1 control) a non-numeric telegram id keeps its own numeric-id message", [nonNumeric.status, nonNumeric.json], [400, { error: 'home chatId must be a numeric Telegram chat id (got "abc") — Telegram private chat ids are always numbers' }]);
    c.eq("(1 control) neither refusal touched the stored home", await home(a), ownHome);

    const cleared = await c.api.del(`/api/companion/home?sessionId=${a}`);
    const noHome = await home(a);
    c.eq("(2 setup) the stored home is cleared, so the config writes below start from a state that differs from the own-chat home", [cleared.status, cleared.json, noHome, JSON.stringify(noHome) !== JSON.stringify(ownHome)], [200, { ok: true }, null, true]);
    const post = await c.api.post("/api/companion/config", { sessionId: a, home: { channel: "in-app", chatId: b } });
    c.eq("(2a) a config POST carrying a foreign in-app home is a 400 with the same message", [post.status, post.json], [400, { error: foreign }]);
    c.eq("(2a) and the cleared home is still cleared", await home(a), noHome);
    const postOwn = await c.api.post("/api/companion/config", { sessionId: a, home: { channel: "in-app", chatId: a } });
    c.eq("(2a control) a config POST carrying the session's own in-app home is a 200 and the home now reads back as the own chat, where it was cleared before", [postOwn.status, await home(a)], [200, ownHome]);
    const put2 = await c.api.put(`/api/companion/config/${a}`, { home: { channel: "in-app", chatId: b } });
    c.eq("(2b) a config PUT carrying a foreign in-app home is a 400 with the same message", [put2.status, put2.json], [400, { error: foreign }]);
    c.eq("(2b) and the previously stored own-chat home is untouched", await home(a), ownHome);
    const ok = await c.api.put(`/api/companion/config/${b}`, { home: { channel: "in-app", chatId: b } });
    c.eq("(2 control) a config PUT carrying the session's own in-app home is a 200", ok.status, 200);
    c.eq("(2 control) and that session's home is its own chat while the first session's is unchanged", [await home(b), await home(a)], [{ channel: "in-app", chatId: b }, ownHome]);
  }),
];
