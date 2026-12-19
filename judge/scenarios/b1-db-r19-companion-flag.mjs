// B1 DB round 19: the TS test companion-runtime-flag-survives-rebind (card c7d7b43a). A runtime-observed flagged_non_private flag is set by an inbound the channel did not confirm
// as private, which the judge cannot send; it is PLANTED into the live DB, and every re-bind goes through the human REST route.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const CHANNEL = "telegram";
const FLAGGED = (short, chatId) => `(channel=telegram, chatId=${chatId}) on session ${short} is flagged non-private — delivery to it is refused; if this is genuinely a shared chat, re-bind it with scope "group" (re-submitting the same scope will not clear the flag); otherwise remove and re-add this channel (this also clears any home/reminder pinned to it) or pick a different route`;

export default [
  own("db-companion-a-same-route-rebind-keeps-a-planted-non-private-flag-and-a-changed-route-clears-it", "a telegram binding whose flag is PLANTED stays flagged through repeated same-chat same-scope re-binds, a re-bind to another chat or to the group scope clears it, an unflagged re-bind stays unflagged and a fresh dm bind of a group-shaped chat id is flagged by its shape", ["POST /api/companion/provision", "POST /api/companion/bindings", "GET /api/companion/bindings", "DELETE /api/companion/bindings/:sessionId"], async (c) => {
    const sid = (await c.api.post("/api/companion/provision", { name: c.uniq("flag") })).json.sessionId;
    const bind = (chatId, scope) => c.api.post("/api/companion/bindings", { sessionId: sid, channel: CHANNEL, chatId, scope });
    const stored = async () => (await c.api.get("/api/companion/bindings")).json.find((b) => b.sessionId === sid && b.channel === CHANNEL);
    const shape = (b) => [b?.chatId, b?.scope, b?.flaggedNonPrivate];
    const plant = () => {
      const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
      try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("UPDATE companion_bindings SET flagged_non_private = 1 WHERE session_id = ? AND channel = ?").run(sid, CHANNEL); } finally { db.close(); }
    };

    const first = await bind("123123123", "dm");
    c.eq("(setup) a fresh dm bind of a positive chat id answers 201 and is not flagged", [first.status, shape(first.json)], [201, ["123123123", "dm", false]]);
    plant();
    c.eq("(setup, PLANTED) the binding read says the flag is now set", shape(await stored()), ["123123123", "dm", true]);

    const same = await bind("123123123", "dm");
    c.eq("a same-chat same-scope re-bind answers the flag still set and the binding read agrees", [same.status, shape(same.json), shape(await stored())], [201, ["123123123", "dm", true], ["123123123", "dm", true]]);
    const again = [await bind("123123123", "dm"), await bind("123123123", "dm"), await bind("123123123", "dm")];
    c.eq("three more same-route re-binds each answer the flag still set", again.map((r) => [r.status, r.json.flaggedNonPrivate]), [[201, true], [201, true], [201, true]]);
    c.eq("and the binding read still carries it", shape(await stored()), ["123123123", "dm", true]);

    const moved = await bind("999999999", "dm");
    c.eq("a re-bind of the flagged binding to another chat clears the flag", [moved.status, shape(moved.json), shape(await stored())], [201, ["999999999", "dm", false], ["999999999", "dm", false]]);

    plant();
    c.eq("(setup, PLANTED) the flag is set on the new chat", shape(await stored()), ["999999999", "dm", true]);
    const group = await bind("999999999", "group");
    c.eq("a re-bind of the flagged binding to the same chat with scope group clears the flag", [group.status, shape(group.json), shape(await stored())], [201, ["999999999", "group", false], ["999999999", "group", false]]);

    const fresh = await bind("444444444", "dm");
    const plain = await bind("444444444", "dm");
    c.eq("(control) an unflagged binding re-bound to the same route stays unflagged", [fresh.json.flaggedNonPrivate, plain.status, shape(plain.json), shape(await stored())], [false, 201, ["444444444", "dm", false], ["444444444", "dm", false]]);

    c.eq("(setup) the binding is removed", (await c.api.del(`/api/companion/bindings/${sid}?channel=${CHANNEL}`)).status, 200);
    c.eq("(setup) the removed binding no longer reads", await stored(), undefined);
    const negative = await bind("-1005554443332", "dm");
    c.eq("(control) a fresh dm bind of a group-shaped chat id is flagged by its shape alone", [negative.status, shape(negative.json), shape(await stored())], [201, ["-1005554443332", "dm", true], ["-1005554443332", "dm", true]]);
  }),

  own("db-companion-a-dm-binding-of-a-group-shaped-chat-id-is-flagged-on-every-write-and-a-real-fix-clears-it", "a telegram dm binding with a negative chat id is flagged by its shape on a fresh bind and on a re-bind over a clean one, stays flagged on a same-route re-bind, and only the group scope or a positive chat id clears it, while group-scope and positive-id re-binds never flag", ["POST /api/companion/provision", "POST /api/companion/bindings", "GET /api/companion/bindings"], async (c) => {
    const sid = (await c.api.post("/api/companion/provision", { name: c.uniq("shape") })).json.sessionId;
    const bind = async (chatId, scope) => {
      const r = await c.api.post("/api/companion/bindings", { sessionId: sid, channel: CHANNEL, chatId, scope });
      const read = (await c.api.get("/api/companion/bindings")).json.find((b) => b.sessionId === sid && b.channel === CHANNEL);
      return [r.status, r.json.chatId, r.json.scope, r.json.flaggedNonPrivate, read?.flaggedNonPrivate];
    };

    c.eq("(A1) a fresh dm bind with a negative chat id is flagged at once, in the answer and in the binding read", await bind("-1001234567890", "dm"), [201, "-1001234567890", "dm", true, true]);
    c.eq("(A7) a same-route re-bind of the flagged binding stays flagged", await bind("-1001234567890", "dm"), [201, "-1001234567890", "dm", true, true]);
    c.eq("(A5) re-binding the same chat with scope group clears the flag", await bind("-1001234567890", "group"), [201, "-1001234567890", "group", false, false]);
    c.eq("(A4) a group-scope re-bind to another negative chat id stays unflagged", await bind("-1009998887771", "group"), [201, "-1009998887771", "group", false, false]);
    c.eq("(A3 setup) a dm re-bind to a positive chat id is unflagged", await bind("111222333", "dm"), [201, "111222333", "dm", false, false]);
    c.eq("(A3) a dm re-bind to another positive chat id stays unflagged", await bind("444555666", "dm"), [201, "444555666", "dm", false, false]);
    c.eq("(A2) a dm re-bind over that clean binding to a negative chat id is flagged in the same write", await bind("-1009998887776", "dm"), [201, "-1009998887776", "dm", true, true]);
    c.eq("(A6) re-binding the flagged binding to a positive chat id clears the flag", await bind("777888999", "dm"), [201, "777888999", "dm", false, false]);
  }),

  own("db-companion-boot-flags-a-legacy-unflagged-dm-binding-of-a-non-private-shaped-chat-and-spares-the-others", "a daemon booted over legacy telegram binding rows written unflagged flags the dm row with a negative chat id and the dm row with a non-numeric chat id, on the first boot and still on the next, and leaves a positive dm row and a negative group-scope row unflagged", ["POST /api/companion/provision", "GET /api/companion/bindings"], async (c) => {
    const provision = async (tag) => (await c.api.post("/api/companion/provision", { name: c.uniq(tag) })).json.sessionId;
    const spared = { positive: await provision("pos"), group: await provision("grp") };
    const flagged = { negative: await provision("neg"), nonNumeric: await provision("non") };
    const legacy = [[spared.positive, "999888777", "dm"], [spared.group, "-1002223334445", "group"], [flagged.negative, "-1009990001112", "dm"], [flagged.nonNumeric, "@legacychannel", "dm"]];
    const flagOf = async (sid) => (await c.api.get("/api/companion/bindings")).json.find((b) => b.sessionId === sid && b.channel === CHANNEL)?.flaggedNonPrivate;
    const flagsNow = async () => [await flagOf(spared.positive), await flagOf(spared.group), await flagOf(flagged.negative), await flagOf(flagged.nonNumeric)];

    await downgradeAndBoot(c, (db) => {
      const insert = db.prepare("INSERT INTO companion_bindings (session_id, channel, chat_id, scope, created_at, flagged_non_private) VALUES (?, ?, ?, ?, ?, 0)");
      for (const [sid, chatId, scope] of legacy) insert.run(sid, CHANNEL, chatId, scope, new Date().toISOString());
      c.eq("(setup, PLANTED) the four legacy rows are stored with the flag clear, as an older build wrote them", db.prepare("SELECT chat_id, scope, flagged_non_private FROM companion_bindings WHERE channel = ? ORDER BY rowid").all(CHANNEL).map((r) => [r.chat_id, r.scope, r.flagged_non_private]), legacy.map(([, chatId, scope]) => [chatId, scope, 0]));
    });
    // the gateways are built one companion after the other in the order they were configured, and the two flagged rows belong to the last two
    const settled = await waitFor(async () => (await flagOf(flagged.nonNumeric)) === true, { what: "the boot to flag the last legacy row", timeoutMs: 30000 }).then(() => true, () => false);
    c.check("(setup) the stored flag of the last legacy row is set by the boot", settled);
    c.eq("the first boot flags the negative dm row and the non-numeric dm row and spares the positive dm row and the group-scope row", await flagsNow(), [false, false, true, true]);
    // home validation reads the STORED binding through the same predicate delivery asks, with no adapter involved
    const homeOf = async (sid, chatId) => { const r = await c.api.put("/api/companion/home", { sessionId: sid, channel: CHANNEL, chatId }); return [r.status, r.json?.error]; };
    const homesNow = async () => [await homeOf(spared.positive, "999888777"), await homeOf(spared.group, "-1002223334445"), await homeOf(flagged.negative, "-1009990001112"), await homeOf(flagged.nonNumeric, "@legacychannel")];
    const refused = (sid, chatId) => [400, FLAGGED(sid.slice(0, 8), chatId)];
    const expectedHomes = () => [[200, undefined], [200, undefined], refused(flagged.negative, "-1009990001112"), refused(flagged.nonNumeric, "@legacychannel")];
    c.eq("setting each row's chat as its home is refused naming the flag for the two flagged rows and accepted for the positive dm row and the group-scope row", await homesNow(), expectedHomes());
    await downgradeAndBoot(c, () => {});
    const again = await waitFor(async () => (await flagOf(flagged.nonNumeric)) === true, { what: "the next boot", timeoutMs: 30000 }).then(() => true, () => false);
    c.check("(setup) the next boot is up with the rows readable", again);
    c.eq("the next boot leaves the same flags: the persisted flags survive and nothing else is flagged", await flagsNow(), [false, false, true, true]);
    c.eq("and the same four home writes answer the same way after the next boot", await homesNow(), expectedHomes());
  }),
];
