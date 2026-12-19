// B1 MCP round 3: request attachments through the MCP tools (TS test attachment-read-surfaces).
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { lead } from "../lib/surfaces.mjs";
import { S } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const walk = (v, fn, trail = "$") => {
  if (v === null || typeof v !== "object") return;
  for (const [k, x] of Object.entries(v)) { fn({ key: k, value: x, trail }); walk(x, fn, `${trail}.${k}`); }
};

export default [
  S("mcp-request-attachments-are-validated-on-ask-and-never-expose-their-paths-on-any-read-tool", "a manager's question_ask files a request with a valid image attachment and refuses a relative path and a path outside every allowed root with nothing filed, the Lead may attach to a notice, and question_pull, requests_list, task_request_get and the Auditor's requests_list carry the public attachment fields with no original path or stored name anywhere, while answering is unchanged", ["question_ask", "question_pull", "requests_list", "task_request_get"], async (c) => {
    const p = await c.project();
    const mgr = await c.manager(p);
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(png, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    const goodFile = path.join(p.repoPath, "mockup.png");
    fs.writeFileSync(goodFile, png);
    const outside = tempDir("ljr-att-out-");
    c._cleanup.push(outside);
    const outsideFile = path.join(outside, "secret.txt");
    fs.writeFileSync(outsideFile, "nope");
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): linked task", body: "b" })).json;
    const count = async () => (await c.api.get("/api/questions")).json.length;
    const leaks = (value, label) => {
      const found = [];
      walk(value, ({ key, value: x, trail }) => {
        if (key === "originalPath" || key === "storedFilename") found.push(`${trail}.${key}`);
        if (typeof x === "string" && (x.includes(goodFile) || x.includes(p.repoPath) || x.includes("mockup.png"))) found.push(`${trail}=${x}`);
      });
      c.eq(`${label} names neither the original path, the repo path nor the stored file name`, found, []);
    };

    const before = await count();
    const res = (await mgr.orch.call("question_ask", { type: "decision", title: "Review this mockup", body: "see attached", options: ["approve", "reject"], taskId: task.id, attachments: [{ path: goodFile, label: "Mockup v1" }] })).data;
    c.check("(A1) a valid attachment is accepted", !errOf(res) && typeof res.questionId === "string", JSON.stringify(res).slice(0, 300));
    const qid = res.questionId;
    c.eq("(A3) exactly one request was filed", (await count()) - before, 1);
    const row = (await c.api.get(`/api/questions/${qid}`)).json;
    c.check("(A4) the stored row carries one attachment with the derived label, kind and dimensions", row.attachments?.length === 1 && row.attachments[0].label === "Mockup v1" && row.attachments[0].kind === "image" && row.attachments[0].imageDimensions?.width === 640 && row.attachments[0].imageDimensions?.height === 480, JSON.stringify(row.attachments));
    leaks(row.attachments, "(A5) the stored attachment");

    const b0 = await count();
    const rel = (await mgr.orch.call("question_ask", { title: "Relative", body: "x", attachments: [{ path: "relative/mockup.png" }] })).data;
    c.check("(B1) a relative attachment path is refused as not absolute", /absolute/.test(errOf(rel)), JSON.stringify(rel));
    c.eq("(B2) nothing was filed for it", await count(), b0);
    const out = (await mgr.orch.call("question_ask", { title: "Outside-root test", body: "x", attachments: [{ path: outsideFile }] })).data;
    c.check("(C1) an attachment outside every allowed root is refused", /outside every allowed root/.test(errOf(out)), JSON.stringify(out));
    c.eq("(C2) nothing was filed for it", await count(), b0);

    const L = await lead(c);
    const homeRepo = L.home.project?.repoPath;
    c.check("(setup) the Lead's home project reports its repo path", typeof homeRepo === "string" && homeRepo.length > 0, JSON.stringify(L.home.project));
    const noticeFile = path.join(homeRepo, "judge-notice-attachment.png");
    fs.writeFileSync(noticeFile, png);
    c.onDone(() => { try { fs.rmSync(noticeFile, { force: true }); } catch { /* best-effort */ } });
    const d0 = await count();
    const notice = await L.call("question_ask", { type: "notice", title: "Deploy landed", body: "fyi", attachments: [{ path: noticeFile }] });
    c.check("(extra) the Lead's attachment from its home project, which lies under the data directory, is refused as never an allowed source", /resolves under LOOM_HOME/.test(errOf(notice)), JSON.stringify(notice).slice(0, 300));
    c.eq("(extra) and nothing was filed for it", await count(), d0);

    const dataDir = c.daemon.env.LOOM_HOME;
    const workDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}-projects`, L.homeProjectId);
    fs.mkdirSync(workDir, { recursive: true });
    c._cleanup.push(workDir);
    const workFile = path.join(workDir, "judge-notice-attachment.png");
    fs.writeFileSync(workFile, png);
    const accepted = await L.call("question_ask", { type: "notice", title: "Deploy landed", body: "fyi", attachments: [{ path: workFile }] });
    c.check("(D1) the Lead's question_ask accepts an attachment on a notice when the file lies in its home project's work directory", !errOf(accepted) && typeof accepted.questionId === "string", JSON.stringify(accepted).slice(0, 300));
    const noticeRow = (await c.api.get(`/api/questions/${accepted.questionId}`)).json;
    c.check("(D2) the notice carries one attachment", noticeRow.attachments?.length === 1 && noticeRow.attachments[0].kind === "image", JSON.stringify(noticeRow.attachments));
    const noticeLeaks = [];
    walk(noticeRow.attachments, ({ key, value, trail }) => {
      if (key === "originalPath" || key === "storedFilename") noticeLeaks.push(`${trail}.${key}`);
      if (typeof value === "string" && (value.includes(workFile) || value.includes(workDir) || (key !== "label" && value.includes("judge-notice-attachment.png")))) noticeLeaks.push(`${trail}=${value}`);
    });
    c.eq("(D2) the notice's attachment names neither key nor the original path or file name", noticeLeaks, []);

    const ans = await c.api.post(`/api/questions/${qid}/answer`, { chosenOption: "approve", note: "looks good" });
    c.status("(F) the human answers the request", ans, 200);
    const answered = (await c.api.get(`/api/questions/${qid}`)).json;
    c.check("(F) the answer flow is unchanged by the attachment", answered.chosenOption === "approve" && answered.note === "looks good", JSON.stringify(answered).slice(0, 300));

    const pulled = (await mgr.orch.call("question_pull", {})).data;
    const pulledItem = (pulled.questions ?? []).find((q) => q.questionId === qid);
    c.check("(E1) question_pull returns the answered request", !!pulledItem, JSON.stringify(pulled).slice(0, 300));
    c.check("(E2) question_pull carries the public attachment", pulledItem?.attachments?.length === 1 && pulledItem.attachments[0].label === "Mockup v1", JSON.stringify(pulledItem?.attachments));
    leaks(pulled, "(E3) the whole question_pull response");

    const listed = (await mgr.orch.call("requests_list", { includeConsumed: true })).data;
    const listedItem = (listed.items ?? []).find((q) => q.id === qid);
    c.check("(E4) the manager's requests_list carries the public attachment", listedItem?.attachments?.length === 1, JSON.stringify(listedItem?.attachments));
    leaks(listed, "(E5) the whole manager requests_list response");

    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const got = (await T.call("task_request_get", { id: qid, taskId: task.id })).data;
    c.check("(E6) task_request_get carries the public attachment", got?.attachments?.length === 1, JSON.stringify(got).slice(0, 300));
    leaks(got, "(E7) the whole task_request_get response");

    const auditAgent = await c.agent(p.id);
    const auditSess = await c.session(auditAgent.id, "auditor");
    const A = c.mcp(auditSess, "loom-audit");
    await A.init();
    const audited = (await A.call("requests_list", {})).data;
    const auditItem = (audited.items ?? []).find((q) => q.id === qid);
    c.check("(E8) the Auditor's cross-project requests_list carries the public attachment", auditItem?.attachments?.length === 1, JSON.stringify(audited).slice(0, 300));
    leaks(audited, "(E9) the whole Auditor requests_list response");
  }),
];
