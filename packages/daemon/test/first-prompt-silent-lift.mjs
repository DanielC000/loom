// At a pause lift, those that never got their first prompt are named, with a step that works (card c4734171,
// points 3 and 5).
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, settle, waitUntil, spawnWorker, got,
} from "./_first-prompt-silent.mjs";

// `queued`: the kickoff was still queued when the daemon went down. No transcript, as the real engine leaves it.
const held = async (w, tag, queued) => {
  const s = await spawnWorker(w, tag);
  if (queued) w.host.live.get(s.id).drainHeld = true;
  await reach(w, s, { t: "absent" });
  const host = w.host;
  if (queued) await waitUntil(() => host.getPersistablePendingSnapshot(s.id).texts.some((t) => t.includes("KICKSENTINEL")), { label: "kickoff queued", timeoutMs: 20000 });
  return s;
};
const healthy = async (w, tag) => {
  const s = await spawnWorker(w, tag);
  await reach(w, s, { t: "userturn", write: true, confirm: true, complete: true });
  return s;
};
const lift = async (w, bootPath) => {
  await reboot(w, { path: bootPath });
  w.control.resume("global");
  w.svc.notifyPauseLifted();
  await settle(w);
  const manager = got(w, "mgr-a");
  return { manager, notice: manager.slice(manager.indexOf("[loom:pause-lifted]")) };
};
/** The part of the notice that tells the manager which to resume. */
const toResume = (notice) => /worker_resume ([^.;]*?) if their work should continue/.exec(notice)?.[1] ?? (notice.includes("worker_resume these if") ? notice.split("worker_resume these")[0] : "");

for (const bootPath of ["crash", "intent"]) {
  for (const queued of [false, true]) {
    const w = await makeWorld();
    const lost = await held(w, "lost", queued);
    const fine = await healthy(w, "fine");
    w.control.pause("global");
    const { notice } = await lift(w, bootPath);
    const name = `${bootPath}, held, kickoff ${queued ? "queued" : "never queued"}`;
    check(`3. ${name}: named as never having got its first prompt`, new RegExp(`never got their first prompt and cannot be resumed: [^.]*${lost.id}`).test(notice), notice);
    check(`3. ${name}: not among those to resume, the healthy one is`, toResume(notice).includes(fine.id) && !toResume(notice).includes(lost.id), notice);
    check(`5. ${name}: the step is to spawn its card again, never to resume it or send to it`,
      notice.includes("worker_spawn the same card again") && !/worker_resume it|send the kickoff/.test(notice), notice);
    check(`5. ${name}: its held reason says the same`, /worker_spawn/.test(w.svc.pauseHoldReason(lost.id) ?? "") && !/worker_resume it/.test(w.svc.pauseHoldReason(lost.id) ?? ""), w.svc.pauseHoldReason(lost.id));
    check(`5. ${name}: (healthy) the other's held reason still says to resume it`, /worker_resume it/.test(w.svc.pauseHoldReason(fine.id) ?? ""), w.svc.pauseHoldReason(fine.id));
    const answer = await w.svc.resumeWorkerForManager("mgr-a", lost.id, { source: "resume_tool" }).catch((e) => ({ resumed: false, message: e.message }));
    check(`5. ${name}: a resume of it does fail`, answer.resumed !== true && !w.host.isAlive(lost.id), answer);
    const again = await w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: lost.taskId, kickoffPrompt: "KICKSENTINEL again" }).catch((e) => ({ error: e.message }));
    check(`5. ${name}: and worker_spawn on the same card works, in the same folder`, again.worktreePath === lost.worktreePath && w.host.isAlive(again.id), again.error ?? again.worktreePath);
    w.db.close();
  }
  // Recorded as taken, and no conversation now: its own group and sentence.
  {
    const w = await makeWorld();
    const gone = await spawnWorker(w, "gone");
    await reach(w, gone, { t: "absent", write: true, confirm: true });
    w.control.pause("global");
    const { notice } = await lift(w, bootPath);
    const reason = w.svc.pauseHoldReason(gone.id) ?? "";
    check(`3. ${bootPath}, held, recorded as taken: not said to have never got it`,
      new RegExp(`recorded as taken, but no conversation is there now: [^.]*${gone.id}`).test(notice) && !/never got/.test(notice + reason), { notice, reason });
    check(`3. ${bootPath}, held, recorded as taken: look first, then spawn`,
      /look at its worktree and commits first; only if nothing was done, worker_spawn/.test(notice) && /only if nothing was done, worker_spawn/.test(reason), { notice, reason });
    w.db.close();
  }
  // Could not be checked (another turn was confirmed, nothing stored): no spawn advice anywhere.
  {
    const w = await makeWorld();
    const unsure = await spawnWorker(w, "unsure");
    await reach(w, unsure, { t: "absent", write: true });
    w.db.db.prepare("UPDATE first_prompts SET other_turn_at = written_at WHERE session_id = ?").run(unsure.id);
    w.control.pause("global");
    const { notice } = await lift(w, bootPath);
    const reason = w.svc.pauseHoldReason(unsure.id) ?? "";
    check(`3. ${bootPath}, held, unchecked: named as could not be checked, no spawn advice`,
      new RegExp(`could not be checked and have no conversation to resume: [^.]*${unsure.id}`).test(notice) && !/worker_spawn|never got/.test(notice + reason), { notice, reason });
    w.db.close();
  }
  // Only healthy workers held: the notice reads as it did.
  const w = await makeWorld();
  const fine = await healthy(w, "fine");
  w.control.pause("global");
  const { notice } = await lift(w, bootPath);
  check(`3. ${bootPath}, (healthy) only healthy workers held: the notice is unchanged`,
    notice.includes(`were NOT restarted: ${fine.id}. worker_resume these if their work should continue; worktree, branch and queued messages are kept.`) && !/never got|worker_spawn/.test(notice), notice);
  w.db.close();
}

// A first prompt that newer direction replaced is no longer the question: not named, whatever its transcript.
{
  const w = await makeWorld();
  const replaced = await held(w, "replaced", false);
  w.db.closeFirstPrompt(replaced.id, "ended");
  w.control.pause("global");
  const { notice } = await lift(w, "crash");
  const reason = w.svc.pauseHoldReason(replaced.id) ?? "";
  check("3. held, record ended: not named as unchecked or never got", notice.includes(`were NOT restarted: ${replaced.id}. worker_resume these if`) && !/first prompt|could not be checked/.test(notice + reason), { notice, reason });
  w.db.close();
}

await finishAndExit(exitCode());
