import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 7553400c — an owner's Request answer `note` can never be consumed unreadable. HERMETIC, claude-free:
// a REAL Db + the REAL OrchestrationMcpRouter / gateway buildServer, no daemon, no network.
//
//   (A) question_pull of a 500k-char note: the inline result is a `[TRUNCATED n of m chars]` excerpt plus
//       `noteChars` and a `noteFile` in the CALLER's scratch dir holding the FULL text byte-identical (UTF-8,
//       multi-byte + astral chars), and the request is consumed only AFTER that file exists.
//   (B) a spill failure leaves the request 'answered' (un-consumed), says so, and a later pull succeeds;
//       a small answer in the same pull is still delivered.
//   (C) the non-consuming reads clamp: auditRequestItem (requests_list) + taskRequestGetItem (task_request_get);
//       task_request_get also spills the full text. A normal small note is byte-identical (no noteChars key).
//   (D) the human answer route refuses an over-cap note 413 (row stays pending) and accepts one at the cap.
// Run: 1) build (turbo builds shared first), 2) node test/request-note-bound.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-rnb-${Date.now()}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

import { requireHermeticEnv } from "./_guard.mjs";
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { sessionScratchDir } = await import("../dist/paths.js");
const { NOTE_INLINE_MAX_CHARS, REQUEST_ANSWER_NOTE_MAX_CHARS, auditRequestItem, taskRequestGetItem } = await import("../dist/mcp/questionTool.js");

function mkDb(name) {
  const dbFile = path.join(tmpHome, `${name}.db`);
  const db = new Db(dbFile);
  const now = new Date().toISOString();
  const projId = `${name}-proj`;
  const agentId = `${name}-agent`;
  const mgrId = `${name}-mgr`;
  db.insertProject({ id: projId, name: "RNB", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "t", startupPrompt: "", position: 0 });
  db.insertSession({
    id: mgrId, projectId: projId, agentId, engineSessionId: "eng-mgr", title: null, cwd: projId,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role: "manager",
  });
  return { dbFile, db, projId, agentId, mgrId };
}
function cleanup(e) {
  try { e.db.close(); } catch { /* ignore */ }
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(e.dbFile + ext, { force: true }); } catch { /* ignore */ } }
}
function insertAnswered(e, id, note, answeredAt = new Date().toISOString()) {
  e.db.insertQuestion({
    id, sessionId: e.mgrId, projectId: e.projId, title: `q-${id}`, body: "b", options: null,
    recommendation: null, state: "answered", chosenOption: null, note, createdAt: answeredAt, answeredAt, consumedAt: null,
  });
}
const parse = (r) => JSON.parse(r.content[0].text);
const bigNote = (n) => "aé€𝄞\nline ".repeat(Math.ceil(n / 9)).slice(0, n).replace(/[\ud800-\udbff]$/, "x");

