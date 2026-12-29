// Two boots on one database for the stored-pause tests (card b4256302): no daemon, fake pty, throwaway LOOM_HOME.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { useOwnLoomHome, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { createSeamHost } from "./_seam-host-fixture.mjs";
import { commitAll } from "./_git-commit.mjs";
import { CLEAN_STALENESS } from "./_deploy-staleness-fixture.mjs";
import { waitUntil, ambientScaledBudget } from "./_wait.mjs";

useOwnLoomHome("pause-rs-");
process.env.LOOM_MCP_READY_TIMEOUT_MS = "25";
process.env.LOOM_RESUME_MODE_POLL_MS = "20"; // the boot mode-footer poll: nothing paints a footer on the fake pty
process.env.LOOM_GRACEFUL_GAP_MS = "50";
process.env.LOOM_GRACEFUL_RETRY_MS = "150";
process.env.LOOM_GRACEFUL_KILL_MS = "300";
process.env.CODEX_HOME = path.join(process.env.LOOM_HOME, "codex-home");
const home = path.join(process.env.LOOM_HOME, "home");
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR; // read ahead of the home folder by the transcript lookup
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { PtyHost } = await import("../dist/pty/host.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { runBootRecoveryPrefix } = await import("../dist/sessions/boot-backstop.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
const { firstPromptHostEvents } = await import("../dist/sessions/first-prompt.js");

export { Db, SessionService, OrchestrationControl, finishAndExit, waitUntil, randomUUID };

let failures = 0;
export const check = (name, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}${cond || detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
  if (!cond) failures++;
};
export const exitCode = () => (failures === 0 ? 0 : 1);
/** Wait for a notice; a missing one is a failed check, not a crash of the run. */
export const arrives = async (name, predicate) => {
  // At least 20 s: a queued spawn has taken over 6 s to start on a loaded host. A passing wait returns at once.
  try { await waitUntil(predicate, { label: name, timeoutMs: ambientScaledBudget(5_000, 4) }); } catch { check(`${name} arrives`, false); }
};
export const refusal = async (f) => {
  try { await f(); return ""; } catch (e) { return e.message || String(e); }
};

const now = new Date().toISOString();
const transcript = (cwd, id) => {
  const d = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(d, { recursive: true });
  // A header record, no turn: an EMPTY file is no conversation to the real engine or to Loom (card c4734171).
  fs.writeFileSync(path.join(d, `${id}.jsonl`), '{"type":"mode"}\n');
};

let worlds = 0;
/** A fresh database with one project per name in `fleets`, each holding one live manager. */
export async function makeWorld(fleets = ["a"]) {
  const root = path.join(process.env.LOOM_HOME, `w${++worlds}`);
  fs.mkdirSync(root);
  const dbFile = path.join(root, "loom.db");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  execSync("git init -q && git config user.email a@b && git config user.name a", { cwd: repo });
  commitAll(repo, "init", "-c user.email=a@b -c user.name=a");

  const openDb = () => new Db(dbFile);
  const open = () => {
    const db = openDb();
    class Host extends createSeamHost(PtyHost) {
      sent = []; // every text handed to a session on this boot, queued or delivered at once
      enqueueStdin(id, text, ...rest) { this.sent.push([id, text]); return super.enqueueStdin(id, text, ...rest); }
      getPid() { return 4242; }
      async verifyRootDeadOrForceKill() { return { pid: 4242, dead: true, identityConfirmed: true, forceKilled: false, checkFailed: false, identity: "confirmed" }; }
    }
    let svc;
    const host = new Host({
      // The first-prompt events, wired by the one function index.ts uses.
      ...firstPromptHostEvents(() => svc),
      onTurnCompleted(i) { db.incrementTurnSeq(i); },
      onEngineSessionId(i, e) { db.setEngineSessionId(i, e); },
      onBusy(i, b) { db.setBusy(i, b); },
      onContextStats() {}, onRateLimited() {},
      onExit(i) { db.setProcessState(i, "exited"); db.setBusy(i, false); },
    });
    const control = new OrchestrationControl();
    svc = new SessionService(db, host, control, {});
    return { db, host, control, svc };
  };

  let cur = open();
  for (const f of fleets) {
    cur.db.insertProject({ id: `p-${f}`, name: f, repoPath: repo, vaultPath: repo, config: { orchestration: { maxConcurrentWorkers: 10 } }, createdAt: now, archivedAt: null });
    cur.db.insertAgent({ id: `am-${f}`, projectId: `p-${f}`, name: "Mgr", startupPrompt: "MGR", position: 0, profileId: null });
    cur.db.insertAgent({ id: `ad-${f}`, projectId: `p-${f}`, name: "Dev", startupPrompt: "DEV", position: 1, profileId: null });
    transcript(repo, `eng-mgr-${f}`);
    cur.db.insertSession({ id: `mgr-${f}`, projectId: `p-${f}`, agentId: `am-${f}`, engineSessionId: `eng-mgr-${f}`, title: null, cwd: repo, processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager", gen: 0 });
  }
  let n = 0;
  const world = {
    repo, dbFile, openDb,
    get db() { return cur.db; },
    get host() { return cur.host; },
    get control() { return cur.control; },
    get svc() { return cur.svc; },
    newTask(fleet, title) {
      const id = randomUUID();
      cur.db.insertTask({ id, projectId: `p-${fleet}`, title, body: "", columnKey: "backlog", position: ++n, priority: "p2", createdAt: now, updatedAt: now });
      return id;
    },
    /** A live worker. `turns` 0 leaves it as one whose first prompt never landed: no transcript, no completed turn. */
    async worker(fleet, tag, { turns = 1 } = {}) {
      const w = await cur.svc.spawnWorker(`mgr-${fleet}`, { agentId: `ad-${fleet}`, taskId: world.newTask(fleet, tag), kickoffPrompt: "go" });
      const eng = randomUUID();
      cur.db.setEngineSessionId(w.id, eng);
      if (turns > 0) {
        transcript(w.worktreePath, eng);
        for (let i = 0; i < turns; i++) cur.db.incrementTurnSeq(w.id);
        // A completed turn is what closes the first-prompt record: report it as the host would.
        const logicalId = cur.db.getFirstPrompt(w.id).logicalId;
        cur.svc.handleFirstPrompt(w.id, { type: "confirmed", logicalIds: [logicalId], entries: [], typedByPerson: false });
        cur.svc.handleFirstPrompt(w.id, { type: "completed" });
      }
      return cur.db.getSession(w.id);
    },
    async stopProcess(id) {
      cur.host.stop(id, "hard");
      await waitUntil(() => cur.db.getSession(id).processState === "exited", { label: `${id} exited`, timeoutMs: 20000 });
    },
    /** The daemon goes down and comes back. Processes and memory are gone; the database file stays. */
    restart({ path: bootPath = "crash", pending, requester, beforeAdopt, beforeResume, capQueued, snapshot = false } = {}) {
      const resume = bootPath === "intent" ? cur.svc.liveFleetResumeSet() : null;
      const intent = bootPath === "intent"
        ? { reason: "r", managerSessionId: requester ?? `mgr-${fleets[0]}`, resume, requestedAt: new Date().toISOString(), ...(snapshot ? cur.svc.restartPendingSnapshot(resume) : {}), ...(pending ? { pending } : {}), ...(capQueued ? { capQueued } : {}) }
        : null;
      cur.db.close();
      const db0 = openDb();
      const pre = runBootRecoveryPrefix(db0);
      db0.close();
      cur = open();
      cur.svc.finishReconcilingRecycleSettles(pre.early);
      beforeAdopt?.(); // what the dead daemon left behind
      // As index.ts does: the intent's first prompts are handed over before anything can resume.
      if (intent) cur.svc.adoptRestartIntent?.(intent);
      beforeResume?.();
      const result = intent
        ? cur.svc.resumeFleetOnBoot(intent, { deployStaleness: CLEAN_STALENESS, recoveredSessionIds: pre.recovered.map((s) => s.id) })
        : cur.svc.recoverCrashOrphanedWorkers(pre.crashOrphanedWorkers, { soloManagerIds: pre.crashOrphanedManagers, recoveredSessionIds: pre.recovered.map((s) => s.id) });
      cur.svc.notifyPauseLifted();
      return result;
    },
    /** Everything this boot handed to a session. A text delivered twice shows twice. */
    queued: (id) => cur.host.sent.filter(([to]) => to === id).map(([, text]) => text).join("\n"),
    events: (kind) => ["a", "b"].flatMap((f) => cur.db.listEvents(`mgr-${f}`)).filter((e) => e.kind === kind),
  };
  return world;
}
