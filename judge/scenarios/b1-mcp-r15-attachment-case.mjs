// B1 MCP round 15: on Windows an attachment path equal to the project's repository with its case flipped is read as that root, not as a path outside every allowed root (the case fold of comparisonKey in the lexical root check of mcp/attachments.ts).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("mcp-a-request-attachment-named-with-its-path-case-flipped-is-read-as-the-same-root-on-windows", "question_ask accepts an image attachment under the project's repository named exactly as it is on disk, filing one request with the stored label and the PNG's dimensions, and refuses the repository directory itself, named in its exact spelling, as a root itself in those whole words, and on Windows the same for its upper-case spelling; elsewhere the upper-case spelling is a different path and is not asserted", ["question_ask"], async (c) => {
    const p = await c.project();
    const mgr = await c.manager(p);
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(png, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    const file = path.join(p.repoPath, "case-mockup.png");
    fs.writeFileSync(file, png);
    const ask = async (title, attachPath, label) => (await mgr.orch.call("question_ask", { type: "decision", title, body: "see attached", options: ["approve", "reject"], attachments: [{ path: attachPath, label }] })).data;
    const shape = async (res) => {
      const row = (await c.api.get(`/api/questions/${res.questionId}`)).json;
      return row.attachments?.map((a) => [a.label, a.kind, a.imageDimensions?.width, a.imageDimensions?.height]);
    };

    const exact = await ask("Exact spelling", file, "Exact");
    c.eq("(1) the file named exactly as it is on disk is accepted and stored with its label, kind and dimensions", [errOf(exact), await shape(exact)], ["", [["Exact", "image", 640, 480]]]);

    const rootRefusal = (spelled) => `attachments[0]: attachment path is a root itself, not a file inside one: ${spelled}`;
    c.eq("(2) naming the repository directory itself is refused whole as a root itself", errOf(await ask("Root as it is", p.repoPath, "Root")), rootRefusal(p.repoPath));

    if (process.platform !== "win32") {
      c.skip("(3) the upper-case spelling of the repository path is read as the repository itself", "on a case-sensitive filesystem the upper-case spelling is a different path");
      return;
    }
    const flipped = p.repoPath.toUpperCase();
    c.eq("(setup) the upper-case spelling names the same directory on this filesystem and is a different string", [fs.existsSync(flipped), flipped !== p.repoPath], [true, true]);
    c.eq("(3) the upper-case spelling of the repository directory is refused whole in the same words, naming the path as given", errOf(await ask("Root upper-case", flipped, "Root")), rootRefusal(flipped));
  }),
];
