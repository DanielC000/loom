// The first-prompt record for codex (card 96c8bd32): PtyHost reports given, written and, only when the turn ends,
// taken. A scripted fake codex pty; no codex process. The judge's codex verdicts are checked on their own.
process.env.LOOM_CODEX_SUBMIT_ENTER_DELAY_MS = "20";
process.env.LOOM_CODEX_BUSY_STALE_MS = "300";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`); if (!cond) failures++; };

process.env.LOOM_HOME = mkdtempManaged("loom-fp-codex-");
process.env.CODEX_HOME = mkdtempManaged("loom-fp-codexhome-");

const { PtyHost } = await import("../dist/pty/host.js");

let onData = null;
class FakeCodexHost extends PtyHost {
  sweepOrphanedDescendants() {}
  reapExitedDescendants() {}
  async probeRootSurvival() { return { foundAlive: false, identityConfirmed: false, enumerationFailed: false }; }
  async captureRootCreationRow() { return null; }
  createCodexPty() {
    let exit = null;
    return { pid: 5150, write() {}, onData(cb) { onData = cb; return { dispose() {} }; }, onExit(cb) { exit = cb; return { dispose() {} }; }, kill() { const cb = exit; exit = null; cb?.({ exitCode: 0 }); }, resize() {} };
  }
}

const events = [];
const host = new FakeCodexHost({
  onEngineSessionId() {}, onContextStats() {}, onRateLimited() {}, onBusy() {}, onExit() {}, onTurnCompleted() {},
  onFirstPrompt(sessionId, e) { events.push({ sessionId, ...e }); },
});
host.spawn({ sessionId: "c1", cwd: "/fake/codex/worktree", permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex", startupPrompt: "do the task" });
const of = (type) => events.filter((e) => e.type === type);
const id = of("given")[0]?.logicalId;
check("given: once, at spawn, with an identity", of("given").length === 1 && typeof id === "string", events);
check("not written before codex is ready", of("written").length === 0, events);

onData("OpenAI Codex (v1.2.3)\n│ model:     gpt-6-astra medium                          │\n›  Ask Codex to do anything\n");
await waitUntil(() => of("written").length > 0, { label: "kickoff written" });
check("written: the kickoff's own identity", of("written")[0].logicalIds.includes(id), events);
check("not taken while the turn runs", of("confirmed").length === 0, events);
await new Promise((r) => setTimeout(r, 60)); // past the Enter delay
onData("Working (1s • esc to interrupt)\n");
await waitUntil(() => of("completed").length > 0, { label: "turn completed" });
check("taken: at the turn's end, for the entry that was the kickoff, then completed",
  of("confirmed").length === 1 && of("confirmed")[0].logicalIds.includes(id) && events.findIndex((e) => e.type === "confirmed") < events.findIndex((e) => e.type === "completed"), events);

const fp = await import("../dist/sessions/first-prompt.js").catch(() => ({}));
const { Db } = await import("../dist/db.js");
const db = new Db(`${process.env.LOOM_HOME}/judge.db`);
const session = (sid) => ({ id: sid, role: "worker", harness: "codex", cwd: process.env.LOOM_HOME, engineSessionId: null });
const given = (sid, patch) => { db.putFirstPrompt?.(sid, "lid", new Date().toISOString()); db.updateFirstPrompt?.(sid, patch); };
given("never", {});
check("judge: a codex kickoff never written is lost", fp.judgeFirstPrompt?.(db, session("never"), false) === "lost");
given("wrote", { writtenAt: new Date().toISOString() });
check("judge: a written one is unchecked, never lost", fp.judgeFirstPrompt?.(db, session("wrote"), false) === "unchecked");
given("carried", {});
check("judge: one that can still be delivered is not judged", fp.judgeFirstPrompt?.(db, session("carried"), true) === null);
db.close();

// ── a codex that exits without ever having had a pid is a failed launch ──
let exitDead = null;
host.createCodexPty = () => ({ pid: 0, write() {}, onData() { return { dispose() {} }; }, onExit(cb) { exitDead = cb; return { dispose() {} }; }, kill() {}, resize() {} });
host.spawn({ sessionId: "c2", cwd: "/fake/codex/worktree", permission: {}, geometry: { cols: 120, rows: 40 }, sessionEnv: {}, role: "worker", harness: "codex", startupPrompt: "do the task" });
exitDead?.({ exitCode: 1 });
const c2 = events.filter((e) => e.sessionId === "c2");
check("exit without a pid: reported as a failed launch, with the kickoff's identity",
  c2[0]?.type === "given" && c2.some((e) => e.type === "launch-failed" && e.logicalId === c2[0].logicalId), c2);

await finishAndExit(failures === 0 ? 0 : 1);
