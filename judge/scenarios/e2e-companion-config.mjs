// Companion config REST the web e2e suite leans on: the heartbeat prompt default is reported, never seeded, and a bot token is stored masked on a disabled companion.
import { S } from "../lib/runner.mjs";

const prov = async (c) => (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json;
const cfg = async (c, sid) => (await c.api.get(`/api/companion/config/${sid}`)).json;

export default [
  S("e2e-companion-heartbeat-default", "an unset heartbeat prompt reads back as raw null beside the resolved default and an explicit one is stored and clearable; a token is stored masked while the companion stays disabled", ["PUT /api/companion/config/:sessionId", "POST /api/companion/config"], async (c) => {
    const a = await prov(c);
    const base = await cfg(c, a.sessionId);
    c.eq("an unset prompt is null, never the default text", base.heartbeatPrompt, null);
    c.check("the resolved default is reported separately", typeof base.heartbeatPromptDefault === "string" && base.heartbeatPromptDefault.startsWith("Proactive check-in."), String(base.heartbeatPromptDefault).slice(0, 80));
    c.status("save with the prompt untouched", await c.api.put(`/api/companion/config/${a.sessionId}`, { heartbeatIntervalMinutes: 5 }), 200);
    const kept = await cfg(c, a.sessionId);
    c.eq("saving other fields does not pin the default into the prompt", [kept.heartbeatPrompt, kept.heartbeatPromptDefault, kept.heartbeatIntervalMinutes], [null, base.heartbeatPromptDefault, 5]);
    const set = await c.api.put(`/api/companion/config/${a.sessionId}`, { heartbeatPrompt: "custom beat" });
    c.eq("an explicit prompt is stored and the default is still reported", [set.json.heartbeatPrompt, set.json.heartbeatPromptDefault], ["custom beat", base.heartbeatPromptDefault]);
    c.status("clear it with an empty string", await c.api.put(`/api/companion/config/${a.sessionId}`, { heartbeatPrompt: "" }), 200);
    c.eq("it reads back as null again, not an empty string", (await cfg(c, a.sessionId)).heartbeatPrompt, null);
    c.eq("a null clears too", [(await c.api.put(`/api/companion/config/${a.sessionId}`, { heartbeatPrompt: "x" })).status, (await c.api.put(`/api/companion/config/${a.sessionId}`, { heartbeatPrompt: null })).json.heartbeatPrompt], [200, null]);

    const token = `123456:judge-hold-${c.uniq("t")}`;
    c.status("a token may be stored on a disabled companion (an enabled one would start a chat-network gateway, which a shared judge daemon must never do)", await c.api.post("/api/companion/config", { sessionId: a.sessionId, botToken: token, allowedChatId: "1", enabled: false }), 200);
    c.eq("stored masked and disabled", [(await cfg(c, a.sessionId)).tokenConfigured, (await c.api.get(`/api/companion/status/${a.sessionId}`)).json.enabled], [true, false]);
    c.check("no config response carries the token", !JSON.stringify(await c.api.get("/api/companion/config").then((r) => r.json)).includes(token), "token leaked");
  }),
];
