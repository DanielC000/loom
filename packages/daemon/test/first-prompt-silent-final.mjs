// A waiting resume that ends for good: the first prompt is judged and told, and the manager hears of the ending exactly
// once (card c4734171).
import fs from "node:fs";
import path from "node:path";
import { finishAndExit } from "./_tmp-fixture.mjs";
import {
  makeWorld, check, exitCode, reboot, settle, row, taken, transcriptFile, waitUntil, randomUUID,
} from "./_first-prompt-silent.mjs";

const projects = () => path.dirname(path.dirname(transcriptFile(".", "x")));
const LOSS = "[loom:first-prompt-";
const ENDED = "no longer waits and will not be resumed";
const INPUT = "[loom:resume-input-undelivered]";

/** A worker listed as waiting for its transcript folder, which is then back. `file` is what its transcript is then. */
async function waiting(tag, file) {
  const w = await makeWorld();
  const { s } = await taken(w, tag, file);
  w.db.incrementTurnSeq("mgr-a");
  const away = `${projects()}-away`;
  fs.renameSync(projects(), away);
  fs.mkdirSync(projects());
  await reboot(w, { path: "intent" });
  const back = () => { fs.rmdirSync(projects()); fs.renameSync(away, projects()); };
  return { w, s, back, listed: w.svc.isWaitingResume(s.id) };
}

/** What the manager was handed from `from` on, counted by kind. */
function heard(w, from) {
  const texts = w.host.sent.slice(from).filter(([to]) => to === "mgr-a").map((x) => String(x[1]));
  const all = texts.join("\n");
  const n = (needle) => all.split(needle).length - 1;
  return { loss: n(LOSS), ended: n(ENDED), input: n(INPUT), all };
}
const only = (h, kind) => ["loss", "ended", "input"].every((k) => h[k] === (k === kind ? 1 : 0));

/** A later worker of the same card and folder that has had a turn. */
function newerWorker(w, s) {
  const old = w.db.getSession(s.id);
  const id = randomUUID();
  w.db.insertSession({ ...old, id, engineSessionId: randomUUID(), processState: "exited", createdAt: new Date(Date.parse(old.createdAt) + 60_000).toISOString() });
  w.db.incrementTurnSeq(id);
  return id;
}

async function retry(w) {
  const from = w.host.sent.length;
  const out = await w.svc.retryDeferredResumesOnce();
  await settle(w);
  return { from, out };
}

const CASES = [
  // tag, transcript, what is done to the record before the retry, what the manager hears
  { name: "no file, prompt recorded as taken", tag: "nofile", file: "absent", expect: "loss" },
  { name: "no file, no record", tag: "norec", file: "absent", before: (w, s) => w.db.closeFirstPrompt(s.id, "delete"), expect: "ended" },
  { name: "no file, loss already told", tag: "told", file: "absent", before: (w, s) => w.db.updateFirstPrompt(s.id, { state: "lost", lostAt: new Date().toISOString(), toldAt: new Date().toISOString() }), expect: "ended" },
  { name: "empty file, record ended", tag: "ended", file: "empty", before: (w, s) => w.db.closeFirstPrompt(s.id, "ended"), expect: "ended" },
  { name: "no file, record ended", tag: "ended2", file: "absent", before: (w, s) => w.db.closeFirstPrompt(s.id, "ended"), expect: "ended" },
  { name: "invalid engine id", tag: "badid", file: "absent", before: (w, s) => w.db.db.prepare("UPDATE sessions SET engine_session_id = ? WHERE id = ?").run("../bad", s.id), expect: "loss" },
];

for (const c of CASES) {
  const { w, s, back, listed } = await waiting(c.tag, c.file);
  c.before?.(w, s);
  back();
  const { from } = await retry(w);
  const h = heard(w, from);
  check(`A. ${c.name}: the wait ends and the manager hears of it once`, listed && !w.svc.isWaitingResume(s.id) && only(h, c.expect), { listed, ...h });
  check(`A. ${c.name}: no doubled full stop`, !h.all.includes(".."), h.all);
  const again = await retry(w);
  check(`A. ${c.name}: nothing more on the next retry`, heard(w, again.from).all === "", heard(w, again.from).all);
  w.db.close();
}

