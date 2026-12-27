import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 543f1fb9: what follows the host's "a held turn has stalled" callback: who is told, what the event
// records, and how the companion push reads it. No pty, no engine, no daemon.
//
// RUN: from packages/daemon, `pnpm build`, then `node test/held-turn-notice-service.mjs`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-ht-"));
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { classify, alertLine } = await import("../dist/companion/attention-push.js");

const now = new Date().toISOString();
const db = new Db();
db.insertProject({ id: "p", name: "p", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: now, archivedAt: null });
db.insertAgent({ id: "a", projectId: "p", name: "t", startupPrompt: "", position: 0 });
const session = (id, role, parentSessionId = null) => db.insertSession({
  id, projectId: "p", agentId: "a", engineSessionId: `eng-${id}`, title: null, cwd: tmpHome,
  processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
  lastError: null, role, parentSessionId, taskId: null, worktreePath: null, branch: null,
});

const preBoot = new Set();
const calls = [];
const pty = {
  isLiveAndPreBoot: (id) => preBoot.has(id),
  enqueueStdin(id, text) { calls.push({ id, text }); return { delivered: false, queued: true, deliveryState: "queued" }; },
};
const sessions = new SessionService(db, pty, new OrchestrationControl());
const eventOf = (id) => db.listEventsForWorkerKinds(id, ["held_turn_stalled"]).at(-1);

try {
  session("mgr-00000000", "manager");
  for (const [tag, worker, parentBooting] of [["a manager", "wkr-11111111", false], ["a booting manager", "wkr-22222222", true], ["no manager", "wkr-33333333", false]]) {
    const parent = tag === "no manager" ? null : "mgr-00000000";
    session(worker, "worker", parent);
    preBoot.clear();
    if (parentBooting) preBoot.add(parent);
    calls.length = 0;
    sessions.handleHeldTurnStalled(worker);
    const event = eventOf(worker);
    const told = tag === "a manager";
    check(`(${tag}) the event records parentNudged=${told}`, event?.detail?.parentNudged === told);
    check(`(${tag}) the held session itself is never written to`, !calls.some((c) => c.id === worker));
    check(`(${tag}) ${told ? "the parent is told once" : "nobody is typed to"}`, calls.length === (told ? 1 : 0));
    if (told) {
      const text = calls[0]?.text ?? "";
      check(`(${tag}) the text names the session, the ways out and that a message does not help`,
        calls[0]?.id === parent && text.startsWith("[loom:held-turn]") && text.includes(worker)
        && text.includes("Ctrl-U") && text.includes("Backspace") && text.includes("Discard draft") && text.includes("cannot clear it with a message"));
    }
    const alertClass = classify("held_turn_stalled", event?.detail);
    check(`(${tag}) the companion push ${told ? "stays quiet" : "escalates"}`, alertClass === (told ? null : "escalation"));
    if (!told) {
      const line = alertLine(event, alertClass, "a project with a fairly long name");
      check(`(${tag}) its line fits and keeps the ways out and the session`,
        line.length <= 200 && line.includes("Backspace") && line.includes("Discard draft") && line.includes(worker.slice(0, 8)));
    }
  }
  check("the event outlives its session: it is a durable audit kind", (() => {
    db.deleteAgent("a");
    return eventOf("wkr-33333333") !== undefined;
  })());
} finally {
  try { db.close?.(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\n✅ ALL PASS — the held-turn notice reaches one party and is kept." : `\n❌ ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
