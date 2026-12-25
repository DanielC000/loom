// Which other hooks keep a given-up, re-queued copy (a whole earlier write, a person's own terminal line) and
// which still remove it (card 8ce9aece).
import { finishAndExit } from "./_tmp-fixture.mjs";
const { NOTIFICATION, wrapped, check, exitCode, waitUntil, logged, writes, start, given } = await import("./_pty-giveup-other-hook-fixture.mjs");

// ---- 5. a whole earlier write of Loom's ----
for (const [name, echo] of [["as written", (t) => t], ["wrapped", wrapped], ["wrapped, with a line end after it", (t) => `${wrapped(t)}\n`]]) {
  const x = await start("earlier");
  x.send.direction("EARLIERSENTINEL");
  x.ups(x.typed("EARLIERSENTINEL")[0]);
  x.stop();
  x.send.direction("LATERSENTINEL");
  await x.givenUp("LATERSENTINEL");
  x.ups(echo(x.typed("EARLIERSENTINEL")[0]));
  check(`5. an earlier write ${name}: the later copy stays`, x.queued("LATERSENTINEL") === 1, x.copies());
  x.stop();
  check(`5. an earlier write ${name}: the Stop of that turn leaves it too`, x.queued("LATERSENTINEL") === 1, x.copies());
  await x.release("LATERSENTINEL");
  x.ups(x.typed("LATERSENTINEL").at(-1));
  x.stop();
  check(`5. an earlier write ${name}: typed twice, then nothing is left`, x.typed("LATERSENTINEL").length === 2 && x.queued("LATERSENTINEL") === 0, x.typed("LATERSENTINEL").length);
  x.close();
}
{
  // The same words sent twice on purpose: the hook cannot say which of the two it is, so the copy goes.
  const x = await start("same");
  x.send.warning("SAMESENTINEL");
  x.ups(x.typed("SAMESENTINEL")[0]);
  x.stop();
  x.send.warning("SAMESENTINEL");
  await x.givenUp("SAMESENTINEL");
  x.ups(x.typed("SAMESENTINEL")[0]);
  check("5. the same text sent twice: a hook with that text removes the waiting second copy", x.queued("SAMESENTINEL") === 0, x.copies());
  x.close();
}
{
  // Re-rendered, so no text match: the report is the copy's own text first, however else it was also written.
  const x = await start("same-rendered");
  x.send.warning("SAMESENTINEL");
  x.ups(x.typed("SAMESENTINEL")[0]);
  x.stop();
  x.send.warning("SAMESENTINEL");
  await x.givenUp("SAMESENTINEL");
  x.ups(x.typed("SAMESENTINEL")[0].replace(/ /g, "  "));
  check("5. the same text sent twice, the hook re-rendered: the waiting copy goes", x.queued("SAMESENTINEL") === 0, x.copies());
  x.close();
}

// ---- 6. a person's own terminal line ----
{
  const x = await given("line", "direction");
  x.h.writeStdin(x.s.id, "something a person typed\r");
  const from = writes.length;
  x.ups("something a person typed");
  check("6. a person's own line leaves the copy queued", x.queued(x.mark) === 1, x.copies());
  x.stop();
  check("6. and the Stop of their turn leaves it too", x.queued(x.mark) === 1, x.copies());
  x.takeOthers(from, x.mark);
  const pasted = x.pastes(x.mark);
  await x.release(x.mark);
  await waitUntil(() => x.pastes(x.mark) > pasted, { label: "body written again", timeoutMs: 5000 }).catch(() => {});
  check("6. their line emptied the composer, so the whole body is written again, not an Enter alone", x.pastes(x.mark) === pasted + 1, { pasted, now: x.pastes(x.mark) });
  x.ups(x.typed(x.mark).at(-1));
  x.stop();
  check("6. then nothing is left", x.queued(x.mark) === 0 && x.typed(x.mark).length === 2, x.typed(x.mark).length);
  x.close();
}
{
  // Their line reported alone says the composer is empty: nothing of the given-up text stays booked on it.
  const x = await given("line-books", "direction");
  x.h.writeStdin(x.s.id, "something a person typed\r");
  x.ups("something a person typed");
  const books = { dirty: x.live.composerDirtyLen, marks: x.live.composerDirtyMarkedGens.size, owner: x.live.composerOwnerLineage };
  check("6. the composer is booked as empty and without an owner", books.dirty === 0 && books.marks === 0 && books.owner === null, books);
  x.close();
}
{
  // A later give-up puts ITS text into the composer before the first copy is due again.
  const x = await given("line-then-other", "direction", "ASENTINEL");
  x.h.writeStdin(x.s.id, "something a person typed\r");
  const from = writes.length;
  x.ups("something a person typed");
  x.stop();
  x.takeOthers(from, "ASENTINEL");
  x.send.person("CSENTINEL");
  await x.givenUp("CSENTINEL");
  const pasted = x.pastes("ASENTINEL"), typed = x.typed("ASENTINEL").length;
  for (const m of x.live.pending) if (m.text.includes("ASENTINEL")) m.giveUpHeldUntil = 0;
  await waitUntil(() => { x.h.reconcile(); return x.typed("ASENTINEL").length > typed; }, { label: "A typed again", timeoutMs: 20000 }).catch(() => {});
  await waitUntil(() => x.pastes("ASENTINEL") > pasted, { label: "A written", timeoutMs: 5000 }).catch(() => {});
  check("6. after a person's line, a copy is still written when another give-up holds the composer", x.pastes("ASENTINEL") === pasted + 1, { pasted, now: x.pastes("ASENTINEL") });
  x.close();
}
{
  const x = await given("line-old", "direction");
  x.h.writeStdin(x.s.id, "something a person typed\r");
  x.live.pendingRawOwnerSubmitAt = 0;
  x.ups("something a person typed");
  check("6. a captured line past its age limit proves nothing: the copy goes", x.queued(x.mark) === 0, x.copies());
  x.close();
}
{
  const x = await given("line-blank", "direction");
  x.h.writeStdin(x.s.id, "   \r");
  x.ups("  ");
  check("6. a blank line is nobody's line: the copy goes", x.queued(x.mark) === 0, x.copies());
  x.close();
}
{
  const x = await given("line-on-top", "direction");
  x.h.writeStdin(x.s.id, " and more\r");
  x.ups(`${x.typed(x.mark)[0]} and more`);
  check("6. Enter on the stranded text plus more is our text arriving: the copy goes", x.queued(x.mark) === 0, x.copies());
  x.close();
}

