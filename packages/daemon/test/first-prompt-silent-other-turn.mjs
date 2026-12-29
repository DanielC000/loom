// Another turn before the first prompt was taken stays on record after it is taken (card 8ce9aece): a user turn in
// the transcript then proves nothing, so a process that dies before the prompt is saved is not silently "arrived".
import fs from "node:fs";
import path from "node:path";
import { finishAndExit } from "./_tmp-fixture.mjs";
import { makeWorld, check, clockMoves, exitCode, reboot, got, row, reach, spawnWorker, typedOn, transcriptFile, LOST, UNCHECKED, TAG } from "./_first-prompt-silent.mjs";

const { judgeFirstPrompt } = await import("../dist/sessions/first-prompt.js");

const LINE = "a person's line";
const NOTIFICATION = "<task-notification>\n<task-id>x</task-id>\n</task-notification>";

/** A worker whose kickoff is recorded as taken and not yet saved. `other`: a person's line had its own turn first. */
async function taken(tag, { other, record }) {
  const w = await makeWorld();
  const s = await spawnWorker(w, tag);
  const eng = await reach(w, s, { write: true });
  const hook = (name, prompt) => w.host.deliverHook(s.id, { hook_event_name: name, session_id: eng, prompt });
  const kick = typedOn(w.host, s.id, "KICKSENTINEL")[0];
  const at = transcriptFile(s.worktreePath, eng);
  const save = (content) => {
    fs.appendFileSync(at, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content } }) + "\n");
    clockMoves(); // a turn saved before a loss is strictly earlier than its filing
  };
  if (other) {
    w.host.writeStdin(s.id, `${LINE}\r`);
    hook("UserPromptSubmit", NOTIFICATION); // takes the outstanding submit, so the line's own hook is nobody's credit
    hook("UserPromptSubmit", LINE);
    if (record) save(LINE);
    hook("Stop");
  }
  hook("UserPromptSubmit", kick);
  return { w, s, at, hook, save, kick, judge: () => judgeFirstPrompt(w.db, w.db.getSession(s.id), false, false), state: () => row(w, s.id)?.state ?? "NO ROW" };
}

for (const bootPath of ["crash", "intent"]) {
  const x = await taken("o", { other: true, record: true });
  check(`1. ${bootPath}: taken, and the other turn stays on record`, x.state() === "taken" && !!row(x.w, x.s.id).other_turn_at, row(x.w, x.s.id));
  await reboot(x.w, { path: bootPath });
  const session = got(x.w, x.s.id), manager = got(x.w, "mgr-a");
  check(`1. ${bootPath}: the line's record is not the prompt's: unchecked, not deleted`, x.state() === "unchecked", x.state());
  check(`1. ${bootPath}: the worker and its manager are told it could not be checked, never "lost"`,
    session.includes(UNCHECKED) && manager.includes(UNCHECKED) && !session.includes(LOST) && !manager.includes(LOST), { session, manager });
  check(`1. ${bootPath}: judging it again changes nothing`, x.judge() === "unchecked" && x.state() === "unchecked", x.state());
  if (bootPath === "crash") process.stdout.write(`TEXT session: ${session.match(/\[loom:first-prompt[^\n]*/)?.[0]}\nTEXT manager: ${manager.match(/\[loom:first-prompt[^\n]*/)?.[0]}\n`);
  x.w.db.close();
}
{
  const x = await taken("o-none", { other: true, record: false });
  await reboot(x.w, {});
  check("2. no turn at all still means lost", x.state() === "lost" && got(x.w, "mgr-a").includes(LOST), x.state());
  x.w.db.close();
}
{
  const x = await taken("o-done", { other: true, record: true });
  x.save(x.kick);
  x.hook("Stop");
  check("3. a completed turn still closes the taken record", x.state() === "NO ROW", x.state());
  x.w.db.close();
}
// A lost verdict is looked at again: the transcript folder may have been away. With another turn on record the turn
// found there may be either, so it is "could not be checked": never "no trace" again, never "arrived".
for (const other of [true, false]) {
  const x = await taken("o-away", { other, record: true });
  if (!other) x.save(LINE);
  const whole = fs.readFileSync(x.at);
  fs.rmSync(x.at);
  const first = x.judge();
  fs.mkdirSync(path.dirname(x.at), { recursive: true });
  fs.writeFileSync(x.at, whole);
  const second = x.judge();
  check(`4. ${other ? "with" : "without"} another turn: lost while the transcript is away`, first === "lost", first);
  if (other) {
    check("4. with another turn: found again, the loss becomes could-not-check", second === "unchecked" && x.state() === "unchecked", { second, state: x.state() });
    check("4. with another turn: and stays so", x.judge() === "unchecked", x.state());
  } else {
    check("4. without another turn: found again, the record is closed (unchanged)", second === null && x.state() === "NO ROW", { second, state: x.state() });
  }
  x.w.db.close();
}
{
  // A turn from after the loss (Loom's notice, a person's next line) is not one found before it.
  const x = await taken("o-later", { other: true, record: false });
  const first = x.judge();
  await new Promise((r) => setTimeout(r, 20));
  x.save("a line typed after the loss");
  check("6. with another turn: a turn from after the loss leaves it lost", first === "lost" && x.judge() === "lost" && x.state() === "lost", { first, state: x.state() });
  x.w.db.close();
}
{
  const x = await taken("o-quiet",{ other: false, record: false });
  x.save(x.kick);
  await reboot(x.w, {});
  check("5. no other turn and the prompt saved: closed, nothing said (unchanged)", x.state() === "NO ROW" && !TAG.test(got(x.w, x.s.id) + got(x.w, "mgr-a")), x.state());
  x.w.db.close();
}

process.stdout.write(exitCode() ? "SOME FAILURE(S): 1 FAILURE(S)\n" : "ALL PASS\n");
finishAndExit(exitCode());
