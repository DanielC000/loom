// The refusal of an empty transcript, and a lost row that is looked at again (card c4734171).
import fs from "node:fs";
import path from "node:path";
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, settle, spawnWorker, got, row, taken, takeTurn, transcript, transcriptFile, LOST,
} from "./_first-prompt-silent.mjs";

const { buildServer } = await import("../dist/gateway/server.js");
const { normalizeResumeOneResult, RESUME_FAILURE_REASON_MAX_CHARS } = await import("../dist/orchestration/resume-nudge.js");

const projects = () => path.dirname(path.dirname(transcriptFile(".", "x")));
const STEP = /^Look at its worktree and commits first\. Only if nothing was done and nobody else has its card, start it or spawn its card again; else ask the owner\./;

// ── listed as waiting for its transcript folder, which comes back with an empty file ──
for (const file of ["empty", "header"]) {
  const w = await makeWorld();
  const { s } = await taken(w, "wait", file);
  w.db.incrementTurnSeq("mgr-a");
  const away = `${projects()}-away`;
  fs.renameSync(projects(), away);
  fs.mkdirSync(projects());
  await reboot(w, { path: "intent" });
  const listed = w.svc.isWaitingResume(s.id);
  fs.rmdirSync(projects());
  fs.renameSync(away, projects());
  const tried = await w.svc.retryDeferredResumesOnce();
  await settle(w);
  if (file === "header") {
    check("A. (healthy) a header-only transcript resumes on the first retry", listed && tried.resumed.includes(s.id) && w.host.isAlive(s.id), { listed, tried });
  } else {
    const seats = w.svc.getWorkerCapacity("mgr-a");
    check("A. empty: the wait ends on the first retry", listed && !w.svc.isWaitingResume(s.id) && !tried.waiting.includes(s.id), { listed, tried });
    check("A. empty: its seat is free", seats.free === seats.cap, seats);
    check("A. empty: not marked dead", w.db.getSession(s.id).resumability !== "dead", w.db.getSession(s.id).resumability);
    check("A. empty: judged and told in that pass", row(w, s.id)?.state === "lost" && got(w, "mgr-a").includes("recorded its first prompt as taken"),
      { row: row(w, s.id), said: got(w, "mgr-a") });
    const again = await w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId: s.taskId, kickoffPrompt: "KICKSENTINEL again" }).catch((e) => ({ error: e.message }));
    check("A. empty: the step it names works, spawning the card again", again.worktreePath === s.worktreePath && w.host.isAlive(again.id), again.error);
  }
  w.db.close();
}

// ── the refusal where refusals are translated ──
{
  const w = await makeWorld();
  const { s } = await taken(w, "f", "empty");
  await w.stopProcess(s.id);
  let thrown;
  try { w.svc.resume(s.id); } catch (e) { thrown = e; }
  const reason = thrown?.message ?? "";
  check("B. the step comes first and survives the reason's cut, with no path or id",
    STEP.test(reason) && reason.length <= RESUME_FAILURE_REASON_MAX_CHARS && !reason.includes(s.id) && !/[\\/]/.test(reason), { length: reason.length, reason });
  check("B. the boot surfaces show the reason", normalizeResumeOneResult({ ok: false, reason }).reason === reason, normalizeResumeOneResult({ ok: false, reason }));
  check("B. the in-place dry run refuses too", w.svc.resumeInPlaceRefusal(w.db.getSession(s.id)) === reason, w.svc.resumeInPlaceRefusal(w.db.getSession(s.id)));
  const stub = {};
  const app = await buildServer({ db: w.db, pty: w.host, sessions: w.svc, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, runMcp: stub, control: stub, usageStatus: stub });
  const res = await app.inject({ method: "POST", url: `/api/sessions/${s.id}/resume` });
  check("B. the owner's resume answers 409 with the reason", res.statusCode === 409 && res.json().error === reason, { status: res.statusCode, body: res.body });
  await app.close();
  w.db.close();
}
{
  // A session with no first-prompt record is left to the engine, as before.
  const w = await makeWorld();
  const { s } = await taken(w, "norecord", "empty");
  await w.stopProcess(s.id);
  w.db.closeFirstPrompt(s.id, "delete");
  let thrown = "";
  try { w.svc.resume(s.id); } catch (e) { thrown = e.message; }
  check("B. an empty file with no record is not this refusal", thrown === "" && w.host.isAlive(s.id), thrown);
  w.db.close();
}

// ── a lost row is looked at again when the folder is back ──
for (const when of ["before the loss", "only after the loss"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "heal");
  const eng = await reach(w, s, { t: when === "before the loss" ? "userturn" : "header", write: true, confirm: true });
  const away = `${projects()}-away`;
  fs.rmSync(away, { recursive: true, force: true });
  fs.renameSync(projects(), away);
  fs.mkdirSync(path.join(projects(), "other"), { recursive: true });
  fs.writeFileSync(path.join(projects(), "other", "eng-mgr-a.jsonl"), '{"type":"mode"}\n');
  await reboot(w, {});
  const lost = row(w, s.id)?.state;
  fs.rmSync(projects(), { recursive: true, force: true });
  fs.renameSync(away, projects());
  if (when !== "before the loss") {
    await new Promise((r) => setTimeout(r, 10));
    transcript(s.worktreePath, eng, "userturn"); // a turn stamped after the row was filed lost
  }
  await w.svc.resumeWorkerForManager("mgr-a", s.id, { source: "resume_tool" });
  await settle(w);
  const said = got(w, s.id);
  if (when === "before the loss") {
    check(`C. a turn ${when}: the row closes and the worker is told to carry on`,
      lost === "lost" && !row(w, s.id) && !said.includes(LOST) && said.includes("Continue where you left off"), { lost, row: row(w, s.id), said });
  } else {
    check(`C. a turn ${when}: stays lost`, lost === "lost" && row(w, s.id)?.state === "lost" && said.includes(LOST), { lost, row: row(w, s.id), said });
  }
  w.db.close();
}

await finishAndExit(exitCode());
