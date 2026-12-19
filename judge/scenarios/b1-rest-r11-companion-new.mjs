// B1 REST round 11, the companion "/new" and "/reset" commands on the in-app owner chat (TS test companion-new): WS /ws/companion/:sessionId and the chat-history reads GET /api/companion/messages/:sessionId and /conversations/:sessionId[/:seq]; one retained telegram row is PLANTED (no route writes a row for a channel the companion is not bound to).
import { randomUUID } from "node:crypto";
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { rig, waitTyped } from "../lib/companion.mjs";
import { rawInputOf, typedLinesOf } from "../lib/engine-events.mjs";
import { own } from "../lib/runner.mjs";

const ACK = "🆕 Started a fresh conversation.";

export default [
  own("ws-companion-new-and-reset-archive-the-conversation-across-channels-clear-the-engine-and-ack-after-a-cleared-frame-while-an-unknown-command-stays-a-turn", "'/new' and '/reset' on the owner's in-app chat send the engine '/clear' and never a turn, retain every earlier row of every channel in the closed conversation, open the next conversation holding only the ack, push a cleared frame before the ack frame, keep '/clear' out of history and frames, and an unrecognized slash word is still an ordinary turn", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId", "GET /api/companion/conversations/:sessionId", "GET /api/companion/conversations/:sessionId/:seq"], async (c) => {
    const R = await rig(c);
    c.onDone(() => R.close());
    const sid = R.sid;
    const owner = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => owner.close());
    const messages = async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages;
    const conversations = async () => (await c.api.get(`/api/companion/conversations/${sid}`)).json.conversations;
    const texts = (rows) => rows.map((m) => m.text);
    const typed = () => typedLinesOf(c.eventsOfBoot(c.bootOf(sid)));
    const typedCount = (text) => typed().filter((x) => x === text).length;
    const reinjects = () => rawInputOf(c.eventsOfBoot(c.bootOf(sid))).split("[loom:persona-reinject]").length - 1;
    const say = (text) => owner.send({ type: "chat", text });

    const NAME = "my name is Robin";
    say(NAME);
    await waitFor(async () => texts(await messages()).includes(NAME), { what: "the owner's first line recorded" });
    editLive(c, (db) => db.prepare("INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at, conversation_seq) VALUES (?, ?, 'telegram', '999', 'user', 'hey from telegram', ?, 1)").run(randomUUID(), sid, new Date().toISOString()));
    const before = await c.api.get(`/api/companion/conversations/${sid}/1`);
    c.eq("(setup) conversation 1 holds the in-app line and the planted telegram row, both tagged 1, and is the only conversation", [texts(before.json.messages).sort(), before.json.messages.every((m) => m.conversationSeq === 1), (await conversations()).length], [[NAME, "hey from telegram"].sort(), true, 1]);

    const mark = owner.mark();
    say("/new");
    const ack = await owner.expect(c, "(2) the ack chat frame arrives", (x) => x?.type === "chat" && x.text === ACK, { from: mark });
    const cleared = owner.frames.slice(mark).find((x) => x?.type === "cleared");
    c.eq("(2) exactly two frames followed the command: a cleared frame for this chat, then the ack chat frame", [owner.frames.slice(mark).map((x) => x?.type), cleared?.chatId, ack.chatId], [["cleared", "chat"], sid, sid]);
    await waitTyped(c, sid, () => reinjects() === 1, "the engine receiving the persona reinject that follows /clear");
    c.eq("(2) the engine was typed /clear exactly once and the command word itself never reached it", [typedCount("/clear"), typedCount("/new")], [1, 0]);

    const current = await messages();
    c.eq("(3) the current conversation holds only the ack, tagged 2", [texts(current), current.map((m) => m.conversationSeq), current.map((m) => m.author)], [[ACK], [2], ["companion"]]);
    const conv1 = await c.api.get(`/api/companion/conversations/${sid}/1`);
    c.eq("(3) conversation 1 is retained whole after the command: both rows, still tagged 1, the telegram one included", [conv1.status, texts(conv1.json.messages).sort(), conv1.json.messages.every((m) => m.conversationSeq === 1), conv1.json.messages.some((m) => m.channel === "telegram")], [200, [NAME, "hey from telegram"].sort(), true, true]);
    const list = await conversations();
    c.eq("(3) the history lists both conversations newest first, the old one closed with its true count and first-line preview and the new one open with the ack", [list.map((x) => x.seq), list.map((x) => x.endedAt !== null), list.map((x) => x.messageCount), list[1]?.preview], [[2, 1], [false, true], [1, 2], NAME]);
    c.eq("(4) /clear is in no stored row and in no frame the viewer saw", [[...(await messages()), ...conv1.json.messages].some((m) => m.text === "/clear"), owner.frames.some((x) => x?.text === "/clear")], [false, false]);

    const LATE = "a fresh message before /reset";
    say(LATE);
    await waitFor(async () => texts(await messages()).includes(LATE), { what: "the owner's line before /reset recorded" });
    const mark2 = owner.mark();
    say("/reset");
    const ack2 = await owner.expect(c, "(2) /reset's ack chat frame arrives", (x) => x?.type === "chat" && x.text === ACK, { from: mark2 });
    c.eq("(2) /reset pushes the same cleared-then-ack pair", [owner.frames.slice(mark2).map((x) => x?.type), ack2.chatId], [["cleared", "chat"], sid]);
    const cur2 = await messages();
    c.eq("(3) /reset opens conversation 3 holding only its ack", [texts(cur2), cur2.map((m) => m.conversationSeq)], [[ACK], [3]]);
    const conv2 = await c.api.get(`/api/companion/conversations/${sid}/2`);
    c.eq("(3) conversation 2, the first ack plus the line before /reset, is retained and a third conversation is listed", [texts(conv2.json.messages).sort(), (await conversations()).map((x) => x.seq)], [[ACK, LATE].sort(), [3, 2, 1]]);
    await waitTyped(c, sid, () => reinjects() === 2, "the engine receiving the second persona reinject");
    c.eq("(2) the engine was typed /clear a second time and never /reset", [typedCount("/clear"), typedCount("/reset")], [2, 0]);

    const mark3 = owner.mark();
    const AFTER = "an ordinary line after the unknown words";
    for (const word of ["/newx", "/totallyunknown", AFTER]) say(word);
    await waitTyped(c, sid, () => typedCount(AFTER) === 1, "the engine receiving the ordinary line sent after the unrecognized words");
    c.eq("(7) an unrecognized slash word is not swallowed as a command: both reach the engine once as turns, are ordinary owner lines in the current conversation, and no cleared frame followed", [typedCount("/newx"), typedCount("/totallyunknown"), texts(await messages()), owner.frames.slice(mark3).some((x) => x?.type === "cleared")], [1, 1, [ACK, "/newx", "/totallyunknown", AFTER], false]);
    const markHelp = owner.mark();
    say("/help");
    const help = await owner.expect(c, "(8) the /help ack chat frame arrives", (x) => x?.type === "chat" && /^Available commands:/.test(x.text ?? ""), { from: markHelp });
    const listed = String(help.text).split("\n").slice(1).map((l) => /^\/(\S+) – /.exec(l)?.[1] ?? null);
    c.eq("(8) /help lists every recognized command, whole names in registration order, new and reset included, and nothing else", listed, ["lang", "voice", "new", "reset", "status", "whoami", "lock", "refresh", "export", "start", "help"]);
  }),
];
