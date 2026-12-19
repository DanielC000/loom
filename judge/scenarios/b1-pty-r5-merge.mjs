// B1 pty round 5: a merge whose own gate lands the branch out of band (TS tests merge-reject-notify-suppress, merge-confirm-completion-nudge).
// The gate is a real node command that squash-merges the worker's branch into the canonical repo itself and then exits 1.
import { afterQueued, notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { soloVerdictOfOp } from "../lib/verdict-of-op.mjs";

const REJECTED = "[loom:merge-rejected]";
const FAIL = `node -e "console.error('plain red');process.exit(1)"`;
// Run in the worker's worktree: a planted landing, a plain git squash of the worktree's own branch into the canonical repo whose commit ends in a Loom-Worker-Branch
// trailer paragraph (the shape of a squash landing), then a failure like a stale client-timeout retry would give.
const landThenFail = (repo) => `node -e "const cp=require('child_process');const g=(d,...a)=>cp.execFileSync('git',['-C',d,...a],{encoding:'utf8'}).trim();const br=g('.','rev-parse','--abbrev-ref','HEAD');const r='${repo.replaceAll("\\", "/")}';g(r,'merge','--squash',br);g(r,'-c','user.name=judge','-c','user.email=judge@example.invalid','commit','-m','feat(judge): landed by hand','-m','Loom-Worker-Branch: '+br);console.error('red after landing');process.exit(1)"`;
const readyWorker = async (c, mgr, title, gate) => {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.status("(setup) the project's gate command is set", await c.api.patch(`/api/projects/${mgr.p.id}/config`, { orchestration: { gateCommand: gate } }), 200);
  c.commitIn(w.worktreePath, `${w.id.slice(0, 8)}.txt`, "change\n", title);
  return w;
};
const rejectionsOf = async (c, mgr, id) => ((await mgr.orch.call("events_search", { sessionId: mgr.sess.id, kind: ["merge_rejected"], limit: 50 })).data.events ?? []).filter((e) => JSON.stringify(e).includes(id));

export default [
  S("pty-merge-whose-gate-lands-the-branch-itself-and-fails-records-the-rejection-but-tells-the-manager-nothing", "a merge whose gate squash-merges the worker's branch into the canonical repo itself and then exits 1 is still answered merged false for a failed gate, files one merge_rejected event marked suppressed and answers notified false, and the manager is sent no rejection note for that worker, while the same plain red for another worker sends its note, files an event that is not suppressed and answers notified true", ["worker_merge_confirm", "events_search"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const landed = await readyWorker(c, mgr, "feat(judge): branch landed by its own gate", landThenFail(mgr.p.repoPath));
    const r = (await soloVerdictOfOp(c.api, landed.id));
    c.eq("the merge is refused for a failed gate, with nobody notified", [r.merged, r.reason, r.notified], [false, "build gate failed", false]);
    const events = await rejectionsOf(c, mgr, landed.id);
    c.eq("one merge_rejected event is recorded for the worker and it is marked suppressed, with the gate as its reason", [events.length, events[0]?.detail?.reason, events[0]?.detail?.suppressed], [1, "gate", true]);

    const plain = await readyWorker(c, mgr, "feat(judge): plain red gate", FAIL);
    const rp = (await soloVerdictOfOp(c.api, plain.id));
    c.eq("(control) a plain red for another worker is refused and reports the manager notified", [rp.merged, rp.reason, rp.notified], [false, "build gate failed", true]);
    await afterQueued(c, mgr.sess.id);
    const notes = notesOf(c.promptsOf(mgr.sess.id), REJECTED);
    c.eq("the manager got one rejection note for the plain red and none naming the worker whose gate landed its own branch", [notes.filter((n) => n.includes(plain.id)).length, notes.filter((n) => n.includes(landed.id)).length], [1, 0]);
    const control = await rejectionsOf(c, mgr, plain.id);
    c.eq("the plain red's event is not marked suppressed", [control.length, control[0]?.detail?.suppressed ?? false], [1, false]);
  }),
];
