// B1 pty round 4: what the note a manager gets when a request is answered carries about the cards waiting on it (TS test request-answered-trigger-notice).
// The manager is idle, so the note reaches the fake engine as a turn of its own and its text is read from there.
import { waitFor } from "../lib/client.mjs";
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const TRIGGER = "[loom:deferred-trigger]";
const REJECTED = "[loom:merge-rejected]";
const GATE_FAILED = "[loom:gate-failed]";
const GATE_DONE = "[loom:gate-done]";
// A gate that, after `ms`, files the same run-summary row the project's own test runner files (keyed by the op id the daemon gave it, in the gate-timing file of its own data directory) and fails naming one test file.
const failingGate = (ms) => `node -e "const fs=require('fs'),path=require('path');const run=()=>{const dir=path.join(process.env.LOOM_HOME,'gate-timing');fs.mkdirSync(dir,{recursive:true});fs.appendFileSync(path.join(dir,'daemon-per-file-timing.ndjson'),JSON.stringify({kind:'run-summary',opId:process.env.LOOM_GATE_OP_ID,poolSize:1,testCount:1,executedCount:1,failedCount:1,durationMs:5,failedNames:['widget.spec.js']})+'\\n');console.error('FAIL widget.spec.js > renders');process.exit(1)};setTimeout(run,${ms})"`;
const readyWorker = async (c, mgr, title, gate) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("(setup) the project's gate command is set", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { gateCommand: gate } }), 200);
  c.commitIn(w.worktreePath, `${w.id.slice(0, 8)}.txt`, "change\n", title);
  return w;
};
const bindCard = async (c, mgr, key) => {
  const tasks = c.mcp(mgr.sess, "loom-tasks");
  await tasks.init();
  const t = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): watching widget.spec.js", body: "judge body" })).json;
  const r = await tasks.call("tasks_update", { id: t.id, deferredUntilEvent: { kind: "gate-fail-naming", key } });
  c.check("(setup) the watching card's trigger is stored", !r.isError && r.data?.deferredUntilEvent?.key === key, JSON.stringify(r.data).slice(0, 300));
  return t.id;
};