try {
  // ============ (A) 500k note pulled without loss ============
  {
    const e = mkDb("a");
    const router = new OrchestrationMcpRouter(e.db, { purgeAnsweredQuestionNudges() {} });
    const server = router.buildServer(e.mgrId, "manager");
    const note = bigNote(500_000);
    insertAnswered(e, "q-a-big", note);
    const res = await server._registeredTools["question_pull"].handler({});
    const text = res.content[0].text;
    const out = JSON.parse(text);
    const q = out.questions[0];
    check("(A) fixture sanity: the stored note is 500k chars", e.db.getQuestion("q-a-big").note.length === note.length && note.length === 500_000);
    check("(A) the inline result is bounded (far under the 48k inline budget)", text.length < 30_000);
    check("(A) inline note is an excerpt with the TRUNCATED marker", q.note.includes(`[TRUNCATED ${NOTE_INLINE_MAX_CHARS} of 500000 chars`) && q.note.startsWith(note.slice(0, 100)));
    check("(A) noteChars reports the full length", q.noteChars === 500_000);
    check("(A) noteFile is inside the CALLER's own scratch dir", typeof q.noteFile === "string" && path.resolve(q.noteFile).startsWith(path.resolve(sessionScratchDir(e.mgrId)) + path.sep));
    check("(A) noteFile is byte-identical to the stored note (UTF-8)", fs.readFileSync(q.noteFile).equals(Buffer.from(note, "utf8")));
    check("(A) the request is consumed (and only now)", e.db.getQuestion("q-a-big").state === "consumed");
    cleanup(e);
  }

  // ============ (B) spill failure leaves it un-consumed ============
  {
    const e = mkDb("b");
    const router = new OrchestrationMcpRouter(e.db, { purgeAnsweredQuestionNudges() {} });
    const server = router.buildServer(e.mgrId, "manager");
    const pull = async () => parse(await server._registeredTools["question_pull"].handler({}));
    const note = bigNote(100_000);
    insertAnswered(e, "q-b-big", note, "2026-01-01T00:00:00.000Z");
    insertAnswered(e, "q-b-small", "tiny answer", "2026-01-01T00:00:01.000Z");
    // Block the spill: a FILE where the spill sub-directory has to be created.
    const scratch = sessionScratchDir(e.mgrId);
    fs.mkdirSync(scratch, { recursive: true });
    const blocker = path.join(scratch, "request-note-spills");
    fs.writeFileSync(blocker, "not a directory");
    const first = await pull();
    check("(B) the un-spillable big answer is NOT consumed", e.db.getQuestion("q-b-big").state === "answered");
    check("(B) it is not returned inline either", !first.questions.some((q) => q.questionId === "q-b-big"));
    check("(B) the result says so (names the id, NOT consumed)", typeof first.note === "string" && first.note.includes("q-b-big") && first.note.includes("NOT consumed"));
    check("(B) the small answer in the same pull is still delivered + consumed", first.questions.length === 1 && first.questions[0].note === "tiny answer" && e.db.getQuestion("q-b-small").state === "consumed");
    check("(B) normal small note carries no noteChars/noteFile (byte-identical shape)", !("noteChars" in first.questions[0]) && !("noteFile" in first.questions[0]));
    fs.rmSync(blocker, { force: true });
    const second = await pull();
    check("(B) once the spill works, the retry delivers it and consumes", second.questions.length === 1 && second.questions[0].questionId === "q-b-big" && e.db.getQuestion("q-b-big").state === "consumed");
    check("(B) the retried file is the full note", fs.readFileSync(second.questions[0].noteFile).equals(Buffer.from(note, "utf8")));
    cleanup(e);
  }

  // ============ (C) non-consuming reads clamp ============
  {
    const e = mkDb("c");
    const note = bigNote(465_000);
    insertAnswered(e, "q-c-big", note);
    insertAnswered(e, "q-c-small", "ship it");
    const bigQ = e.db.getQuestion("q-c-big");
    const audit = auditRequestItem({ ...bigQ, agentId: e.agentId, stale: false }, e.db);
    check("(C) requests_list item clamps note + adds noteChars", audit.note.length < NOTE_INLINE_MAX_CHARS + 200 && audit.note.includes("[TRUNCATED") && audit.noteChars === 465_000);
    check("(C) requests_list item stays small overall", JSON.stringify(audit).length < 20_000);
    const noFile = taskRequestGetItem(bigQ, e.db);
    check("(C) task_request_get without a session clamps (no file, nothing lost in the DB)", noFile.noteChars === 465_000 && noFile.noteFile === undefined && e.db.getQuestion("q-c-big").note === note);
    const got = taskRequestGetItem(bigQ, e.db, e.mgrId);
    check("(C) task_request_get spills the full text to the caller's scratch dir", got.noteChars === 465_000 && fs.readFileSync(got.noteFile).equals(Buffer.from(note, "utf8")));
    check("(C) task_request_get did not consume", e.db.getQuestion("q-c-big").state === "answered");
    const small = taskRequestGetItem(e.db.getQuestion("q-c-small"), e.db, e.mgrId);
    check("(C) a small note is byte-identical (no noteChars/noteFile)", small.note === "ship it" && !("noteChars" in small) && !("noteFile" in small));
    cleanup(e);
  }

  // ============ (D) the human answer route caps the note ============
  {
    const e = mkDb("d");
    const now = new Date().toISOString();
    for (const [id, type] of [["r-d-over", "input"], ["r-d-ok", "input"], ["r-d-perm", "permission"]]) {
      e.db.insertQuestion({
        id, sessionId: e.mgrId, projectId: e.projId, title: id, body: "b", options: null, recommendation: null,
        state: "pending", chosenOption: null, note: null, createdAt: now, answeredAt: null, consumedAt: null,
        ...(type === "permission" ? { type: "permission", permissionAction: "do x" } : {}),
      });
    }
    const stub = {};
    const app = await buildServer({
      db: e.db, pty: { enqueueStdin: () => ({ delivered: true }) }, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub,
      auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub,
    });
    try {
      const over = await app.inject({ method: "POST", url: "/api/questions/r-d-over/answer", payload: { note: "x".repeat(REQUEST_ANSWER_NOTE_MAX_CHARS + 1) } });
      check("(D) an over-cap note is refused 413 with a readable error", over.statusCode === 413 && /char/.test(JSON.parse(over.body).error));
      check("(D) the refused answer left the row pending", e.db.getQuestion("r-d-over").state === "pending");
      const overPerm = await app.inject({ method: "POST", url: "/api/questions/r-d-perm/answer", payload: { decision: "authorize", note: "x".repeat(REQUEST_ANSWER_NOTE_MAX_CHARS + 1) } });
      check("(D) a permission answer over the cap is refused too", overPerm.statusCode === 413 && e.db.getQuestion("r-d-perm").state === "pending");
      const atCap = "y".repeat(REQUEST_ANSWER_NOTE_MAX_CHARS);
      const ok = await app.inject({ method: "POST", url: "/api/questions/r-d-ok/answer", payload: { note: atCap } });
      check("(D) a note exactly at the cap is accepted and stored whole", ok.statusCode === 200 && e.db.getQuestion("r-d-ok").note === atCap);
    } finally {
      await app.close();
    }
    cleanup(e);
  }
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
