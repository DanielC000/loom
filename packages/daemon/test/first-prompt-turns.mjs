// Whose turn a transcript records, and a manager that is down (card 96c8bd32). A written first prompt that was
// not taken goes back into the queue; a user turn that follows may be somebody else's. Fake pty.
import { finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import {
  makeWorld, check, exitCode, waitUntil, reach, reboot, settle, spawnWorker, takeTurn, got, row, alerts, typedOn,
  transcriptFile, SENTINEL, LOST, UNCHECKED, TAG,
} from "./_first-prompt-fixture.mjs";

const userTurn = (w, s, content) => fs.appendFileSync(transcriptFile(s.worktreePath, w.db.getSession(s.id).engineSessionId),
  JSON.stringify({ type: "user", message: { role: "user", content }, timestamp: new Date().toISOString() }) + "\n");

/** A kickoff typed, never confirmed and queued again; then a turn that is not its own. */
async function otherTurn(w, who) {
  const s = await spawnWorker(w, `other turn, ${who}`);
  await reach(w, s, { write: true });
  const host = w.host;
  await waitUntil(() => host.getPersistablePendingSnapshot(s.id).texts.some((t) => t.includes(SENTINEL)), { label: "kickoff queued again", timeoutMs: 40000 });
  if (who === "a manager's message") {
    w.svc.messageWorker("mgr-a", s.id, "an extra note");
    await takeTurn(w, s.id, "an extra note");
  } else {
    const eng = w.db.getSession(s.id).engineSessionId;
    w.host.writeStdin(s.id, "an extra note\r");
    w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: "an extra note" });
    w.host.deliverHook(s.id, { hook_event_name: "Stop", session_id: eng });
  }
  userTurn(w, s, "an extra note");
  return s;
}

for (const who of ["a manager's message", "a person typing"]) {
  for (const bootPath of ["intent", "crash"]) {
    const w = await makeWorld();
    const s = await otherTurn(w, who);
    check(`${who}, ${bootPath}: control, the record is still waiting`, row(w, s.id)?.state === "given" && !!row(w, s.id)?.written_at, row(w, s.id));
    await reboot(w, { path: bootPath });
    const replayed = w.host.sent.filter(([to, t]) => to === s.id && t.includes(SENTINEL)).length;
    const said = got(w, s.id);
    // Neither a manager's message nor a person's own line takes the queued kickoff (card 8ce9aece), so a restart
    // intent carries it. A crash loses the queue.
    if (bootPath === "intent") {
      check(`${who}, ${bootPath}: the queued kickoff is replayed, not read as arrived`, replayed === 1 && !!row(w, s.id), { replayed, row: row(w, s.id) });
      check(`${who}, ${bootPath}: and nothing is claimed while it can be delivered`, !TAG.test(said) && !TAG.test(got(w, "mgr-a")), said);
    } else {
      check(`${who}, ${bootPath}: unchecked, never arrived and never lost`, row(w, s.id)?.state === "unchecked" && said.includes(UNCHECKED) && !said.includes(LOST), { said, row: row(w, s.id) });
      check(`${who}, ${bootPath}: the manager hears of it`, got(w, "mgr-a").includes(s.id), got(w, "mgr-a"));
    }
    w.db.close();
  }
}

// ── the ordinary case: the only turn is the kickoff's own, unconfirmed: it arrived ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "own turn");
  await reach(w, s, { t: "userturn", write: true });
  await reboot(w, { path: bootPath });
  check(`own turn only, ${bootPath}: arrived, and nobody is told`, !row(w, s.id) && !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), { row: row(w, s.id), said: got(w, s.id) });
  w.db.close();
}

// ── a notice queued for a manager that is down holds nothing back ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "manager down");
  await reach(w, s);
  await w.stopProcess(s.id);
  w.svc.resume("mgr-a");
  w.host.deliverHook("mgr-a", { hook_event_name: "SessionStart", session_id: "eng-mgr-a" });
  w.host.live.get("mgr-a").drainHeld = true;
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  check("manager down: control, its notice is queued and it is not told", !!row(w, s.id)?.told_via && !row(w, s.id)?.told_at && typedOn(w.host, "mgr-a", s.id).length === 0, row(w, s.id));
  await w.stopProcess("mgr-a");
  await w.stopProcess(s.id);
  w.svc.resume(s.id);
  await settle(w);
  check("manager down: the owner is told at the worker's resume", alerts(w, s.id).length === 1 && !!row(w, s.id)?.told_at, { alerts: alerts(w, s.id).length, row: row(w, s.id) });
  w.db.close();
}

// ── a worker a pause holds is judged at the lift, not by the crash boot before it ──
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "held at a crash");
  await reach(w, s);
  w.control.pause("global");
  await reboot(w, { path: "crash" });
  check("held: not judged while the pause holds it", row(w, s.id)?.state === "given", row(w, s.id));
  w.control.resume("global");
  w.svc.notifyPauseLifted();
  await settle(w);
  const lift = w.host.sent.filter(([to, t]) => to === "mgr-a" && t.includes("[loom:pause-lifted]")).map((x) => x[1]).join("\n");
  check("held: the lift notice itself names the loss", row(w, s.id)?.state === "lost" && lift.includes("first prompt") && lift.includes(s.id), { lift, row: row(w, s.id) });
  w.db.close();
}

await finishAndExit(exitCode());
