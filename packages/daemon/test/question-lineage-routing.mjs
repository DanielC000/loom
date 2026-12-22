import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card c1b61f2c regression: a Request's answer nudge and question_pull route by the asker's recycle
// LINEAGE, not by agent. Several live sessions (e.g. concurrent Platform Leads on a dev install) can share
// ONE agent; the agent-wide pull / `getLiveSessionForAgent` nudge let a sibling consume another lineage's
// answer. Agent scope remains only as the FALLBACK when the row's lineage has no live session (f88e91f0).
//
// HERMETIC, claude-free: a real Db + the real answer REST route (stub pty) + the real pull core.
//   (1) two live lineages on one agent, BOTH filing orders: each nudge goes to its own filer, each pull
//       consumes only its own row (the sibling's stays 'answered').
//   (2) a recycle chain A -> B -> C (A,B exited, C live), row still on A: nudge + pull reach C, never a
//       newer sibling D on the same agent.
//   (3) a HALTED recycle (predecessor + successor both live, link nulled): row stays on the predecessor,
//       which gets the nudge and the pull; the successor gets neither.
//   (3b) the same pair while still LINKED (settle window): nudge goes to the newest live tip (successor).
//   (4) fallback: lineage with no live session -> a live same-agent session (fresh respawn) pulls it.
//
// Run: 1) build, 2) node test/question-lineage-routing.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-qlr-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { pullQuestionsForAgent } = await import("../dist/mcp/questionTool.js");

const db = new Db(path.join(tmpHome, "qlr.db"));
const t0 = Date.now();
let tick = 0;
const iso = () => new Date(t0 + (tick++) * 1000).toISOString();
const projId = "qlr-proj", agentId = "qlr-agent";
let seq = 0;

const mkSession = (id, over = {}) => db.insertSession({
  id, projectId: projId, agentId, engineSessionId: `eng-${id}`, title: null, cwd: projId,
  processState: "live", resumability: "resumable", busy: false, createdAt: iso(), lastActivity: iso(),
  lastError: null, role: "manager", ...over,
});
const ask = (sessionId) => {
  const id = `qlr-q${++seq}`;
  db.insertQuestion({
    id, sessionId, projectId: projId, title: `T-${id}`, body: "b", options: null, recommendation: null,
    state: "pending", chosenOption: null, note: null, createdAt: iso(), answeredAt: null, consumedAt: null,
  });
  return id;
};
const enqueued = [];
const stubPty = { enqueueStdin: (sessionId, text) => { enqueued.push({ sessionId, text }); return { delivered: true }; } };
const stub = {};
const app = await buildServer({
  db, pty: stubPty, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub,
  userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub,
});
const answer = async (qid) => {
  enqueued.length = 0;
  const r = await app.inject({ method: "POST", url: `/api/questions/${qid}/answer`, payload: { note: "go" } });
  return { ok: r.statusCode === 200, nudgedTo: enqueued.filter((e) => e.text.includes(`T-${qid}`)).map((e) => e.sessionId) };
};
const pull = (callerId) => pullQuestionsForAgent(db, agentId, new Date().toISOString(), callerId).items.map((i) => i.questionId);