// ---- 7. every other hook removes the copy as before ----
for (const [name, run] of [
  ["its own text", (x, t) => x.ups(t)],
  ["its text re-rendered", (x, t) => x.ups(t.replace(/ /g, "  "))],
  ["its text wrapped", (x, t) => x.ups(wrapped(t))],
  ["its text fused with more", (x, t) => x.ups(`stray words ${t}`)],
  ["its text with a character missing", (x, t) => x.ups(t.slice(0, 10) + t.slice(11))],
  ["a prompt nobody can place", (x) => x.ups("recalled from history")],
  ["a prompt hook without a text", (x) => x.ups(undefined)],
  ["a Stop alone", (x) => x.stop()],
  ["another prompt after a notification", (x) => { x.ups(NOTIFICATION); x.ups("recalled from history"); }],
  ["the Stop of a later turn", (x) => { x.ups(NOTIFICATION); x.stop(); x.stop(); }],
]) {
  const x = await given("goes", "direction");
  run(x, x.typed(x.mark)[0]);
  check(`7. ${name}: the copy goes`, x.queued(x.mark) === 0, x.copies());
  x.close();
}

// ---- 12. one turn confirms one copy: after its prompt hook, the Stop removes no further one ----
for (const [name, run] of [
  ["by its text", (x) => x.ups(x.typed("SECONDSENTINEL").at(-1))],
  ["by position", (x) => x.ups("recalled from history")],
]) {
  const x = await given("one-turn", "direction", "FIRSTSENTINEL");
  x.send.person("SECONDSENTINEL");
  await x.givenUp("SECONDSENTINEL");
  run(x);
  const left = x.copies().length;
  x.stop();
  check(`12. a hook that removed one copy ${name}: its Stop leaves the other`, left === 1 && x.copies().length === 1, { left, after: x.copies() });
  x.close();
}

// ---- 13. a declined hook does not decide the turn: its Stop acts as before ----
{
  const x = await given("same-words", "warning", "TWINSENTINEL");
  x.send.warning("TWINSENTINEL");
  await waitUntil(() => x.copies().length === 2, { label: "both re-queued", timeoutMs: 20000 }).catch(() => {});
  x.ups(x.typed("TWINSENTINEL")[0]);
  const atHook = x.copies().length;
  x.stop();
  check("13. two waiting copies with the same words: the hook removes neither, the Stop exactly one",
    atHook === 2 && x.copies().length === 1, { atHook, after: x.copies().length });
  x.close();
}

{
  // The DECLINED exit: the newer write with the same words is still outstanding.
  const x = await given("newer-words", "warning", "DECLSENTINEL");
  const from = logged.length;
  x.send.warning("DECLSENTINEL");
  x.ups(x.typed("DECLSENTINEL")[0]);
  const declined = logged.slice(from).some((l) => l.includes("DECLINED content match"));
  const marked = x.live.turnDecided, queue = x.live.giveUpConfirmQueue.length;
  x.stop();
  check("13. a declined hook leaves the turn undecided", declined && marked === false, { declined, marked });
  check("13. and its Stop acts as before: the older copy stays, the queue is stepped",
    x.queued("DECLSENTINEL") === 1 && queue === 1 && x.live.giveUpConfirmQueue.length === 0, { queued: x.queued("DECLSENTINEL"), before: queue, after: x.live.giveUpConfirmQueue.length });
  x.close();
}

// ---- 9. the log line: a class label, never content ----
{
  const lines = logged.filter((l) => l.includes("kept") && l.includes("not their confirmation"));
  const classes = new Set(lines.map((l) => /class=([a-z-]+)/.exec(l)?.[1]));
  check("9. every class is logged", ["notification", "earlier-write", "person-line"].every((c) => classes.has(c)), [...classes]);
  check("9. no line carries text", lines.length > 0 && !lines.some((l) => /SENTINEL|person typed|task-id/.test(l)), lines.slice(0, 3));
}

process.stdout.write(exitCode() ? "SOME FAILURE(S): 1 FAILURE(S)\n" : "ALL PASS\n");
finishAndExit(exitCode());
