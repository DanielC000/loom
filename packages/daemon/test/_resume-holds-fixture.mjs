// Shared helpers of the resume hold rows (card 717ac173): a fleet with real git and a fake pty, throwaway homes only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { makeWorld, check, arrives, refusal, randomUUID, waitUntil } from "./_pause-restart-fixture.mjs";

export const { WakeService } = await import("../dist/orchestration/wake.js");
export const { CrashRecoveryWatcher, recordUnexpectedExit } = await import("../dist/orchestration/crash-recovery-watcher.js");
const { encodeProjectDir } = await import("../dist/sessions/transcript.js");
export const { EventTriggerService } = await import("../dist/orchestration/event-triggers.js");
export const { fireWebhookTarget } = await import("../dist/webhooks/ingress.js");

export const later = () => new Date(Date.now() + 10 * 60_000);
export const exited = (w, id) => waitUntil(() => w.db.getSession(id).processState === "exited", { label: `${id} exited`, timeoutMs: 20000 });
export const transcript = (cwd, eng) => {
  const d = path.join(os.homedir(), ".claude", "projects", encodeProjectDir(path.resolve(cwd)));
  fs.mkdirSync(d, { recursive: true });
  // A header record, no turn: an EMPTY file is no conversation to the real engine or to Loom (card c4734171).
  fs.writeFileSync(path.join(d, `${eng}.jsonl`), '{"type":"mode"}\n');
};
export const watcher = (w) => new CrashRecoveryWatcher({
  db: w.db, control: w.control, pty: w.host,
  resume: (id) => { w.svc.resume(id); return true; },
  isWaitingResume: (id) => w.svc.isWaitingResume(id),
  findTaskClaimRefusal: (id) => w.svc.findTaskClaimRefusal(id),
  enqueueDurableNudge: (id, role, text, taskId, opts) => w.svc.enqueueDurableNudge(id, role, text, taskId, opts),
});
export const wakes = (w) => new WakeService({
  db: w.db, pty: w.host, resume: (id) => w.svc.resumeForWake(id), isUsageLimited: () => false,
  enqueueDurable: (id, text, ctx) => w.svc.enqueueSystemNudge(id, text, ctx),
  enqueueDurableNudge: (id, role, text, taskId, opts) => w.svc.enqueueDurableNudge(id, role, text, taskId, opts),
});
export const dropped = (w, id) => w.db.listEventsForSession(id).filter((e) => e.kind === "wake_dropped").map((e) => e.detail.reason);
export const pendingWakes = (w, id) => w.db.listWakesForSession(id).length;
export const told = (w, needle) => w.queued("mgr-a").split(needle).length - 1;
export const byOwner = (w, id) => w.svc.resume(id, { allowSuperseded: true, by: "owner", origin: "rest", caller: { kind: "human" } });
export const byManager = async (w, id, source = "resume_tool") => {
  const r = await w.svc.resumeWorkerForManager("mgr-a", id, { source });
  return r.resumed ? "" : `${r.reason}: ${r.message}`;
};

/** A process that dies on its own, as index.ts's onExit records it. */
export async function die(w, id) {
  await w.stopProcess(id);
  recordUnexpectedExit(w.db, id, false);
}
/** A second worker on `taskId`, idle (its turn ended), with a transcript. */
export async function second(w, taskId) {
  const B = await w.svc.spawnWorker("mgr-a", { agentId: "ad-a", taskId, kickoffPrompt: "take over" });
  const eng = randomUUID();
  w.db.setEngineSessionId(B.id, eng);
  transcript(B.worktreePath, eng);
  w.db.incrementTurnSeq(B.id);
  const logicalId = w.db.getFirstPrompt(B.id).logicalId;
  w.svc.handleFirstPrompt(B.id, { type: "confirmed", logicalIds: [logicalId], entries: [], typedByPerson: false });
  w.svc.handleFirstPrompt(B.id, { type: "completed" });
  w.host.deliverHook(B.id, { hook_event_name: "Stop", session_id: eng });
  return w.db.getSession(B.id);
}
export async function park(w, id) {
  const r = w.svc.parkWorker("mgr-a", id, { minutes: 5, mode: "hard" });
  if (!r.parked) throw new Error(`park refused: ${r.message}`);
  await exited(w, id);
}
/** A dies by itself and B takes over its card, so its folder and branch. */
export async function pair({ aWake = false } = {}) {
  const w = await makeWorld();
  const A = await w.worker("a", "a");
  if (aWake) wakes(w).schedule(A.id, { delaySeconds: 60, note: "A-NOTE" });
  await die(w, A.id);
  const B = await second(w, A.taskId);
  check("setup: B took A's folder and branch", A.worktreePath === B.worktreePath && A.branch === B.branch);
  return { w, A, B };
}

/** Make every look under `root` fail with EACCES. Returns the undo. */
export function deny(root) {
  const low = path.resolve(root).toLowerCase();
  const hit = (p) => { const r = path.resolve(String(p)).toLowerCase(); return r === low || r.startsWith(low + path.sep); };
  const err = () => Object.assign(new Error("EACCES"), { code: "EACCES" });
  const saved = [];
  const patch = (o, k, f) => { const real = o[k]; saved.push([o, k, real]); o[k] = (p, ...a) => (hit(p) ? f() : real.call(o, p, ...a)); };
  patch(fs, "existsSync", () => false);
  for (const k of ["readdirSync", "statSync", "lstatSync"]) patch(fs, k, () => { throw err(); });
  for (const k of ["readdir", "stat", "lstat"]) patch(fs.promises, k, () => Promise.reject(err()));
  syncBuiltinESMExports();
  return () => { for (const [o, k, f] of saved) o[k] = f; syncBuiltinESMExports(); };
}
export const projects = path.join(os.homedir(), ".claude", "projects");
/** A restart while no transcript can be read, so every session it wanted back is listed as waiting. */
export function restartUnreadable(w, opts) {
  const undo = deny(projects);
  try { w.restart(opts); } finally { undo(); }
}