try {
  const now = new Date().toISOString();
  db.insertProject({ id: projId, name: "QLR", repoPath: projId, vaultPath: projId, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: agentId, projectId: projId, name: "Lead", startupPrompt: "BRIEF", position: 0 });

  // --- (1) two live lineages on one agent, both filing orders ---
  for (const [tag, firstIsOlder] of [["A-files-first", true], ["B-files-first", false]]) {
    const a = `qlr-${tag}-a`, b = `qlr-${tag}-b`;
    mkSession(a); mkSession(b); // b is the NEWER session (getLiveSessionForAgent's pick)
    const [first, second] = firstIsOlder ? [a, b] : [b, a];
    const q1 = ask(first), q2 = ask(second);
    const r1 = await answer(q1), r2 = await answer(q2);
    check(`(1 ${tag}) nudge for ${q1} reaches its own filer`, r1.ok && r1.nudgedTo.length === 1 && r1.nudgedTo[0] === first);
    check(`(1 ${tag}) nudge for ${q2} reaches its own filer`, r2.ok && r2.nudgedTo.length === 1 && r2.nudgedTo[0] === second);
    const gotSecond = pull(second);
    check(`(1 ${tag}) ${second}'s pull consumes only its own row`, gotSecond.length === 1 && gotSecond[0] === q2);
    check(`(1 ${tag}) the sibling's row is still 'answered' after that pull`, db.getQuestion(q1).state === "answered");
    const gotFirst = pull(first);
    check(`(1 ${tag}) ${first}'s pull then gets its own row`, gotFirst.length === 1 && gotFirst[0] === q1);
    db.setProcessState(a, "exited"); db.setProcessState(b, "exited");
  }

  // --- (2) chain A -> B -> C, question filed in A's settle window (stays on A); newer sibling D live ---
  mkSession("qlr-c2-a", { processState: "exited" });
  mkSession("qlr-c2-b", { processState: "exited", recycledFrom: "qlr-c2-a", gen: 1 });
  mkSession("qlr-c2-c", { recycledFrom: "qlr-c2-b", gen: 2 });
  mkSession("qlr-c2-d"); // sibling lineage, NEWER than C
  const q2c = ask("qlr-c2-a");
  const r2c = await answer(q2c);
  check("(2) chain nudge reaches the lineage's live tip C (not newer sibling D)", r2c.nudgedTo.length === 1 && r2c.nudgedTo[0] === "qlr-c2-c");
  check("(2) sibling D's pull does NOT consume the chain's row", pull("qlr-c2-d").length === 0 && db.getQuestion(q2c).state === "answered");
  const got2c = pull("qlr-c2-c");
  check("(2) C's pull consumes the row filed on A", got2c.length === 1 && got2c[0] === q2c);
  db.setProcessState("qlr-c2-c", "exited"); db.setProcessState("qlr-c2-d", "exited");

  // --- (3) HALTED recycle: predecessor P and successor F both live, link nulled; row on P ---
  mkSession("qlr-h-p");
  mkSession("qlr-h-f", { recycledFrom: null, gen: 1 });
  const q3 = ask("qlr-h-p");
  const r3 = await answer(q3);
  check("(3) halted: the predecessor (row owner) gets the nudge", r3.nudgedTo.length === 1 && r3.nudgedTo[0] === "qlr-h-p");
  check("(3) halted: the successor's pull does not consume it", pull("qlr-h-f").length === 0 && db.getQuestion(q3).state === "answered");
  const got3 = pull("qlr-h-p");
  check("(3) halted: the predecessor's pull consumes it", got3.length === 1 && got3[0] === q3);
  db.setProcessState("qlr-h-p", "exited"); db.setProcessState("qlr-h-f", "exited");

  // --- (3b) same pair still LINKED (settle window): nudge goes to the newest live tip ---
  mkSession("qlr-l-p");
  mkSession("qlr-l-f", { recycledFrom: "qlr-l-p", gen: 1 });
  const q3b = ask("qlr-l-p");
  const r3b = await answer(q3b);
  check("(3b) linked pair: nudge goes to the successor tip", r3b.nudgedTo.length === 1 && r3b.nudgedTo[0] === "qlr-l-f");
  const got3b = pull("qlr-l-f");
  check("(3b) linked pair: the successor can pull it", got3b.length === 1 && got3b[0] === q3b);
  db.setProcessState("qlr-l-p", "exited"); db.setProcessState("qlr-l-f", "exited");

  // --- (4) fallback: the row's lineage has no live session -> any live same-agent session ---
  mkSession("qlr-f-dead", { processState: "exited" });
  mkSession("qlr-f-live");
  const q4 = ask("qlr-f-dead");
  const r4 = await answer(q4);
  check("(4) fallback: nudge reaches the live same-agent session", r4.nudgedTo.length === 1 && r4.nudgedTo[0] === "qlr-f-live");
  const got4 = pull("qlr-f-live");
  check("(4) fallback: a fresh (non-recycle) successor pulls the dead predecessor's row", got4.length === 1 && got4[0] === q4);
} finally {
  await app.close();
  try { db.close(); } catch { /* ignore */ }
  cleanupPathSync(tmpHome);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — answer nudges and question_pull route by recycle lineage; a sibling live lineage on the same agent never receives or consumes another's answer; agent scope is only the no-live-lineage fallback."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