export default [
  S("pty-answering-a-request-tells-the-manager-which-deferred-cards-wait-on-exactly-that-request", "when a human answers a request, the manager's answer note carries one deferred-trigger line for each card whose deferredUntilEvent is request-answered with that request's id, two lines for two such cards, none naming a card bound to another request or to the same key under another event kind, and no deferred-trigger line at all when no card is bound to the answered request", ["POST /api/questions/:id/answer", "tasks_update", "question_ask"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const tasks = c.mcp(mgr.sess, "loom-tasks");
    await tasks.init();
    const ask = async (title) => (await mgr.orch.call("question_ask", { title, body: "judge body" })).data.questionId;
    const answered = await ask("Judge ship v2?");
    const pending = await ask("Judge roll back?");
    const unbound = await ask("Judge rename the flag?");
    const card = async (title, deferredUntilEvent) => {
      const t = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body" })).json;
      const r = await tasks.call("tasks_update", { id: t.id, deferredUntilEvent });
      c.check(`(setup) ${title}: the trigger is stored`, !r.isError && r.data?.deferredUntilEvent?.key === deferredUntilEvent.key, JSON.stringify(r.data).slice(0, 300));
      return t.id;
    };
    const first = await card("feat(judge): waits on the answered request", { kind: "request-answered", key: answered });
    const second = await card("feat(judge): also waits on the answered request", { kind: "request-answered", key: answered });
    const sibling = await card("feat(judge): waits on another request", { kind: "request-answered", key: pending });
    const wrongKind = await card("feat(judge): same key, other event kind", { kind: "gate-fail-naming", key: answered });

    const answer = async (qid, title) => {
      const before = c.promptsOf(mgr.sess.id).length;
      c.status(`(setup) request ${qid} is answered`, await c.api.post(`/api/questions/${qid}/answer`, { note: "go ahead" }), 200);
      await waitFor(() => c.promptsOf(mgr.sess.id).slice(before).some((t) => t.includes(`Your question "${title}" was answered`)), { what: "the answer note reaching the manager", timeoutMs: 40000 });
      await c.idle(mgr.sess.id);
      const turns = c.promptsOf(mgr.sess.id).slice(before);
      c.eq(`the answer note for "${title}" reached the manager exactly once`, notesOf(turns, `Your question "${title}" was answered`).length, 1);
      return turns;
    };
    c.eq("(setup) the other request is still pending before anything is answered", (await c.api.get(`/api/questions/${pending}`)).json.state, "pending");
    const turns = await answer(answered, "Judge ship v2?");
    c.eq("answering one request leaves the other pending", (await c.api.get(`/api/questions/${pending}`)).json.state, "pending");
    const lines = notesOf(turns, TRIGGER);
    c.eq("the answer note carries one trigger line for each of the two cards bound to that request, each naming the request and its card", [lines.length, lines.some((l) => l.includes(`request ${answered} was just answered; card ${first} `)), lines.some((l) => l.includes(`request ${answered} was just answered; card ${second} `))], [2, true, true]);
    const whole = turns.join("\n");
    c.eq("nothing in the whole answer turn names the card bound to another request or the card bound to the same key under another event kind", [whole.includes(sibling), whole.includes(wrongKind)], [false, false]);
    c.check("each line is a pointer, not a release: it tells the manager to read the card's deferred reason in full", lines.every((l) => l.includes("Read its deferredReason IN FULL")), JSON.stringify(lines).slice(0, 400));

    const ownTurns = await answer(pending, "Judge roll back?");
    const own = notesOf(ownTurns, TRIGGER);
    const ownWhole = ownTurns.join("\n");
    c.eq("(control) once its own request is answered, the card bound to it is named, alone, and nothing in the whole answer turn names the first request's cards", [own.length, own.some((l) => l.includes(`card ${sibling} `)), ownWhole.includes(first) || ownWhole.includes(second)], [1, true, false]);
    const plain = await answer(unbound, "Judge rename the flag?");
    c.eq("the note for a request no card is bound to is delivered with no trigger line at all", [plain.some((t) => t.includes("Judge rename the flag?")), notesOf(plain, TRIGGER).length], [true, 0]);
  }),

  S("pty-failing-gate-notes-carry-a-trigger-line-for-a-card-watching-the-failing-test-file-and-no-line-where-none-watches", "a merge whose gate fails naming widget.spec.js sends the manager a rejection note carrying one deferred-trigger line naming that file and the card watching it, with the pointer and retention wording, a worker's self-check that fails late the same way sends the worker a gate-failed note carrying that line too, and the same failure in a project where no card watches it carries no trigger line", ["worker_merge_confirm", "run_gate", "tasks_update"], async (c) => {
    const mgr = await c.manager();
    const card = await bindCard(c, mgr, "widget.spec.js");
    const decoy = await bindCard(c, mgr, "other.spec.js");
    const watched = await readyWorker(c, mgr, "feat(judge): merge fails on the watched file", failingGate(0));
    const r = (await soloVerdictOfOp(c.api, watched.id));
    c.eq("(setup) the merge is refused by the gate", [r.merged, r.reason], [false, "build gate failed"]);
    const note = await waitFor(() => notesOf(c.promptsOf(mgr.sess.id), REJECTED).find((n) => n.includes(watched.id)), { what: "the rejection note", timeoutMs: 40000 });
    await afterQueued(c, mgr.sess.id);
    c.eq("exactly one rejection note names that worker once everything queued behind it has been delivered", notesOf(c.promptsOf(mgr.sess.id), REJECTED).filter((n) => n.includes(watched.id)).length, 1);
    const lines = notesOf([note], TRIGGER);
    c.eq("the rejection note carries one trigger line naming the failing file and the watching card", [lines.length, lines[0]?.includes("this red names widget.spec.js; card " + card + " is deferred ON THIS EXACT EVENT")], [1, true]);
    c.eq("nothing in the whole rejection note names the card watching a different test file", note.includes(decoy), false);
    c.check("the line is a pointer with the retention wording: a red naming a listed file is not itself a specimen, and the logs are bounded by size and count, never by elapsed time", ["Read its deferredReason IN FULL", "not itself a specimen", "never by elapsed time"].every((s) => (lines[0] ?? "").includes(s)), lines[0]);

    const late = await readyWorker(c, mgr, "feat(judge): self check fails late on the watched file", failingGate(14000));
    const run = (await (await late.mcp()).call("run_gate", {})).data;
    c.check("(setup) the slow self-check does not answer a verdict at once", !!run.opId && run.passed === undefined, JSON.stringify(run).slice(0, 300));
    const nudge = await waitFor(() => notesOf(c.promptsOf(late.id), GATE_FAILED)[0], { what: "the failure note reaching the worker", timeoutMs: 90000 });
    await afterQueued(c, late.id);
    c.eq("exactly one gate completion note, of either tag, reached the worker once everything queued behind it has been delivered", notesOf(c.promptsOf(late.id), GATE_FAILED).length + notesOf(c.promptsOf(late.id), GATE_DONE).length, 1);
    const nudgeLines = notesOf([nudge], TRIGGER);
    c.eq("the worker's gate-failed note names the op id and carries one trigger line naming the file and the card", [nudge.includes(run.opId), nudgeLines.length, nudgeLines[0]?.includes("this red names widget.spec.js; card " + card + " is deferred ON THIS EXACT EVENT")], [true, 1, true]);

    const other = await c.manager();
    const bare = await readyWorker(c, other, "feat(judge): same failure, nobody watching", failingGate(0));
    const rb = (await soloVerdictOfOp(c.api, bare.id));
    c.eq("(setup) the same failure refuses the merge in a project with no watching card", [rb.merged, rb.reason], [false, "build gate failed"]);
    const bareNote = await waitFor(() => notesOf(c.promptsOf(other.sess.id), REJECTED).find((n) => n.includes(bare.id)), { what: "the rejection note of the project with no watching card", timeoutMs: 40000 });
    await afterQueued(c, other.sess.id);
    c.eq("exactly one rejection note names that worker, it names the failure and the untouched canonical repo and carries no trigger line", [notesOf(c.promptsOf(other.sess.id), REJECTED).filter((n) => n.includes(bare.id)).length, bareNote.includes("build gate failed"), bareNote.includes("canonical repo untouched, worktree retained"), bareNote.includes(TRIGGER)], [1, true, true, false]);
  }),
];
