// B1 REST round 12, the companion's tier-2 slash commands on the in-app owner chat (TS test companion-tier2-commands, its end-to-end legs): /start /status /lang /voice /whoami /export /lock /refresh /help over WS /ws/companion/:sessionId; the engine's own typed input shows none of them became a turn.
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { rig, waitTyped } from "../lib/companion.mjs";
import { typedLinesOf } from "../lib/engine-events.mjs";
import { own } from "../lib/runner.mjs";

const REINJECT = "[loom:persona-reinject]";

export default [
  own("ws-companion-tier2-commands-ack-in-chat-and-never-become-a-turn-and-help-flags-every-dm-only-command", "on the owner's in-app chat /start /status /lang /voice /whoami /export /lock /refresh and /help each answer one chat frame with their exact text, /status reads back what /voice and /lang set, /export dumps the open conversation with its count, /refresh re-sends the persona to the engine, /help marks exactly the DM-only commands, and the engine is typed none of the command lines", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId"], async (c) => {
    const R = await rig(c);
    c.onDone(() => R.close());
    const sid = R.sid;
    const owner = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => owner.close());
    const typed = () => typedLinesOf(c.eventsOfBoot(c.bootOf(sid)));
    const reinjects = () => typed().join("").split(REINJECT).length - 1;
    const messages = async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages;
    const say = (text) => owner.send({ type: "chat", text });
    const ack = async (label, line, from) => {
      const mark = owner.mark();
      say(line);
      const frame = await owner.expect(c, `${label} answers one chat frame`, (x) => x?.type === "chat" && x.text !== line && typeof x.text === "string" && !x.text.startsWith("[loom"), { from: mark });
      return frame.text;
    };

    c.eq("(/start) says hello", await ack("(/start)", "/start"), "👋 I'm your Loom companion — I'm here. Send me a message anytime.");
    c.eq("(/status) with no preference set reads voice replies off and an auto-detected language", await ack("(/status)", "/status"), "🔎 Voice replies: off · Language: auto-detect");
    c.eq("(/voice) on is acked", await ack("(/voice)", "/voice on"), "✅ Voice replies turned on.");
    c.eq("(/lang) a regional code is normalized and acked", await ack("(/lang)", "/lang pt-br"), "✅ Language set to pt-BR.");
    c.eq("(/status) reads back what /voice and /lang set", await ack("(/status)", "/status"), "🔎 Voice replies: on · Language: pt-BR");
    c.eq("(/whoami) names the in-app channel and this companion's own chat id and no sender line", await ack("(/whoami)", "/whoami"), `🪪 Channel: in-app
Chat: ${sid}`);

    c.eq("(/export) with nothing said in the open conversation is the friendly empty ack", await ack("(/export)", "/export"), "📤 Nothing to export yet — this conversation is empty.");
    const HELLO = "hello there";
    say(HELLO);
    await waitFor(async () => (await messages()).some((m) => m.text === HELLO), { what: "the owner's line recorded" });
    const dump = await ack("(/export)", "/export");
    const head = dump.split("\n")[0];
    c.eq("(/export) one message reads singular", head, "📤 Conversation export (1 message):");
    c.check("(/export) the dump labels the speaker You and carries the line verbatim, after the heading", /^\*\*You\*\* \([^)]+\):\nhello there$/.test(dump.split("\n\n").slice(1).join("\n\n")), JSON.stringify(dump));

    const REPLY = "hi! how can I help?";
    const TURN_LINE = `FAKE:MCP loom-orchestration chat_reply ${JSON.stringify({ text: REPLY })}`;
    await R.turn("chat_reply", { text: REPLY });
    await waitFor(async () => (await messages()).some((m) => m.author === "companion" && m.text === REPLY), { what: "the companion's reply recorded" });
    const dump2 = await ack("(/export)", "/export");
    const [head2, ...body2] = dump2.split("\n\n");
    c.eq("(/export) three messages read plural", head2, "📤 Conversation export (3 messages):");
    c.eq("(/export) the dump lists the owner's line then the typed tool line, then the companion's reply, each labelled and verbatim", body2.map((x) => x.replace(/\([^)]*\)/, "()")), ["**You** ():\nhello there", "**You** ():\n"+TURN_LINE, "**Companion** ():\nhi! how can I help?"]);

    c.eq("(/lock) is acked", await ack("(/lock)", "/lock"), "🔒 Locked — I'll need your confirmation again before I take any action.");
    const reinjectsBefore = reinjects();
    c.eq("(/refresh) is acked", await ack("(/refresh)", "/refresh"), "🔄 Reloaded my instructions and memory — our conversation continues.");
    await waitTyped(c, sid, () => reinjects() >= reinjectsBefore + 1, "the engine receiving the persona re-sent by /refresh");

    const help = await ack("(/help)", "/help");
    const lines = help.split("\n").slice(1);
    const DM = ["new", "reset", "lock", "refresh", "export"];
    c.eq("(/help) every command line is marked (DM only) exactly when it is one of the five DM-only commands", lines.map((l) => [/^\/(\S+) – /.exec(l)?.[1], / \(DM only\)$/.test(l)]), ["lang", "voice", "new", "reset", "status", "whoami", "lock", "refresh", "export", "start", "help"].map((n) => [n, DM.includes(n)]));
    c.eq("(/help) the descriptions are the registered ones", lines.map((l) => l.replace(/ \(DM only\)$/, "")), [
      "/lang – Set your voice language, e.g. /lang en",
      "/voice – Turn voice replies on, off, or auto (the agent decides per reply)",
      "/new – Start a fresh conversation — forgets everything said so far",
      "/reset – Alias of /new — start a fresh conversation",
      "/status – Show your current voice reply and language settings",
      "/whoami – Show which chat/channel you're talking to me on",
      "/lock – Revoke my standing confirmation — the next sensitive action needs your OK again",
      "/refresh – Reload my instructions and memory — keeps our conversation",
      "/export – Export the current conversation as an in-chat markdown dump",
      "/start – Say hello",
      "/help – List every recognized command",
    ]);

    const SENTINEL = "an ordinary line after the commands";
    say(SENTINEL);
    await waitTyped(c, sid, () => typed().includes(SENTINEL), "the engine receiving the ordinary line sent after every command");
    const commands = ["/start", "/status", "/voice on", "/lang pt-br", "/whoami", "/export", "/lock", "/refresh", "/help"];
    c.eq("none of the command lines was typed to the engine, which was typed the ordinary line once", [commands.filter((l) => typed().includes(l)), typed().filter((x) => x === SENTINEL).length], [[], 1]);
    c.eq("(/refresh) re-sent the persona to the engine exactly once, counted by occurrence in everything typed by the time the ordinary line reached the engine", reinjects(), reinjectsBefore + 1);
    c.eq("the commands' acks were not recorded as companion history: the open conversation holds the owner lines and the one reply, no ack row", (await messages()).map((m) => [m.author, m.text]), [["user", HELLO], ["user", TURN_LINE], ["companion", REPLY], ["user", SENTINEL]]);
  }),
];
