// Remote-origin vault and attachment serving: header-bearer auth, bytes and headers, HEAD size, and the PDF / SVG hardening, through a trusted-proxy listener.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { startRemote } from "../lib/remote.mjs";

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(120, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56, 9)]);
const BIN = Buffer.from(Array.from({ length: 4242 }, (_, i) => (i * 31) % 251));
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
const enc = encodeURIComponent;

export default [
  own("e2e-gateway-remote-vault-and-attachments", "vault raw files and request attachments are refused without a gateway token and served with exact bytes and hardening headers with one; HEAD sizes without a body", ["GET /api/projects/:id/vault/raw", "HEAD /api/projects/:id/vault/raw", "GET /api/questions/:id/attachments/:attachmentId", "gateway token auth"], async (c) => {
    const vault = c.makeRepo();
    fs.writeFileSync(path.join(vault, "doc.pdf"), PDF);
    fs.writeFileSync(path.join(vault, "pic.png"), PNG);
    fs.writeFileSync(path.join(vault, "opaque.bin"), BIN);
    fs.writeFileSync(path.join(vault, "evil.svg"), SVG);
    const p = await c.project(c.uniq("rv"), { repoPath: c.makeRepo(), vaultPath: vault });
    const note = path.join(p.repoPath, "note.txt");
    fs.writeFileSync(note, "remote attachment text\n");
    const pngFile = path.join(p.repoPath, "shot.png");
    fs.writeFileSync(pngFile, PNG);
    const r = await startRemote(c);
    const mgr = await c.manager(p);
    const asked = (await mgr.orch.call("question_ask", { title: "att", body: "b", type: "input", attachments: [{ path: note }, { path: pngFile }] })).data;
    const row = (await c.api.get(`/api/questions/${asked.questionId}`)).json;
    const attUrl = `/api/questions/${asked.questionId}/attachments/${row.attachments[0].id}`;
    const raw = (f) => `/api/projects/${p.id}/vault/raw?path=${enc(f)}`;

    for (const [label, url] of [["vault raw", raw("pic.png")], ["attachment", attUrl]]) {
      const res = await r.req(url, { token: null });
      c.eq(`${label}: a credential-less load is a 401 with the token-required code`, [res.status, res.json?.code], [401, "gateway-token-required"]);
      c.check(`${label}: and no file bytes leaked into the refusal`, !res.text.includes("PNG") && !res.text.includes("remote attachment"), res.text.slice(0, 80));
      const q = await r.req(`${url}${url.includes("?") ? "&" : "?"}token=${r.secret}`, { token: null });
      c.eq(`${label}: a ?token= query is not a credential on a plain HTTP route`, q.status, 401);
    }

    const png = await r.req(raw("pic.png"));
    c.eq("an image is served byte-exact with its own type", [png.status, png.headers["content-type"], png.raw.equals(PNG)], [200, "image/png", true]);
    c.eq("non-PDF raw files carry the sandbox CSP and nosniff", [png.headers["content-security-policy"], png.headers["x-content-type-options"]], ["sandbox; default-src 'none'", "nosniff"]);
    const bin = await r.req(raw("opaque.bin"));
    c.eq("an opaque binary is byte-exact (not the ~20-byte 401 body)", [bin.status, bin.raw.length, bin.raw.equals(BIN)], [200, BIN.length, true]);
    const head = await r.req(raw("opaque.bin"), { method: "HEAD" });
    c.eq("HEAD sizes the file with no body", [head.status, head.headers["content-length"], head.raw.length], [200, String(BIN.length), 0]);
    const headNoTok = await r.req(raw("opaque.bin"), { method: "HEAD", token: null });
    c.eq("HEAD needs the token too", headNoTok.status, 401);

    const svg = await r.req(raw("evil.svg"));
    c.check("a scriptable SVG is never served inline: it is a forced download under the sandbox CSP", svg.status === 200 && /^attachment/.test(svg.headers["content-disposition"] ?? "") && svg.headers["content-security-policy"] === "sandbox; default-src 'none'", JSON.stringify(svg.headers));

    const pdfEmbed = await r.req(raw("doc.pdf"), { headers: { "sec-fetch-dest": "object" } });
    c.eq("a PDF embed gets the real bytes as application/pdf with no sandbox CSP and no forced download", [pdfEmbed.status, pdfEmbed.headers["content-type"], pdfEmbed.raw.subarray(0, 8).toString(), pdfEmbed.headers["content-security-policy"], pdfEmbed.headers["content-disposition"], pdfEmbed.headers.vary], [200, "application/pdf", "%PDF-1.4", undefined, undefined, "Sec-Fetch-Dest"]);
    const pdfNav = await r.req(raw("doc.pdf"), { headers: { "sec-fetch-dest": "document" } });
    c.eq("the same PDF opened as a top-level document is a download", [pdfNav.status, pdfNav.headers["content-disposition"]], [200, "attachment"]);
    const pdfDefault = await r.req(raw("doc.pdf"));
    c.eq("with no Sec-Fetch-Dest there is no forced download", pdfDefault.headers["content-disposition"], undefined);

    c.eq("a traversal path is a 404, never a file", (await r.req(raw("../../etc/hostname"))).status, 404);
    c.eq("a missing file is a 404", (await r.req(raw("nope.png"))).status, 404);

    const att = await r.req(attUrl);
    c.eq("the attachment is served with its bytes as a download under the strict policy", [att.status, att.text, att.headers["content-security-policy"], /^attachment/.test(att.headers["content-disposition"] ?? "")], [200, "remote attachment text\n", "sandbox; default-src 'none'", true]);
    const imgRow = row.attachments[1];
    c.eq("the manifest classifies the PNG as an image with its byte size", [imgRow.kind, imgRow.sizeBytes], ["image", PNG.length]);
    const img = await r.req(`/api/questions/${asked.questionId}/attachments/${imgRow.id}`);
    c.eq("an image attachment is served byte-exact as image/png, inline, under the strict policy", [img.status, img.headers["content-type"], img.raw.equals(PNG), img.headers["content-disposition"], img.headers["content-security-policy"]], [200, "image/png", true, undefined, "sandbox; default-src 'none'"]);
    const attHead = await r.req(attUrl, { method: "HEAD" });
    c.eq("attachment HEAD: headers only", [attHead.status, attHead.headers["content-length"], attHead.raw.length], [200, String("remote attachment text\n".length), 0]);
    const opened = await r.req(`${attUrl}/opened`, { method: "POST", body: {} });
    c.check("the open-tracking stamp is a Tier-1 write: a token holder may stamp it", opened.status === 200 && typeof opened.json?.openedAt === "string", `${opened.status} ${opened.text}`);
    c.eq("a vault WRITE stays refused to a token holder", (await r.req(`/api/projects/${p.id}/vault/file`, { method: "PUT", body: { path: "x.md", content: "x" } })).status, 403);
  }),
];
