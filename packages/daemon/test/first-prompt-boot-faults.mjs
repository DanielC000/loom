// A database read or write that fails during a boot (card 96c8bd32): the boot goes on, the other sessions are resumed
// and judged, and a failed one is said to be unchecked, never silently fine. Fake pty, no daemon.
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, settle, got, row, resolved, spawnWorker, queuedKickoff, takeTurn, typedOn,
  SENTINEL, LOST,
} from "./_first-prompt-fixture.mjs";

const UNREADABLE = "could not check the first prompt of";
const META = "first_prompts_unrecorded_listed";
const KEY = "first-prompt-not-checked";
const LOSS = "holds no trace";

/** Make `db[method]` throw when `matches`, everywhere or only below the named method. The next boot opens a new Db. */
function faultWhen(db, method, matches, below) {
  const real = db[method].bind(db);
  const hit = { count: 0 };
  db[method] = (...args) => {
    if (matches(...args) && (!below || new Error().stack.includes(below))) { hit.count++; throw new Error(`injected ${method} failure`); }
    return real(...args);
  };
  hit.lift = () => { db[method] = real; };
  return hit;
}
const fault = (db, method, id, below) => faultWhen(db, method, (first) => first === id, below);

/** Reboot with a fault in place. A boot that throws is a failed check, not a crash of the run. */
async function faultyReboot(w, bootPath, install, opts = {}) {
  let hit;
  let threw = "";
  try {
    await reboot(w, { path: bootPath, ...opts, beforeAdopt: () => { hit = install(w.db); } });
  } catch (e) {
    threw = e.message;
  }
  return { hit, threw };
}

/** Workers whose first prompts were lost. */
async function workers(...tags) {
  const w = await makeWorld();
  const made = [];
  for (const tag of tags) {
    const s = await spawnWorker(w, tag);
    await reach(w, s);
    made.push(s);
  }
  return [w, ...made];
}
/** The not-checked notices among what a session was handed. */
const notices = (w, to) => got(w, to).split("\n").filter((line) => line.includes(UNREADABLE));
const unchecked = (w, id) => notices(w, "mgr-a").some((line) => line.includes(`session ${id}`));
const losses = (w, id) => got(w, "mgr-a").split("worker \"").some((part) => part.includes(`session ${id})`) && part.includes(LOSS)) || got(w, id).includes(LOST);
/** The owner's one alert: what was filed under its key, and whether it is still open. */
const owner = (w) => {
  const events = w.db.listEventsForWorkerKinds(KEY, ["manager_kickoff_dropped", "manager_kickoff_dropped_resolved"]);
  const last = events.at(-1);
  return { filed: events.filter((e) => e.kind === "manager_kickoff_dropped").length, open: last?.kind === "manager_kickoff_dropped" ? last.detail.sessionIds : [] };
};

const sound = (label, w, good, { hit, threw }) => {
  check(`${label}: the fault was reached`, (hit?.count ?? 0) > 0, hit);
  check(`${label}: the boot completes`, threw === "", threw);
  check(`${label}: the other worker is resumed, judged and its manager told`,
    w.host.isAlive(good.id) && row(w, good.id)?.state === "lost" && got(w, "mgr-a").includes(`session ${good.id})`),
    { alive: w.host.isAlive(good.id), row: row(w, good.id), manager: got(w, "mgr-a") });
};

