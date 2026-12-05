// B1 REST round 12, the companion status read of a DISABLED companion (TS test companion-reply-status legs 5 and 9e): a stale alert marker and a refused home on a companion that was switched off through PUT /api/companion/config/:sessionId.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rig } from "../lib/companion.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const CHAT = "424242424";

export default [
  own("rest-companion-status-of-a-disabled-companion-never-reads-alerting-or-home-refused-and-reads-both-again-when-re-enabled", "a companion that reached alerting after twenty turns without a reply and whose telegram home binding was PLANTED flagged non-private reads alerting and homeRouteRefused true, the same companion switched off by PUT enabled false is still listed with its turn counters and reads both false, and switched back on reads both true again", ["GET /api/companion/status/:sessionId", "PUT /api/companion/config/:sessionId", "POST /api/companion/bindings", "PUT /api/companion/home"], async (c) => {
    const R = await rig(c);
    const sid = R.sid;
    const row = async () => (await c.api.get(`/api/companion/status/${sid}`)).json;
    const base = await waitFor(async () => { const s = await row(); return s.turnSeq >= 1 && s.lastChatReplyTurnSeq === s.turnSeq ? s : null; }, { what: "the kickoff turn completes and a baseline is recorded", timeoutMs: 40000 });
    c.eq("(setup) at the baseline the companion is enabled, not alerting and its home is not refused", [base.enabled, base.alerting, base.homeRouteRefused], [true, false, false]);
    c.eq("(setup) a telegram dm binding is a 201", (await c.api.post("/api/companion/bindings", { sessionId: sid, channel: "telegram", chatId: CHAT, scope: "dm" })).status, 201);
    c.eq("(setup) the home on it is a 200", (await c.api.put("/api/companion/home", { sessionId: sid, channel: "telegram", chatId: CHAT })).status, 200);
    c.eq("(setup control) with the binding unflagged the enabled companion's home is not refused", (await row()).homeRouteRefused, false);

    let s = base;
    for (let n = 1; n <= 20; n++) {
      const before = s.turnSeq;
      R.say(`plain note ${n}`);
      s = await waitFor(async () => { const r = await row(); return r.turnSeq > before ? r : null; }, { what: `note ${n}'s turn completes`, timeoutMs: 40000 });
    }
    const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
    try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("UPDATE companion_bindings SET flagged_non_private = 1 WHERE session_id = ? AND channel = 'telegram'").run(sid); } finally { db.close(); }
    const on = await row();
    c.eq("(setup) the enabled companion reads alerting with twenty owed and its planted-flagged home refused", [on.enabled, on.alerting, on.turnsSinceLastReply, on.homeRouteRefused], [true, true, 20, true]);

    const off = await c.api.put(`/api/companion/config/${sid}`, { enabled: false });
    c.eq("(5) switching the companion off is a 200 that reads enabled false", [off.status, off.json?.enabled], [200, false]);
    const disabled = await row();
    c.eq("(5) the disabled companion is still listed with its turn counters but reads neither alerting nor a refused home", [disabled.sessionId, disabled.enabled, disabled.turnSeq, disabled.lastChatReplyTurnSeq, disabled.zeroReplyAlertTurnSeq, disabled.alerting, disabled.homeRouteRefused], [sid, false, on.turnSeq, on.lastChatReplyTurnSeq, on.zeroReplyAlertTurnSeq, false, false]);
    const listed = (await c.api.get("/api/companion/status")).json.find((x) => x.sessionId === sid);
    c.eq("(5) and the list row is the same row", listed, disabled);

    const back = await c.api.put(`/api/companion/config/${sid}`, { enabled: true });
    c.eq("(5) switching it back on is a 200 that reads enabled true", [back.status, back.json?.enabled], [200, true]);
    const again = await row();
    c.eq("(5) the re-enabled companion reads alerting and its refused home again with the same counters", [again.enabled, again.alerting, again.homeRouteRefused, again.zeroReplyAlertTurnSeq, again.turnSeq], [true, true, true, on.zeroReplyAlertTurnSeq, on.turnSeq]);
  }),
];
