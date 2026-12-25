// A worker's first prompt a restart lost is said out loud, to the worker and its manager (card 96c8bd32):
// what the restart found x both boot paths x paused or not. Fake pty and hand-written transcripts.
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, settle, got, count, row, alerts, spawnWorker, takeTurn,
  LOST, UNCHECKED, TAG, CONTINUE,
} from "./_first-prompt-fixture.mjs";

const CELLS = {
  "not written, no SessionStart": { reach: { hook: false }, expect: "lost", noConversation: true },
  "not written, SessionStart seen": { reach: {}, expect: "lost" },
  "not written, no transcript file": { reach: { t: "absent" }, expect: "lost", noConversation: true },
  "written, not taken": { reach: { write: true }, expect: "lost" },
  "taken, confirmation lost": { reach: { t: "userturn", write: true }, expect: null },
  "confirmed, turn unfinished": { reach: { t: "userturn", write: true, confirm: true }, expect: null },
  "confirmed and completed": { reach: { t: "userturn", write: true, confirm: true, complete: true }, expect: null },
  "written, first turn is a slash command": { reach: { t: "command", write: true }, expect: "unchecked" },
  "written, transcript unreadable": { reach: { t: "unreadable", write: true }, expect: "unchecked" },
};

for (const [name, cell] of Object.entries(CELLS)) {
  for (const bootPath of ["intent", "crash"]) {
    for (const paused of [false, true]) {
      const label = `${name}, ${bootPath}, ${paused ? "paused" : "running"}`;
      const w = await makeWorld();
      const s = await spawnWorker(w, name);
      await reach(w, s, cell.reach);
      if (paused) w.control.pause("global");
      await reboot(w, { path: bootPath });
      let refused = "";
      if (paused) {
        // Without a conversation a crash boot has nothing to hold: the manager is told at once to spawn again.
        if (cell.expect !== null && !(cell.noConversation && bootPath === "crash")) {
          check(`${label}: a held worker is not judged, nor its manager told, before the lift`,
            !["lost", "unchecked"].includes(row(w, s.id)?.state) && !TAG.test(got(w, "mgr-a")), { row: row(w, s.id), m: got(w, "mgr-a") });
        }
        w.control.resume("global");
        w.svc.notifyPauseLifted();
        await settle(w);
        const answer = await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" }).catch((e) => ({ resumed: false, message: e.message }));
        if (!answer.resumed) refused = answer.message;
        await settle(w);
      }
      const worker = got(w, s.id);
      const manager = got(w, "mgr-a");
      const up = w.host.isAlive(s.id);
      check(`${label}: no owner alert for a worker whose manager is there`, alerts(w, s.id).length === 0, alerts(w, s.id).map((e) => e.detail));
      if (cell.expect === null) {
        check(`${label}: nobody is told of a loss`, !TAG.test(worker) && !TAG.test(manager) && !/may be lost|may be missing/.test(worker + manager), { worker, manager });
        check(`${label}: the worker is up`, up, refused);
      } else {
        const tag = cell.expect === "lost" ? LOST : UNCHECKED;
        // Sent, not yet told: told is set when the manager's turn is confirmed (first-prompt-told.mjs).
        check(`${label}: the row says ${cell.expect} and the manager was sent it`, row(w, s.id)?.state === cell.expect && !!row(w, s.id)?.told_via, row(w, s.id));
        check(`${label}: the manager is told which worker, card and session`, manager.includes(s.id) && manager.includes(s.taskId) && manager.includes('worker "Dev"'), manager);
        check(`${label}: exactly once`, count(manager, `session ${s.id}`) === 1, manager);
        if (cell.expect === "unchecked") {
          check(`${label}: and no loss is claimed`, !manager.includes(LOST) && !worker.includes(LOST), { worker, manager });
        }
        if (up) {
          check(`${label}: the live worker gets one notice`, count(worker, tag) === 1, worker);
          if (cell.expect === "lost") {
            check(`${label}: and is never told to carry on`, !CONTINUE.test(worker), worker);
            // A worker the pause held was still down when its manager was told.
            check(`${label}: the manager is told to send the kickoff, resuming it first when it was down`,
              paused ? manager.includes("worker_resume it, then send the kickoff") : manager.includes("send the kickoff again with worker_message"), manager);
          }
        } else {
          check(`${label}: a worker that is down had no conversation`, !!cell.noConversation, refused);
          check(`${label}: and the advice is never worker_message`, manager.includes("worker_spawn the same card again with its full direction") && !manager.includes("worker_message"), manager);
        }
      }
      w.db.close();
    }
  }
}

// ── told while down (held by the pause): no worker_message advice until it is resumed ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "held down");
  await reach(w, s);
  w.control.pause("global");
  await reboot(w, { path: bootPath });
  w.control.resume("global");
  w.svc.notifyPauseLifted();
  await settle(w);
  const manager = got(w, "mgr-a");
  check(`held, ${bootPath}: the lift tells the manager to resume it first`, manager.includes(s.id) && manager.includes("worker_resume it") && !manager.includes("send the kickoff again with worker_message"), manager);
  w.db.close();
}

// ── an unchecked session is asked once: after its turn completes, nothing more is said ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "asked once");
  await reach(w, s, { t: "command", write: true });
  await reboot(w, { path: bootPath });
  check(`asked once, ${bootPath}: the unchecked worker still carries on`, got(w, s.id).includes(UNCHECKED) && /continue your assigned task/i.test(got(w, s.id)), got(w, s.id));
  await takeTurn(w, s.id, UNCHECKED);
  check(`asked once, ${bootPath}: the completed turn closes it`, !row(w, s.id), row(w, s.id));
  for (const n of [1, 2]) {
    await reboot(w, { path: bootPath });
    check(`asked once, ${bootPath}: restart ${n} after says nothing`, !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a").replace(/\[loom:possible-duplicate[^\n]*\n?[^\n]*/g, "")), { s: got(w, s.id), m: got(w, "mgr-a") });
  }
  w.db.close();
}

await finishAndExit(exitCode());
