// B1 REST round 13, a companion's send_media when no owner chat viewer is attached (TS test companion-media-out-inapp, its no-viewer leg): the owner's line is queued behind a running turn and the socket closes before it runs.
import fs from "node:fs";
import path from "node:path";
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { sleeping } from "../lib/engine-events.mjs";
import { own } from "../lib/runner.mjs";

const mediaOf = (f) => f.frames.filter((x) => x?.type === "media");
const SLEEP = "FAKE:SLEEP 4000";
const sendLine = (name) => `FAKE:MCP loom-orchestration send_media ${JSON.stringify({ pathOrName: name })}`;

export default [
  own("ws-companion-send-media-with-no-viewer-attached-reports-sent-pushes-nothing-and-is-not-replayed-or-recorded", "a send_media that runs after the last owner chat socket closed is reported sent and writes nothing to the chat history, a viewer attaching later is not replayed it, and the next send_media to that viewer is the only media frame it ever receives", ["WS /ws/companion/:sessionId", "send_media", "GET /api/companion/messages/:sessionId"], async (c) => {
    const roots = c.makeRepo();
    const first = Buffer.from("89504e470d0a1a0a", "hex"), second = Buffer.from("second image bytes");
    fs.writeFileSync(path.join(roots, "first.png"), first);
    fs.writeFileSync(path.join(roots, "second.png"), second);
    const R = await rig(c, [{ capability: "media-out", mode: "act", config: { roots: [roots] } }]);
    const sid = R.sid;
    const boot = c.bootOf(sid);
    const results = () => c.eventsOfBoot(boot).filter((e) => e.ev === "mcp-result" && e.tool === "send_media");
    const textOf = (e) => { try { return JSON.parse(e.out.result.content[0].text); } catch { return e.out; } };
    await waitFor(async () => (await c.sessionRow(sid))?.busy === false, { what: "the companion idle after its kickoff turn" });

    R.say(SLEEP);
    await waitFor(() => sleeping(c.eventsOfBoot(boot)), { what: "the companion inside its sleep turn" });
    R.say(sendLine("first.png"));
    await R.close();
    await waitFor(() => results().length > 0, { what: "the queued send_media turn having run", timeoutMs: 40000 });
    c.eq("(1) a send_media that ran with no viewer attached is reported sent", results().map(textOf), [{ status: "sent" }]);

    const viewer = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => viewer.close());
    viewer.send({ type: "chat", text: sendLine("second.png") });
    await viewer.expect(c, "(2) the next send_media reaches the viewer that is attached", (x) => x?.type === "media");
    await waitFor(() => results().length > 1, { what: "the second send_media result" });
    c.eq("(2) that viewer's only media frame is the second file, never the one sent while nobody was attached", mediaOf(viewer), [{ type: "media", chatId: sid, data: second.toString("base64"), mimeType: "image/png", fileName: "second.png" }]);
    c.eq("(3) neither media delivery is recorded: the chat history holds only the owner's three lines", (await R.chat()).map((m) => [m.author, m.text]), [["user", SLEEP], ["user", sendLine("first.png")], ["user", sendLine("second.png")]]);
  }),
];
