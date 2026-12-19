// B1 REST round 11, what the in-app owner chat socket receives for a companion's send_media (TS test companion-media-out-inapp, driven through the real tool and socket): WS /ws/companion/:sessionId and the send_media tool of a companion with a media-out grant.
import fs from "node:fs";
import path from "node:path";
import { Feed } from "../lib/feed.mjs";
import { wsProtocols } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { own } from "../lib/runner.mjs";

const CAP = 20 * 1024 * 1024;
const mediaOf = (f) => f.frames.filter((x) => x?.type === "media");

export default [
  own("ws-companion-send-media-pushes-one-media-frame-with-the-files-bytes-name-and-type-never-records-it-refuses-an-oversize-file", "send_media pushes one media frame to the attached owner chat carrying the file's exact bytes as base64, its own name or the one given and a type chosen by extension, writes nothing to the chat history, and an over-cap file pushes nothing", ["WS /ws/companion/:sessionId", "send_media", "GET /api/companion/messages/:sessionId"], async (c) => {
    const roots = c.makeRepo();
    const png = Buffer.from("89504e470d0a1a0a", "hex"), pdf = Buffer.from("%PDF-1.4 fake pdf bytes"), late = Buffer.from("late jpeg-ish bytes");
    fs.writeFileSync(path.join(roots, "shot.png"), png);
    fs.writeFileSync(path.join(roots, "report.pdf"), pdf);
    fs.writeFileSync(path.join(roots, "late.jpg"), late);
    const fd = fs.openSync(path.join(roots, "huge.bin"), "w");
    try { fs.writeSync(fd, Buffer.from("x"), 0, 1, CAP + 1); } finally { fs.closeSync(fd); }
    c.eq("(setup) the oversize file is over the 20 MiB cap by one byte plus the one written", fs.statSync(path.join(roots, "huge.bin")).size, CAP + 2);

    const R = await rig(c, [{ capability: "media-out", mode: "act", config: { roots: [roots] } }]);
    const sid = R.sid;
    const viewer = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => viewer.close());
    const historyBefore = await R.chat();

    const sentPng = await R.turn("send_media", { pathOrName: "shot.png" });
    c.eq("(1) a file inside the root is reported sent", sentPng, { status: "sent" });
    await viewer.expect(c, "(1) a media frame reaches the viewer", (x) => x?.type === "media");
    c.eq("(1) the viewer got exactly one media frame: this chat, the file's own name, image/png, and its exact bytes as base64", mediaOf(viewer), [{ type: "media", chatId: sid, data: png.toString("base64"), mimeType: "image/png", fileName: "shot.png" }]);

    const sentPdf = await R.turn("send_media", { pathOrName: path.join(roots, "report.pdf") });
    await viewer.expect(c, "(5) the pdf media frame reaches the viewer", (x) => x?.type === "media" && x.fileName === "report.pdf");
    const pdfFrame = mediaOf(viewer)[1];
    c.eq("(5) the same file by absolute path is reported sent and its frame carries the basename and a non-image type", [sentPdf, pdfFrame?.fileName, pdfFrame?.mimeType, pdfFrame?.mimeType?.startsWith("image/"), Buffer.from(pdfFrame?.data ?? "", "base64").equals(pdf)], [{ status: "sent" }, "report.pdf", "application/pdf", false, true]);

    const sentJpg = await R.turn("send_media", { pathOrName: "late.jpg" });
    await viewer.expect(c, "(1b) the jpg media frame reaches the viewer", (x) => x?.type === "media" && x.fileName === "late.jpg");
    const jpgFrame = mediaOf(viewer)[2];
    c.eq("(1b) a .jpg is reported sent and its frame is image/jpeg with its exact bytes", [sentJpg, jpgFrame?.mimeType, Buffer.from(jpgFrame?.data ?? "", "base64").equals(late)], [{ status: "sent" }, "image/jpeg", true]);

    const counted = mediaOf(viewer).length;
    const over = await R.turn("send_media", { pathOrName: "huge.bin" });
    c.eq("(3) the over-cap file is refused with the send-failed reason", over, { error: "couldn't deliver the file (send-failed)" });
    c.eq("(3) and no media frame followed it", mediaOf(viewer).length, counted);

    const history = await R.chat();
    const added = history.slice(historyBefore.length);
    c.eq("(2) the deliveries wrote nothing to the chat history beyond the owner lines that asked for them: every new row is an owner line, none carries a file", [history.slice(0, historyBefore.length), added.every((m) => m.author === "user" && m.text.startsWith("FAKE:MCP loom-orchestration send_media")), added.some((m) => m.text.includes(png.toString("base64")))], [historyBefore, true, false]);
  }),
];