for (const bootPath of ["intent", "crash"]) {
  // ── a failure inside one pass only: the pass goes on, and the resume judges the session ──
  {
    const [w, bad, good] = await workers("bad", "good");
    const label = `judging pass, ${bootPath}`;
    const run = await faultyReboot(w, bootPath, (db) => fault(db, "getSession", bad.id, "judgeFirstPromptsAtBoot"));
    sound(label, w, good, run);
    check(`${label}: the failed one is resumed and judged after all`, w.host.isAlive(bad.id) && row(w, bad.id)?.state === "lost", row(w, bad.id));
    check(`${label}: and not also called unchecked`, !unchecked(w, bad.id), got(w, "mgr-a"));
    w.db.close();
  }

  // ── the once-only list of sessions from before the record ──
  {
    const [w, bad, good] = await workers("bad", "good");
    const label = `older sessions' list, ${bootPath}`;
    w.db.db.prepare("DELETE FROM first_prompts WHERE session_id = ?").run(bad.id);
    const run = await faultyReboot(w, bootPath, (db) => fault(db, "getSession", bad.id, "unrecordedFirstPromptNote"));
    sound(label, w, good, run);
    check(`${label}: the list is not marked as given, so the next boot looks again`, !w.db.getMeta(META), w.db.getMeta(META));
    w.db.close();
  }

  // ── the closing pass, over a worker that is not resumed ──
  {
    const [w, bad, good] = await workers("bad", "good");
    const label = `closing pass, ${bootPath}`;
    await w.stopProcess(bad.id);
    const run = await faultyReboot(w, bootPath, (db) => fault(db, "listEventsForWorkerKinds", bad.id, "finishFirstPromptsAtBoot"));
    sound(label, w, good, run);
    check(`${label}: the manager is told it could not be checked`, unchecked(w, bad.id), got(w, "mgr-a"));
    check(`${label}: and its record is left as it was`, row(w, bad.id)?.state === "given" && !row(w, bad.id).told_at, row(w, bad.id));
    w.db.close();
  }

  // ── the records cannot be listed: what this boot took down is still looked at (the list itself stays unread) ──
  {
    const [w, bad] = await workers("bad");
    const label = `no list, ${bootPath}`;
    let judge;
    const run = await faultyReboot(w, bootPath, (db) => {
      judge = fault(db, "getFirstPrompt", bad.id, "judgeFirstPromptsAtBoot");
      return faultWhen(db, "listFirstPrompts", () => true, "finishFirstPromptsAtBoot");
    }, { beforeResume: () => { const real = w.svc.resume.bind(w.svc); w.svc.resume = (id, o) => { if (id === bad.id) throw new Error("no resume"); return real(id, o); }; } });
    check(`${label}: the faults were reached and the boot completes`, run.threw === "" && run.hit.count > 0 && judge.count > 0 && !w.host.isAlive(bad.id), run);
    check(`${label}: the worker that was not resumed is judged all the same`, row(w, bad.id)?.state === "lost", row(w, bad.id));
    w.db.close();
  }

  // ── the session's record cannot be read, or cannot be written, for the whole boot ──
  for (const [how, method] of [["read", "getFirstPrompt"], ["write", "updateFirstPrompt"]]) {
    const [w, bad, good] = await workers("bad", "good");
    const label = `${how} fails, ${bootPath}`;
    const run = await faultyReboot(w, bootPath, (db) => fault(db, method, bad.id));
    sound(label, w, good, run);
    check(`${label}: the manager is told it could not be checked`, unchecked(w, bad.id), got(w, "mgr-a"));
    check(`${label}: and no loss is claimed for it`, !losses(w, bad.id), got(w, "mgr-a"));
    check(`${label}: its record is left as it was`, row(w, bad.id)?.state === "given" && !row(w, bad.id).told_at, row(w, bad.id));
    await reboot(w, { path: bootPath });
    check(`${label}: the next boot looks again and says the loss`, row(w, bad.id)?.state === "lost" && got(w, "mgr-a").includes(`session ${bad.id})`), row(w, bad.id));
    w.db.close();
  }

  // ── many unreadable workers: one notice to their manager ──
  {
    const [w, a, b, c] = await workers("a", "b", "c");
    const ids = [a.id, b.id, c.id];
    const run = await faultyReboot(w, bootPath, (db) => faultWhen(db, "getFirstPrompt", (id) => ids.includes(id)));
    const said = notices(w, "mgr-a");
    check(`many, ${bootPath}: one notice lists all of them`, run.threw === "" && said.length === 1 && ids.every((id) => said[0].includes(id)), said);
    w.db.close();
  }

  // ── the "told" write fails: the rest of the manager's note still arrives, and the row is said again later ──
  {
    const [w, bad] = await workers("bad");
    const label = `told write fails, ${bootPath}`;
    const run = await faultyReboot(w, bootPath, (db) => faultWhen(db, "updateFirstPrompt", (id, patch) => id === bad.id && !!patch.toldVia));
    const note = bootPath === "intent" ? "merged daemon code is now LIVE" : "auto-resumed it";
    check(`${label}: reached and the boot completes`, run.threw === "" && run.hit.count > 0, run);
    check(`${label}: the manager still gets its boot note`, got(w, "mgr-a").includes(note), got(w, "mgr-a"));
    check(`${label}: without the lines that could not be recorded`, !got(w, "mgr-a").includes(LOSS), got(w, "mgr-a"));
    check(`${label}: and the row stays untold`, row(w, bad.id)?.state === "lost" && !row(w, bad.id).told_at && !row(w, bad.id).told_via, row(w, bad.id));
    await reboot(w, { path: bootPath });
    check(`${label}: the next boot says it`, got(w, "mgr-a").includes(LOSS), got(w, "mgr-a"));
    w.db.close();
  }
  {
    const [w, bad] = await workers("bad");
    const label = `told write fails at the pause lift, ${bootPath}`;
    w.control.pause("global");
    await reboot(w, { path: bootPath });
    const hit = faultWhen(w.db, "updateFirstPrompt", (id, patch) => id === bad.id && !!patch.toldVia);
    w.control.resume("global");
    w.svc.notifyPauseLifted();
    await settle(w);
    check(`${label}: the lift notice still goes, without those lines`,
      hit.count > 0 && got(w, "mgr-a").includes("[loom:pause-lifted]") && !got(w, "mgr-a").includes(LOSS), got(w, "mgr-a"));
    w.db.close();
  }

  // ── nobody manages them: one owner alert, not filed twice, ended when read or deleted ──
  for (const how of ["read", "deleted", "deleted without a record"]) {
    const w = await makeWorld();
    const sessions = [w.svc.startAuditor("am-a"), w.svc.startAuditor("am-a")];
    for (const s of sessions) await reach(w, s);
    const ids = sessions.map((s) => s.id);
    const label = `owner, ${how}, ${bootPath}`;
    if (how === "deleted without a record") w.db.db.prepare("DELETE FROM first_prompts").run();
    const install = (db) => faultWhen(db, "getFirstPrompt", (id) => ids.includes(id));
    const run = await faultyReboot(w, bootPath, install);
    check(`${label}: one alert lists both`, run.threw === "" && owner(w).filed === 1 && ids.every((id) => owner(w).open.includes(id)), { run, owner: owner(w) });
    const latest = await faultyReboot(w, bootPath, install);
    check(`${label}: and is not filed again while it is open`, owner(w).filed === 1, owner(w));
    if (how === "read") {
      await reboot(w, { path: bootPath });
    } else {
      latest.hit.lift(); // the delete itself reads the record
      for (const s of sessions) { if (w.host.isAlive(s.id)) await w.stopProcess(s.id); w.db.deleteSession(s.id); }
    }
    check(`${label}: it ends`, owner(w).open.length === 0 && resolved(w, KEY).length >= (how === "read" ? 1 : 0), owner(w));
    w.db.close();
  }

  // ── worker_resume: a read that fails after the worker is up does not make the resume look failed ──
  {
    const [w, bad] = await workers("bad");
    await w.stopProcess(bad.id);
    const hit = fault(w.db, "getFirstPrompt", bad.id);
    const answer = await w.svc.resumeWorkerForManager("mgr-a", bad.id, { source: "resume_tool" }).catch((e) => ({ resumed: false, message: e.message }));
    check(`worker_resume, ${bootPath}: resumed although its record cannot be read`, hit.count > 0 && answer.resumed === true && w.host.isAlive(bad.id), answer);
    w.db.close();
  }
}

