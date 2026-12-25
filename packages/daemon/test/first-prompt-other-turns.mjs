// Lost prompt hooks around a written first prompt (card 96c8bd32): another message's turn must count against
// the transcript once it is WRITTEN, and the first prompt's own completed turn settles a healthy session. Fake pty.
import { finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import {
  makeWorld, check, exitCode, waitUntil, reach, reboot, spawnWorker, takeTurn, got, row, typedOn,
  transcriptFile, SENTINEL, LOST, UNCHECKED, TAG,
} from "./_first-prompt-fixture.mjs";

const eng = (w, s) => w.db.getSession(s.id).engineSessionId;
const userTurn = (w, s, content) => fs.appendFileSync(transcriptFile(s.worktreePath, eng(w, s)),
  JSON.stringify({ type: "user", message: { role: "user", content }, timestamp: new Date().toISOString() }) + "\n");
const stop = (w, s) => w.host.deliverHook(s.id, { hook_event_name: "Stop", session_id: eng(w, s) });

// ── another message is written and recorded, and its prompt hook never comes ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "hook of another lost");
  await reach(w, s, { write: true });
  const host = w.host;
  await waitUntil(() => host.getPersistablePendingSnapshot(s.id).texts.some((t) => t.includes(SENTINEL)), { label: "kickoff queued again", timeoutMs: 40000 });
  w.svc.messageWorker("mgr-a", s.id, "an extra note");
  await waitUntil(() => { host.reconcile(); return typedOn(host, s.id, "an extra note").length > 0; }, { label: "the note is typed", timeoutMs: 20000 });
  userTurn(w, s, "an extra note");
  await reboot(w, { path: bootPath });
  const said = got(w, s.id);
  if (bootPath === "intent") {
    const replayed = w.host.sent.filter(([to, t]) => to === s.id && t.includes(SENTINEL)).length;
    check("other's hook lost, intent: the queued kickoff is replayed, not read as arrived", replayed === 1 && !!row(w, s.id), { replayed, row: row(w, s.id) });
    check("other's hook lost, intent: nothing is claimed while it can be delivered", !TAG.test(said) && !TAG.test(got(w, "mgr-a")), said);
  } else {
    check("other's hook lost, crash: unchecked, never arrived and never lost", row(w, s.id)?.state === "unchecked" && said.includes(UNCHECKED) && !said.includes(LOST), { said, row: row(w, s.id) });
  }
  w.db.close();
}

// ── the first prompt was taken and finished, and only ITS prompt hook was lost ──
for (const bootPath of ["intent", "crash"]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "own hook lost");
  await reach(w, s, { t: "userturn", write: true });
  stop(w, s);
  check(`own hook lost, ${bootPath}: its completed turn closes the record`, !row(w, s.id), row(w, s.id));
  w.svc.messageWorker("mgr-a", s.id, "an ordinary message");
  await takeTurn(w, s.id, "an ordinary message");
  await reboot(w, { path: bootPath });
  check(`own hook lost, ${bootPath}: a healthy worker is asked nothing`, !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), got(w, s.id));
  w.db.close();
}

// ── what the host reports, event by event ──
const written = (w, s, ids) => w.svc.handleFirstPrompt(s.id, { type: "written", logicalIds: ids });
const confirmed = (w, s, ids, typedByPerson = false) => w.svc.handleFirstPrompt(s.id, { type: "confirmed", logicalIds: ids, entries: [], typedByPerson });
const completed = (w, s) => w.svc.handleFirstPrompt(s.id, { type: "completed" });
async function withWritten(w, tag) {
  const s = await spawnWorker(w, tag);
  await reach(w, s, { write: true });
  return { s, id: row(w, s.id).logical_id };
}
{
  const w = await makeWorld();
  const { s, id } = await withWritten(w, "one write, both");
  written(w, s, [id, "another"]);
  check("one write with the first prompt and another message: not marked", !row(w, s.id).other_turn_at, row(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const { s } = await withWritten(w, "marked, then completed");
  written(w, s, ["another"]);
  userTurn(w, s, "an extra note");
  completed(w, s);
  check("marked by a write: a completed turn does not close the record", row(w, s.id)?.state === "given" && !!row(w, s.id)?.other_turn_at, row(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const { s } = await withWritten(w, "typed, then completed");
  confirmed(w, s, [], true);
  userTurn(w, s, "typed by a person");
  completed(w, s);
  check("a person's turn: its completion does not close the record", row(w, s.id)?.state === "given", row(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const { s } = await withWritten(w, "completed, no turn");
  completed(w, s);
  check("completed with no user turn in the transcript: the record stays", row(w, s.id)?.state === "given", row(w, s.id));
  w.db.close();
}
{
  const w = await makeWorld();
  const { s, id } = await withWritten(w, "late confirm");
  written(w, s, ["another"]);
  confirmed(w, s, [id]);
  // The mark stays (card 8ce9aece): taken is not saved, and the other turn's record may be what the transcript holds.
  check("marked, then the first prompt's own late confirmation: taken, the mark kept", row(w, s.id)?.state === "taken" && !!row(w, s.id)?.other_turn_at, row(w, s.id));
  w.db.close();
}

await finishAndExit(exitCode());