// ── the card went to a newer worker: no loss is told and no spawn advised, although the transcript refusal comes first ──
for (const file of ["absent", "empty"]) {
  const { w, s, back, listed } = await waiting(`newer-${file}`, file);
  newerWorker(w, s);
  back();
  const { from } = await retry(w);
  const h = heard(w, from);
  check(`B. ${file}, newer worker: one message, that the wait ended`, listed && only(h, "ended"), h);
  check(`B. ${file}, newer worker: it says who has the card and advises no spawn`, h.all.includes(". Its card is with the newer worker.") && !/spawn/i.test(h.all), h.all);
  check(`B. ${file}, newer worker: the record is not judged`, row(w, s.id)?.state === "taken", row(w, s.id));
  w.db.close();
}

// ── the exact words: the folder is still there, so nothing says the card is free ──
const LOOK = "Its seat is free. Look at its worktree and commits first; only if nothing was done and nobody else has its card, spawn the card again; else ask the owner.";
const ending = (s, reason, after) => `[loom:resume-waiting] worker ${s.id} (task ${s.taskId}) no longer waits and will not be resumed: ${reason}. ${after}`;
{
  // A worker past its first turn (no record left), with work in its folder that nothing else names.
  const { w, s, back } = await waiting("draft", "absent");
  w.db.closeFirstPrompt(s.id, "delete");
  w.db.incrementTurnSeq(s.id);
  fs.writeFileSync(path.join(s.worktreePath, "draft.txt"), "not committed\n");
  back();
  const { from } = await retry(w);
  const h = heard(w, from);
  check("E. work in the folder: look first, spawn only if nothing was done",
    h.all.split("\n").includes(ending(s, "session is no longer resumable (engine transcript missing)", LOOK)), h.all);
  w.db.close();
}
{
  const { w, s, back } = await waiting("once", "empty");
  w.db.closeFirstPrompt(s.id, "ended");
  back();
  const { from } = await retry(w);
  const h = heard(w, from);
  const reason = "Look at its worktree and commits first. Only if nothing was done and nobody else has its card, start it or spawn its card again; else ask the owner. Not resumed: its transcript holds no conversation";
  check("E. empty transcript: the advice is in the reason and is not said twice", h.all.split("\n").includes(ending(s, reason, "Its seat is free.")), h.all);
  w.db.close();
}

// ── a spawn for the card in flight decides nothing: the entry waits for the next retry ──
for (const fails of [true, false]) {
  const { w, s, back } = await waiting(`inflight-${fails ? "fails" : "works"}`, "absent");
  back();
  w.svc.inFlightSpawnTaskIds.add(s.taskId);
  const first = await retry(w);
  const name = `F. a spawn in flight that ${fails ? "fails" : "succeeds"}`;
  check(`${name}: meanwhile nothing is said and the entry stays listed`,
    w.svc.isWaitingResume(s.id) && first.out.waiting.includes(s.id) && only(heard(w, first.from), "none") && row(w, s.id)?.state === "taken", heard(w, first.from));
  if (!fails) newerWorker(w, s);
  w.svc.inFlightSpawnTaskIds.delete(s.taskId);
  const { from } = await retry(w);
  const h = heard(w, from);
  check(`${name}: then ${fails ? "the loss is told" : "no loss is told"}`, !w.svc.isWaitingResume(s.id) && only(h, fails ? "loss" : "ended"), h);
  w.db.close();
}

// ── input sent during the wait, with nothing carried from before it ──
for (const [name, lose] of [["no record", true], ["prompt recorded as taken", false]]) {
  const { w, s, back } = await waiting(`input-${lose ? "norec" : "taken"}`, "absent");
  if (lose) w.db.closeFirstPrompt(s.id, "delete");
  w.svc.messageWorker("mgr-a", s.id, "MSG-DURING-WAIT");
  back();
  const { from } = await retry(w);
  const h = heard(w, from);
  // With a loss as well there are two facts and, today, two messages.
  check(`C. input and ${name}: the input is handed back once, with no "wait ended" beside it`,
    h.input === 1 && h.ended === 0 && h.loss === (lose ? 0 : 1), h);
  w.db.close();
}

// ── a worktree that is gone ──
{
  const { w, s, back } = await waiting("gone", "absent");
  w.svc.messageWorker("mgr-a", s.id, "MSG-DURING-WAIT");
  back();
  fs.rmSync(s.worktreePath, { recursive: true, force: true });
  w.svc.deferredRetryTiming = { intervalMs: 1, maxTicks: 500 };
  const from = w.host.sent.length;
  await waitUntil(async () => { await w.svc.retryDeferredResumesOnce(); return !w.svc.isWaitingResume(s.id); }, { label: "the gone worktree ends the wait", timeoutMs: 20000 });
  await settle(w);
  const h = heard(w, from);
  check("D. gone worktree with input sent during the wait: one message", only(h, "input"), h);
  w.db.close();
}

await finishAndExit(exitCode());
