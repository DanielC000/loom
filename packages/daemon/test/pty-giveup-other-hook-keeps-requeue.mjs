// An engine <task-notification> and its Stop keep a given-up, re-queued copy, which is then typed again (card
// 8ce9aece). The other classes and the controls: pty-giveup-other-hook-classes.mjs.
import { finishAndExit } from "./_tmp-fixture.mjs";
const { NOTIFICATION, check, exitCode, waitUntil, logged, writes, given } = await import("./_pty-giveup-other-hook-fixture.mjs");

// ---- 1. a notification and its Stop leave the copy; it is typed again, and its own hook ends it ----
for (const kind of ["kickoff", "direction", "person", "warning"]) {
  const x = await given(`n-${kind}`, kind);
  const from = writes.length;
  x.ups(NOTIFICATION);
  check(`1. ${kind}: the notification's hook leaves the copy queued`, x.queued(x.mark) === 1, x.copies());
  x.stop();
  check(`1. ${kind}: the Stop of that turn leaves it too`, x.queued(x.mark) === 1, x.copies());
  x.takeOthers(from, x.mark);
  await x.release(x.mark);
  x.ups(x.typed(x.mark).at(-1));
  x.stop();
  check(`1. ${kind}: typed twice in all, then nothing is left`, x.typed(x.mark).length === 2 && x.queued(x.mark) === 0, { typed: x.typed(x.mark).length, left: x.queued(x.mark) });
  if (kind === "kickoff") check("1. kickoff: the second typing's hook records it as taken and the turn closes it", x.row() === "NO ROW", x.row());
  x.close();
}

// ---- 2. two notifications, as one turn or as two ----
for (const [name, run] of [
  ["two prompt hooks, one Stop", (x) => { x.ups(NOTIFICATION); x.ups(NOTIFICATION); x.stop(); }],
  ["two whole turns", (x) => { x.ups(NOTIFICATION); x.stop(); x.ups(NOTIFICATION); x.stop(); }],
]) {
  const x = await given("twice", "direction");
  const from = writes.length;
  run(x);
  check(`2. ${name}: the copy is still queued`, x.queued(x.mark) === 1, x.copies());
  x.takeOthers(from, x.mark);
  await x.release(x.mark);
  x.ups(x.typed(x.mark).at(-1));
  x.stop();
  check(`2. ${name}: typed twice, nothing left`, x.typed(x.mark).length === 2 && x.queued(x.mark) === 0, x.typed(x.mark).length);
  x.close();
}

// ---- 3. a notification while the second typing is still unconfirmed ----
{
  const x = await given("second", "kickoff");
  x.ups(NOTIFICATION);
  x.stop();
  x.takeOthers(1, x.mark);
  await x.release(x.mark);
  x.ups(NOTIFICATION);
  x.stop();
  x.ups(x.typed(x.mark).at(-1));
  x.stop();
  check("3. delivered: the late hook of the second typing closes the record", x.row() === "NO ROW", x.row());
  check("3. nothing is left and there is no third typing", x.typed(x.mark).length === 2 && x.queued(x.mark) === 0, x.typed(x.mark).length);
  x.close();
}

// ---- 4. two waiting copies of different senders ----
{
  const x = await given("two", "direction", "FIRSTSENTINEL");
  x.send.person("SECONDSENTINEL");
  await x.givenUp("SECONDSENTINEL");
  const before = x.copies();
  const from = writes.length;
  const logs = logged.length;
  x.ups(NOTIFICATION);
  x.stop();
  check("4. the log counts every copy it kept", logged.slice(logs).some((l) => l.includes("kept 2 re-queued")), logged.slice(logs).filter((l) => l.includes("kept")));
  check("4. a notification and its Stop leave both copies, in their order", before.length === 2 && JSON.stringify(x.copies()) === JSON.stringify(before), { before, after: x.copies() });
  x.takeOthers(from, "FIRSTSENTINEL", "SECONDSENTINEL");
  x.ups(x.typed("SECONDSENTINEL").at(-1));
  check("4. the next real hook removes the one with its text, not the oldest", x.queued("SECONDSENTINEL") === 0 && x.queued("FIRSTSENTINEL") === 1, x.copies());
  x.stop();
  const pasted = x.pastes("FIRSTSENTINEL");
  await x.release("FIRSTSENTINEL");
  // The composer was cleared for the second write, so the body itself has to be written again.
  await waitUntil(() => x.pastes("FIRSTSENTINEL") > pasted, { label: "body written again", timeoutMs: 5000 }).catch(() => {});
  check("4. the other copy's body really reaches the pty again", x.pastes("FIRSTSENTINEL") === pasted + 1, { pasted, now: x.pastes("FIRSTSENTINEL") });
  x.close();
}
{
  // The copy written LAST still sits in the composer. A notification's hook must not say it was cleared.
  const x = await given("two-last", "direction", "FIRSTSENTINEL");
  x.send.person("SECONDSENTINEL");
  await x.givenUp("SECONDSENTINEL");
  const from = writes.length;
  x.ups(NOTIFICATION);
  x.stop();
  x.takeOthers(from, "FIRSTSENTINEL", "SECONDSENTINEL");
  const pasted = x.pastes("SECONDSENTINEL"), enters = x.enters();
  await x.release("SECONDSENTINEL");
  await waitUntil(() => x.enters() > enters, { label: "enter written", timeoutMs: 5000 }).catch(() => {});
  check("4. the retype of the copy in the composer is an Enter alone, never a second paste into it",
    x.enters() > enters && x.pastes("SECONDSENTINEL") === pasted, { enters: x.enters() - enters, pasted, now: x.pastes("SECONDSENTINEL") });
  x.close();
}

