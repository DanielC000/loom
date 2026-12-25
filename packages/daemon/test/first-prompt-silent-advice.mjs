// The advice given for a session that is down (card c4734171, point 5), and a deliberate stop: quiet while
// stopped, judged when somebody resumes it.
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, settle, waitUntil, randomUUID, transcript, spawnWorker, got, row, takeTurn, count, LOST, TAG,
} from "./_first-prompt-silent.mjs";

const { workerFirstPromptLine, managerNotCheckedNotice } = await import("../dist/sessions/first-prompt.js");

// ── 5. to a manager, to the Lead about a manager, and in the not-checked note ──
{
  const who = { name: "Dev", taskId: "t1", sessionId: "s1", predecessorId: null };
  const lookFirst = (t) => /look at its worktree and the commits on its branch first/i.test(t)
    && t.search(/look at its worktree/i) < t.indexOf("worker_spawn");
  const noResume = (t) => !/worker_resume|worker_message/.test(t);
  for (const takenThenGone of [false, true]) {
    const line = workerFirstPromptLine("lost", { ...who, conversation: false, alive: false, takenThenGone });
    const name = `5. lost, down, no conversation, ${takenThenGone ? "recorded as taken" : "never taken"}`;
    check(`${name}: look first, then spawn; no resume, no send`, lookFirst(line) && /only if nothing was done/.test(line) && noResume(line), line);
    check(`${name}: ${takenThenGone ? "not called never got" : "says it never got it"}`,
      takenThenGone ? /recorded its first prompt as taken/.test(line) && !/never got|never started/.test(line) : /never got its first prompt/.test(line) && !/recorded/.test(line), line);
  }
  const unchecked = workerFirstPromptLine("unchecked", { ...who, conversation: false, alive: false, takenThenGone: false });
  check("5. unchecked, down, no conversation: no spawn, no resume, no send", !/worker_spawn|spawn/.test(unchecked) && noResume(unchecked) && /ask the owner/.test(unchecked), unchecked);
  for (const verdict of ["lost", "unchecked"]) {
    const resumable = workerFirstPromptLine(verdict, { ...who, conversation: true, alive: false, takenThenGone: false });
    check(`5. ${verdict}, down, with a conversation: (healthy) still resumed first`, /worker_resume it, then send the kickoff/.test(resumable) && !/worker_spawn/.test(resumable), resumable);
    const alive = workerFirstPromptLine(verdict, { ...who, conversation: false, alive: true, takenThenGone: false });
    check(`5. ${verdict}, ALIVE with nothing stored yet: sent to, never spawned beside`, /worker_message/.test(alive) && !/worker_spawn|spawn it/.test(alive), alive);
  }
  const note = managerNotCheckedNotice(["s1"]);
  check("5. the not-checked note advises no spawn for one that cannot be resumed", !/worker_spawn/.test(note) && /do not start its card again/.test(note), note);
}
for (const [name, file, send] of [["a manager that is down with no conversation", "absent", false], ["(healthy) a manager with a conversation", "header", true]]) {
  const w = await makeWorld();
  const bodies = [];
  w.svc.notifyLeadOfParentlessManagerIssue = (_id, _kind, _title, body) => { bodies.push(body); return { leadNotified: false }; };
  const id = randomUUID(), eng = randomUUID();
  const mgr = w.db.getSession("mgr-a");
  w.db.insertSession({ ...mgr, id, engineSessionId: eng, processState: "exited", createdAt: new Date().toISOString() });
  transcript(w.repo, eng, file);
  w.db.putFirstPrompt(id, "l1", new Date().toISOString());
  w.db.updateFirstPrompt(id, { state: "lost", lostAt: new Date().toISOString() });
  w.svc.tellOwnerOfFirstPrompt(id);
  check(`5. ${name}: ${send ? "send it its brief" : "look first, then the owner starts it, send nothing"}`,
    send ? /Send it its brief again/.test(bodies[0] ?? "")
      : /Look at its workers.*owner starts that manager again only for what was not done/.test(bodies[0] ?? "") && !/Send it/.test(bodies[0] ?? ""), bodies);
  w.db.close();
}

