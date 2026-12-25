// A confirmed prompt hook is not a saved prompt (card c4734171, point 2).
import fs from "node:fs";
import { finishAndExit } from "./_tmp-fixture.mjs";
import path from "node:path";
import { makeWorld, check, exitCode, reboot, got, row, taken, takeTurn, reach, spawnWorker, transcriptFile, randomUUID, LOST, TAG } from "./_first-prompt-silent.mjs";

// The sentence for a prompt recorded as taken with nothing stored: it must not read as "never started".
const WORKERS_LINE = "had recorded its first prompt as taken, but no conversation is there now";
for (const bootPath of ["crash", "intent"]) {
  for (const [name, file, verdict] of [
    ["no transcript", "absent", "lost"],
    ["a 0-byte transcript", "empty", "lost"],
    ["(healthy) a transcript with the turn", "turn", null],
    ["(could not check) a transcript path that is no file", "directory", "unchecked"],
    ["(could not check) a transcript that cannot be looked at", "denied", "unchecked"],
  ]) {
    const w = await makeWorld();
    const { s, at } = await taken(w, "t", file);
    const real = fs.statSync;
    if (file === "denied") {
      fs.statSync = (p, ...rest) => { if (String(p) === at) throw Object.assign(new Error("denied"), { code: "EACCES" }); return real(p, ...rest); };
    }
    await reboot(w, { path: bootPath });
    fs.statSync = real;
    const r = row(w, s.id);
    const said = got(w, "mgr-a");
    check(`2. ${bootPath}, taken, ${name}: ${verdict ?? "closed, nothing said"}`,
      verdict === null ? !r && !TAG.test(got(w, s.id)) && !TAG.test(said)
        : r?.state === verdict && (verdict === "lost" ? said.includes(LOST) && said.includes(WORKERS_LINE) : !said.includes(LOST) && !got(w, s.id).includes(LOST)),
      { row: r, said });
    if (verdict === "lost") {
      check(`2. ${bootPath}, taken, ${name}: not worded as never started; look first, then spawn`,
        !/never got|never started/.test(said) && /Look at its worktree and the commits on its branch first; only if nothing was done there, worker_spawn/.test(said), said);
    }
    if (file === "empty") {
      check(`2. ${bootPath}, taken, ${name}: not resumed, and NOT marked dead`, !w.host.isAlive(s.id) && w.db.getSession(s.id).resumability !== "dead", w.db.getSession(s.id));
      let refusal = "";
      try { w.svc.resume(s.id); } catch (e) { refusal = e.message; }
      check(`2. ${bootPath}, ${name}: a resume says why and changes nothing`,
        /its transcript holds no conversation/.test(refusal) && w.db.getSession(s.id).resumability !== "dead", { refusal });
      await takeTurn(w, "mgr-a", s.id);
      await reboot(w, { path: bootPath });
      check(`2. ${bootPath}, ${name}: the next boot neither tries it again nor says it again`,
        !w.host.isAlive(s.id) && !got(w, "mgr-a").includes(s.id), got(w, "mgr-a"));
    }
    w.db.close();
  }
}
// The other two routes that resume by themselves get the same refusal over an empty transcript: the crash watcher
// stops at its cap, and a due wake is dropped with its note handed on. Neither marks the session dead.
{
  const { CrashRecoveryWatcher } = await import("../dist/orchestration/crash-recovery-watcher.js");
  const { WakeService } = await import("../dist/orchestration/wake.js");
  const w = await makeWorld();
  const { s } = await taken(w, "auto", "empty");
  await w.stopProcess(s.id);
  const refusals = [];
  const resume = (id) => { try { return w.svc.resume(id); } catch (e) { refusals.push(e.message); throw e; } };
  w.db.appendEvent({ id: randomUUID(), ts: new Date().toISOString(), managerSessionId: "mgr-a", workerSessionId: s.id, taskId: s.taskId, kind: "session_died", detail: { role: "worker" } });
  const watcher = new CrashRecoveryWatcher({ db: w.db, control: w.control, pty: w.host, resume: (id) => { resume(id); return true; } });
  for (let i = 1; i <= 20; i++) watcher.tick(new Date(Date.now() + i * 3_600_000));
  const tried = refusals.length;
  check("2. empty transcript, crash watcher: refused, a bounded number of times, not dead",
    tried >= 1 && tried <= 5 && refusals.every((m) => /holds no conversation/.test(m)) &&w.db.getSession(s.id).resumability !== "dead" && !w.host.isAlive(s.id), { tried, refusals: refusals.slice(0, 2) });
  refusals.length = 0;
  w.db.insertWake({ id: randomUUID(), sessionId: s.id, wakeAt: new Date(0).toISOString(), note: "WAKENOTE", createdAt: new Date().toISOString() });
  const wakes = new WakeService({ db: w.db, pty: w.host, resume, enqueueDurable: () => ({ delivered: true }), isUsageLimited: () => false });
  await wakes.tick();
  await wakes.tick();
  check("2. empty transcript, due wake: refused once, the wake is gone, not dead",
    refusals.length === 1 && /holds no conversation/.test(refusals[0]) &&w.db.getSession(s.id).resumability !== "dead"
      && w.db.listEventsForWorkerKinds(s.id, ["wake_dropped"]).length + w.db.listEvents(s.id).filter((e) => e.kind === "wake_dropped").length >= 1, { refusals });
  w.db.close();
}