// ── a restart intent's copy that cannot be taken over is still replayed as the first prompt ──
for (const paused of [false, true]) {
  const w = await makeWorld();
  const bad = await queuedKickoff(w, "bad"); // queued and never typed, so the intent carries a copy
  const label = `intent takeover${paused ? ", paused" : ""}`;
  if (paused) w.control.pause("global");
  const run = await faultyReboot(w, "intent", (db) => fault(db, "getSession", bad.id, "adoptRestartIntent"), { snapshot: true });
  check(`${label}: reached and the boot completes`, run.threw === "" && run.hit.count > 0, run);
  if (paused) {
    w.control.resume("global");
    w.svc.notifyPauseLifted();
    await settle(w);
    await w.svc.resumeWorkerForManager("mgr-a", bad.id, { source: "resume_tool" });
    await settle(w);
  }
  check(`${label}: no loss is claimed`, !losses(w, bad.id), { m: got(w, "mgr-a"), bad: got(w, bad.id) });
  await takeTurn(w, bad.id, SENTINEL);
  check(`${label}: the kickoff is typed once and closes its record`, typedOn(w.host, bad.id, SENTINEL).length === 1 && !row(w, bad.id), row(w, bad.id));
  await reboot(w, { path: "intent" });
  check(`${label}: the next restart says nothing of a loss`, !losses(w, bad.id), got(w, "mgr-a"));
  w.db.close();
}

await finishAndExit(exitCode());
