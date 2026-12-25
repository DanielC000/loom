// An engine notification is no proof that a first prompt arrived (card c4734171, point 1).
import fs from "node:fs";
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reach, reboot, spawnWorker, got, row, transcriptFile, typedOn, waitUntil, LOST, TAG,
} from "./_first-prompt-silent.mjs";

const NOTIFICATION = "<task-notification>\n<task-id>x</task-id>\n</task-notification>";
const record = (s, eng, extra) => fs.appendFileSync(transcriptFile(s.worktreePath, eng),
  JSON.stringify({ type: "user", timestamp: new Date().toISOString(), ...extra }) + "\n");
const tick = () => new Promise((r) => setTimeout(r, 5));

for (const [name, extra, lost] of [
  ["a notification record", { origin: { kind: "task-notification" }, message: { role: "user", content: NOTIFICATION } }, true],
  ["a notification by its tag alone", { message: { role: "user", content: [{ type: "text", text: NOTIFICATION }] } }, true],
  ["(healthy) a person's own record", { origin: { kind: "human" }, message: { role: "user", content: "hello" } }, false],
]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "n");
  const eng = await reach(w, s, { write: true });
  await tick();
  record(s, eng, extra);
  await reboot(w, {});
  check(`1. ${name}: ${lost ? "the loss is said" : "nothing is said"}`,
    lost ? got(w, s.id).includes(LOST) && got(w, "mgr-a").includes(s.id) : !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")),
    { session: got(w, s.id), row: row(w, s.id) });
  w.db.close();
}
for (const [name, notification] of [["the prompt hook reports a notification", true], ["(healthy) the prompt hook reports the kickoff", false]]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "h");
  const eng = await reach(w, s, { write: true });
  w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: notification ? NOTIFICATION : typedOn(w.host, s.id, "KICKSENTINEL")[0] });
  const r = row(w, s.id);
  check(`1. ${name}: ${notification ? "not credited, and not counted as another turn" : "taken"}`,
    notification ? r.state === "given" && !r.other_turn_at : r.state === "taken", r);
  w.db.close();
}

// After a notification took the submit, the kickoff's own hook is credited in every form the engine reports it
// in; a person's line is not, before or after that hook, nor a recalled one; and a hook with no text is not.
const wrapped = (t) => `\n\n<pasted_content id="ab12">\n${t}\n</pasted_content id="ab12">\n`;
const bare = (t) => `<pasted_content id="ab12">\n${t}\n</pasted_content id="ab12">`;
const blocks = (t) => wrapped(t.slice(0, 9)) + wrapped(t.slice(9)).replaceAll('"ab12"', '"cd34"'); // one id per block
for (const [name, form] of [["as written", (t) => t], ["a full wrap", wrapped], ["a bare wrap", bare], ["two blocks", blocks], ["other line ends", (t) => t.replace(/\n/g, "\r\n")]]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "w");
  const eng = await reach(w, s, { write: true });
  const hook = (prompt) => w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt });
  const typed = typedOn(w.host, s.id, "KICKSENTINEL")[0];
  hook(NOTIFICATION);
  hook(form(typed));
  check(`1. notification, then the kickoff ${name}: taken`, row(w, s.id)?.state === "taken", { row: row(w, s.id), report: form(typed).slice(0, 200) });
  w.db.close();
}
for (const [name, before] of [["typed before the notification's hook", true], ["typed after it", false], ["recalled from history", "recall"], ["a hook with no text", "none"]]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "p");
  const eng = await reach(w, s, { write: true });
  const hook = (prompt) => w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, ...(prompt === undefined ? {} : { prompt }) });
  const typed = typedOn(w.host, s.id, "KICKSENTINEL")[0];
  if (before === true) w.host.writeStdin(s.id, "a person's line\r");
  hook(NOTIFICATION);
  if (before === false) w.host.writeStdin(s.id, "a person's line\r");
  if (before === "recall") w.host.writeStdin(s.id, "\x1b[A\r");
  hook(before === "none" ? undefined : before === "recall" ? "an older line" : "a person's line");
  check(`1. ${name}: the kickoff is not credited`, row(w, s.id)?.state === "given", row(w, s.id));
  hook(typed);
  check(`1. ${name}: the kickoff's own hook is still credited afterwards`, row(w, s.id)?.state === "taken", row(w, s.id));
  w.db.close();
}
// A record that holds a notification block and the kickoff's own is a turn; so is nothing less than all of it.
for (const [name, extra, lost] of [
  ["a notification block beside the kickoff", { message: { role: "user", content: [{ type: "text", text: NOTIFICATION }, { type: "text", text: "KICKSENTINEL do the task" }] } }, false],
  ["a record the engine marks as a notification, with no tag", { origin: { kind: "task-notification" }, message: { role: "user", content: "a background task finished" } }, true],
]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "b");
  const eng = await reach(w, s, { write: true });
  await tick();
  record(s, eng, extra);
  await reboot(w, {});
  check(`1. ${name}: ${lost ? "the loss is said" : "nothing is said"}`,
    lost ? got(w, s.id).includes(LOST) : !TAG.test(got(w, s.id)) && !TAG.test(got(w, "mgr-a")), { session: got(w, s.id), row: row(w, s.id) });
  w.db.close();
}

// The kickoff's own hook right after a notification's: it is still credited.
{
  const w = await makeWorld();
  const s = await spawnWorker(w, "h2");
  const eng = await reach(w, s, { write: true });
  w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: NOTIFICATION });
  w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt: typedOn(w.host, s.id, "KICKSENTINEL")[0] });
  check("1. notification, then the kickoff's hook: taken", row(w, s.id)?.state === "taken", row(w, s.id));
  w.db.close();
}

// What a notification leaves owed is paid once, and nothing is owed that no notification took. Read from what each
// prompt hook credits: `lost` is what a `confirmed` event carries.
for (const [name, steps] of [
  ["the kickoff's hook a second time: credited once", async ({ hook, typed }) => { hook(NOTIFICATION); hook(typed()); hook(typed()); }],
  ["a notification with no submit outstanding leaves nothing owed", async ({ hook, typed, stop }) => { stop(); hook(NOTIFICATION); hook(typed()); }],
  ["a new submit owes nothing from the one before", async ({ w, s, hook, stop }) => {
    hook(NOTIFICATION);
    stop();
    w.svc.messageWorker("mgr-a", s.id, "SECOND-MSG");
    await waitUntil(() => typedOn(w.host, s.id, "SECOND-MSG").length > 0, { label: "second message typed", timeoutMs: 20000 });
    stop(); // its own prompt hook is lost
    hook(typedOn(w.host, s.id, "SECOND-MSG")[0]);
  }],
]) {
  const w = await makeWorld();
  const s = await spawnWorker(w, "owed");
  const eng = await reach(w, s, { write: true });
  const credited = [];
  const real = w.svc.handleFirstPrompt.bind(w.svc);
  w.svc.handleFirstPrompt = (id, e) => { if (e.type === "confirmed") credited.push(e.logicalIds); real(id, e); };
  const hook = (prompt) => w.host.deliverHook(s.id, { hook_event_name: "UserPromptSubmit", session_id: eng, prompt });
  const stop = () => w.host.deliverHook(s.id, { hook_event_name: "Stop", session_id: eng });
  await steps({ w, s, hook, stop, typed: () => typedOn(w.host, s.id, "KICKSENTINEL")[0] });
  check(`1. ${name}`, credited.length > 0 && credited.at(-1).length === 0, credited);
  w.db.close();
}

await finishAndExit(exitCode());