for (const [name, file, verdict, live, expected] of [
  ["unchecked, down, with a conversation", "header", "unchecked", false, /send the brief again only if none of that shows the work/],
  ["unchecked, down, no conversation", "absent", "unchecked", false, /cannot tell whether it did any work: look at its workers and board before anything is started again/],
  ["lost, ALIVE with nothing stored yet", "absent", "lost", true, /Send it its brief again\./],
]) {
  const w = await makeWorld();
  const bodies = [];
  w.svc.notifyLeadOfParentlessManagerIssue = (_id, _kind, _title, body) => { bodies.push(body); return { leadNotified: false }; };
  const id = randomUUID(), eng = randomUUID();
  const mgr = w.db.getSession("mgr-a");
  w.db.insertSession({ ...mgr, id, engineSessionId: eng, processState: "exited", createdAt: new Date().toISOString() });
  transcript(w.repo, eng, file);
  if (live) w.host.isAlive = () => true; // only the text's own question; nothing is written to it
  w.db.putFirstPrompt(id, "l2", new Date().toISOString());
  w.db.updateFirstPrompt(id, { state: verdict, lostAt: new Date().toISOString() });
  w.svc.tellOwnerOfFirstPrompt(id);
  check(`5. the Lead about a manager, ${name}`, expected.test(bodies[0] ?? ""), bodies);
  w.db.close();
}
// Direction from a superior replaced the lost first prompt: a resume claims no context that no turn made.
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "replaced");
  await reach(w, s);
  w.db.closeFirstPrompt(s.id, "ended");
  await w.stopProcess(s.id);
  const from = w.host.sent.length;
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  const said = w.host.sent.slice(from).filter(([to]) => to === s.id).map((x) => x[1]).join("\n");
  check("5. record ended, no completed turn: no intact context is claimed", /Continue where you left off/.test(said) && !/your context is intact/.test(said), said);
  w.db.close();
}

// ── 6. a deliberate stop or kill-all ends the row ──
for (const [name, stop] of [
  ["worker_stop", (w, s) => w.svc.stopWorker("mgr-a", s.id, "hard")],
  ["kill-all", (w) => w.svc.killAllWorkers()],
  ["the owner's stop", (w, s) => w.svc.stopSession(s.id, "hard")],
]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "stop");
  await reach(w, s);
  await stop(w, s);
  await waitUntil(() => !w.host.isAlive(s.id), { label: "stopped", timeoutMs: 20000 });
  check(`6. ${name}: the row is kept, nothing said`, row(w, s.id)?.state === "given" && !TAG.test(got(w, "mgr-a")), row(w, s.id));
  await reboot(w, {});
  check(`6. ${name}: and a boot without a resume says no loss about it`, !TAG.test(got(w, "mgr-a")) && !TAG.test(got(w, s.id)), got(w, "mgr-a"));
  w.db.close();
}
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "exit");
  await reach(w, s);
  w.host.stop(s.id, "hard"); // it goes away by itself, as far as the service knows
  await waitUntil(() => !w.host.isAlive(s.id), { label: "exited", timeoutMs: 20000 });
  check("6. (healthy) a process that just ends keeps its row, to be judged", row(w, s.id)?.state === "given", row(w, s.id));
  w.db.close();
}
// Stop, resume, stop, resume with a lost prompt: each resume that finds it says it, a boot alone does not.
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "again");
  await reach(w, s, { write: true });
  const stopAndBoot = async () => {
    await w.svc.stopWorker("mgr-a", s.id, "hard");
    await waitUntil(() => !w.host.isAlive(s.id), { label: "stopped", timeoutMs: 20000 });
    await reboot(w, {});
    return { session: count(got(w, s.id), LOST), manager: count(got(w, "mgr-a"), LOST) };
  };
  const resume = async () => {
    await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
    await settle(w);
    return { session: count(got(w, s.id), LOST), manager: count(got(w, "mgr-a"), LOST), text: got(w, s.id) };
  };
  const quiet = await stopAndBoot();
  check("6. stopped with a lost prompt: a boot says nothing", quiet.session === 0 && quiet.manager === 0, quiet);
  const first = await resume();
  check("6. the first resume says it once, to the worker and its manager, and claims no intact context",
    first.session === 1 && first.manager === 1 && !first.text.includes("your context is intact"), first);
  await takeTurn(w, s.id, LOST);
  await takeTurn(w, "mgr-a", s.id);
  const again = await stopAndBoot();
  check("6. stopped again: a boot without a resume repeats nothing", again.session === 0 && again.manager === 0, again);
  const second = await resume();
  check("6. the second resume says it to the worker once more, without claiming an intact context",
    second.session === 1 && second.manager === 0 && !second.text.includes("your context is intact"), second);
  w.db.close();
}

await finishAndExit(exitCode());