// A LIVE session whose record is not written yet (judged at a usage-limit lift) is never told it lost anything.
for (const file of ["header", "absent", "empty"]) {
  const w = await makeWorld();
  const { s } = await taken(w, "live", file);
  const released = w.svc.releaseFirstPromptNotice(s.id);
  check(`2. taken, ALIVE, ${file} transcript: not called lost`, released?.verdict !== "lost" && row(w, s.id)?.state !== "lost" && !got(w, "mgr-a").includes(LOST), { released, row: row(w, s.id) });
  w.db.close();
}
// Down, with no engine session id: there is no conversation to have looked in, so it cannot be told.
{
  const w = await makeWorld();
  const { s } = await taken(w, "noid", "header");
  await w.stopProcess(s.id);
  w.db.db.prepare("UPDATE sessions SET engine_session_id = NULL WHERE id = ?").run(s.id);
  const released = w.svc.releaseFirstPromptNotice(s.id);
  check("2. taken, down, no engine id: could not be checked, not lost", released?.verdict === "unchecked" && row(w, s.id)?.state === "unchecked", { released, row: row(w, s.id) });
  w.db.close();
}
// One look serves one synchronous pass: after an await the folders are listed anew.
{
  const w = await makeWorld();
  const first = w.svc.firstPromptLook();
  const same = w.svc.firstPromptLook() === first;
  await null;
  check("2. the shared look lives one pass", same && w.svc.firstPromptLook() !== first, { same });
  w.db.close();
}
// Down at a boot with a readable transcript that never recorded the turn: the resumed conversation lacks it.
{
  const w = await makeWorld();
  const { s } = await taken(w, "header", "header");
  await reboot(w, {});
  check("2. taken, down, a transcript that never recorded it: lost, and resumed", row(w, s.id)?.state === "lost" && w.host.isAlive(s.id) && got(w, s.id).includes(LOST), { row: row(w, s.id), session: got(w, s.id) });
  w.db.close();
}

// A conversation that only CANNOT BE SEEN at the boot (a link whose target is away, a root recreated empty or
// replaced): never "start it again" unless the shared look says it is absent, and then in the guarded sentence.
const projects = () => path.dirname(path.dirname(transcriptFile(".", "x")));
for (const how of ["a project folder that is a link with its target away", "a root recreated empty", "a root replaced and written into"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "r");
  const eng = await reach(w, s, { t: "userturn", write: true, confirm: true });
  const dir = path.dirname(transcriptFile(s.worktreePath, eng));
  const away = `${projects()}-away`;
  fs.rmSync(away, { recursive: true, force: true });
  if (how.includes("link")) {
    fs.mkdirSync(away);
    const target = path.join(away, "t");
    fs.renameSync(dir, target);
    fs.symlinkSync(target, dir, "junction");
    fs.renameSync(target, `${target}-gone`);
  } else {
    fs.renameSync(projects(), away);
    fs.mkdirSync(projects(), { recursive: true });
    if (how.includes("written")) {
      fs.mkdirSync(path.join(projects(), "other"));
      fs.writeFileSync(path.join(projects(), "other", "eng-mgr-a.jsonl"), '{"type":"mode"}\n');
    }
  }
  await reboot(w, {});
  const said = got(w, "mgr-a");
  if (how.includes("written")) {
    // The look's known limit: it reads as absent. The sentence has to be true in both cases.
    check(`2. ${how}: said as recorded-as-taken, with a look before any spawn`,
      row(w, s.id)?.state === "lost" && said.includes("had recorded its first prompt as taken") && said.includes("only if nothing was done there"), said);
  } else {
    // Not judged while its resume waits for the folder, or judged "could not check": never a loss.
    check(`2. ${how}: no loss claimed, no spawn advice, not dead`,
      row(w, s.id)?.state !== "lost" && !said.includes(LOST) && !/worker_spawn|spawn it/.test(said) && w.db.getSession(s.id).resumability !== "dead",
      { row: row(w, s.id), said, session: w.db.getSession(s.id).resumability });
  }
  w.db.close();
  fs.rmSync(projects(), { recursive: true, force: true });
  if (!how.includes("link")) fs.renameSync(away, projects());
}

await finishAndExit(exitCode());