// ---- 10. a kept copy's old generation does not stay in front of the next one ----
{
  const x = await given("stale", "direction", "FIRSTSENTINEL");
  const from = writes.length;
  x.ups(NOTIFICATION);
  x.stop();
  // Loom's own notice about that hook is typed at the Stop. A notification falls into its turn too, so nothing
  // between here and the retype steps the old generation out of the queue.
  for (const [host, id, text] of writes.slice(from)) {
    if (host === x.h && id === x.s.id && !text.includes("FIRSTSENTINEL")) { x.ups(text); x.ups(NOTIFICATION); x.stop(); }
  }
  await x.release("FIRSTSENTINEL");
  // The retyped turn starts, a notification's hook falls into it, one Stop.
  x.ups(x.typed("FIRSTSENTINEL").at(-1));
  x.ups(NOTIFICATION);
  x.stop();
  x.send.direction("NEXTSENTINEL");
  await x.givenUp("NEXTSENTINEL");
  x.ups(x.typed("NEXTSENTINEL").at(-1).replace(/ /g, "  "));
  check("10. the next given-up message goes on its own re-rendered hook", x.queued("NEXTSENTINEL") === 0, x.copies());
  x.close();
}

// ---- 11. KNOWN LIMIT: our turn ran, its prompt hook was lost, and a notification's hook fell into it ----
{
  const x = await given("lost-hook", "direction", "RANSENTINEL");
  const pasted = x.pastes("RANSENTINEL");
  x.ups(NOTIFICATION);
  x.stop();
  check("11. known limit: the copy is kept although its turn may have run", x.queued("RANSENTINEL") === 1, x.copies());
  await x.release("RANSENTINEL");
  check("11. and the retype is an Enter alone, so an emptied composer starts no second turn", x.pastes("RANSENTINEL") === pasted, { pasted, now: x.pastes("RANSENTINEL") });
  x.close();
}

// ---- 8. "this turn is decided" lives on the session's Live entry and ends with it ----
{
  const x = await given("life", "direction");
  x.ups(NOTIFICATION);
  check("8. it is set on the live entry", x.live.turnDecided === true && x.live.turnProvedNothing === true, x.live.turnDecided);
  // The LAST hook decides: an unplaced prompt that finds no copy left to remove leaves the turn undecided.
  x.ups("another prompt");
  x.ups("and a third");
  check("8. a later undecided hook unmarks the turn", !x.live.turnDecided && !x.live.turnProvedNothing, x.live.turnDecided);
  x.ups(NOTIFICATION);
  // A turn that was interrupted has no Stop: the next submit ends what its hook said.
  x.h.submit(x.s.id, "a later write");
  check("8. a new submit clears it", !x.live.turnDecided && !x.live.turnProvedNothing, x.live.turnDecided);
  x.ups(NOTIFICATION);
  x.stop();
  check("8. its Stop clears it", !x.live.turnDecided && !x.live.turnProvedNothing, x.live.turnDecided);
  x.ups(NOTIFICATION);
  await x.w.stopProcess(x.s.id);
  x.w.svc.resume(x.s.id);
  const resumed = x.h.live.get(x.s.id);
  check("8. a resume has a new live entry without it", resumed !== x.live && !resumed.turnDecided && resumed.giveUpConfirmQueue.length === 0, resumed.turnDecided);
  x.w.restart({ snapshot: true, beforeResume: () => x.h.live.clear() });
  const adopted = x.w.host.live.get(x.s.id);
  check("8. a new host object (a restart) starts without it", x.w.host !== x.h && !!adopted && !adopted.turnDecided, adopted?.turnDecided);
  x.w.host.live.clear();
  x.w.db.close();
}

process.stdout.write(exitCode() ? "SOME FAILURE(S): 1 FAILURE(S)\n" : "ALL PASS\n");
finishAndExit(exitCode());
