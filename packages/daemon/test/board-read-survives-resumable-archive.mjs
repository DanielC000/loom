import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 53d7f982: a session's board-read snapshot (`board_read:<sid>:<pid>`) used to be purged by EVERY
// archiveSession, so the exit auto-archive / crash backstop erased it and a later Resume's idle nudge said
// "[loom:board-delta] not computed". Proves: read -> exit-archive (SessionService.archiveOnExit) / crash
// backstop (snapshotAndArchiveRecovered) -> restore (resume) -> the delta is COMPUTED and sees a card added
// while exited. Negative arms: a retirement archive (default archiveSession) still purges; a recycle
// successor inherits the predecessor's snapshot but never across projects; the boot sweep reclaims snapshots
// of deleted / long-archived sessions and spares fresh-archived and live ones.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-brsra-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { SessionService } = await import("../dist/sessions/service.js");
const { OrchestrationControl } = await import("../dist/orchestration/control.js");
const { snapshotAndArchiveRecovered } = await import("../dist/sessions/boot-backstop.js");
const { recordBoardRead, computeBoardDelta } = await import("../dist/orchestration/board-read.js");

const now = new Date().toISOString();
const dbFile = path.join(tmpHome, "brsra.db");
const db = new Db(dbFile);
const pty = { enqueueStdin: () => ({ delivered: false }), getPendingEntries: () => [] };
const sessions = new SessionService(db, pty, new OrchestrationControl());

function makeProject(id) {
  db.insertProject({ id, name: id, repoPath: "C:/" + id, vaultPath: "C:/" + id, config: {}, createdAt: now, archivedAt: null, reserved: false });
  db.insertTask({ id: id + "-t1", projectId: id, title: "T1", body: "", columnKey: "todo", priority: "p2", position: 0, createdAt: now, updatedAt: now });
  db.insertAgent({ id: id + "-agent", projectId: id, name: id, startupPrompt: "BRIEF", position: 0 });
}
function seed(id, projectId, role = "manager", extra = {}) {
  db.insertSession({
    id, projectId, agentId: projectId + "-agent", engineSessionId: "eng-" + id, title: null, cwd: "C:/f",
    processState: "exited", resumability: "resumable", busy: false, createdAt: now, lastActivity: now,
    lastError: null, role, ...extra,
  });
}
const snap = (sid, pid) => recordBoardRead(db, sid, pid, now);
const computed = (sid, pid) => computeBoardDelta(db, sid, pid, db.listTasks(pid)).computed === true;

try {
  makeProject("p1");
  makeProject("p2");

  // (1) exit auto-archive keeps the snapshot; resume (restoreSession) sees a computed delta incl. a new card.
  seed("m-exit", "p1");
  snap("m-exit", "p1");
  check("(1) positive control: snapshot exists before exit", computed("m-exit", "p1"));
  sessions.archiveOnExit(db.getSession("m-exit"));
  check("(1) archiveOnExit really archived the session", db.getSession("m-exit").archivedAt != null);
  db.insertTask({ id: "p1-t2", projectId: "p1", title: "Added while exited", body: "", columnKey: "todo", priority: "p2", position: 1, createdAt: now, updatedAt: now });
  db.restoreSession("m-exit"); // what resume() does
  const d1 = computeBoardDelta(db, "m-exit", "p1", db.listTasks("p1"));
  check("(1) after exit-archive + resume the delta is computed", d1.computed === true);
  check("(1) and it reports the card created while the session was exited", d1.computed && d1.createdCount === 1 && d1.created[0].id === "p1-t2");

  // (2) crash backstop keeps it too.
  seed("m-crash", "p1");
  snap("m-crash", "p1");
  snapshotAndArchiveRecovered(db, [db.getSession("m-crash")]);
  check("(2) crash backstop archived the session", db.getSession("m-crash").archivedAt != null);
  check("(2) crash backstop kept the snapshot", computed("m-crash", "p1"));

  // (3) negative control: a retirement archive (default) still purges.
  seed("m-retire", "p1");
  snap("m-retire", "p1");
  db.archiveSession("m-retire");
  check("(3) a plain (retirement) archiveSession still purges the snapshot", !computed("m-retire", "p1"));

  // (4) recycle successor inherits (same project only); platform successor inherits every project it read.
  seed("old-mgr", "p1");
  snap("old-mgr", "p1");
  snap("old-mgr", "p2"); // a manager's snapshot of ANOTHER project must NOT cross
  seed("new-mgr", "p1", "manager", { recycledFrom: "old-mgr", gen: 1 });
  check("(4) manager successor inherits the predecessor's own-project snapshot", computed("new-mgr", "p1"));
  check("(4) manager successor does NOT inherit another project's snapshot", !computed("new-mgr", "p2"));
  seed("old-lead", "p1", "platform");
  snap("old-lead", "p1");
  snap("old-lead", "p2");
  seed("new-lead", "p1", "platform", { recycledFrom: "old-lead", gen: 1 });
  check("(4) platform successor inherits each project the predecessor read", computed("new-lead", "p1") && computed("new-lead", "p2"));
  // predecessor in a DIFFERENT project than the successor: nothing is copied.
  seed("old-x", "p2");
  snap("old-x", "p2");
  seed("new-x", "p1", "manager", { recycledFrom: "old-x", gen: 1 });
  check("(4) a predecessor from a different project is never inherited from", !computed("new-x", "p2") && !computed("new-x", "p1"));
  // a plain (non-recycle) insert inherits nothing
  seed("fresh-mgr", "p1");
  check("(4) a non-recycle session starts with no snapshot", !computed("fresh-mgr", "p1"));

  // (5) boot sweep: reclaims missing-session + long-archived; spares recently archived and live.
  seed("old-arch", "p1");
  snap("old-arch", "p1");
  db.archiveSession("old-arch", new Date(Date.now() - 40 * 86_400_000).toISOString(), { keepBoardRead: true });
  seed("recent-arch", "p1");
  snap("recent-arch", "p1");
  db.archiveSession("recent-arch", undefined, { keepBoardRead: true });
  seed("live-one", "p1", "manager", { processState: "live" });
  snap("live-one", "p1");
  db.setMeta("board_read:ghost-session:p1", JSON.stringify({ at: now, cards: {} })); // session row never existed
  const removed = db.sweepStaleBoardReadSnapshots(new Date(Date.now() - 30 * 86_400_000).toISOString());
  check("(5) sweep removes exactly the long-archived + missing-session snapshots", removed === 2);
  check("(5) long-archived snapshot reclaimed", !computed("old-arch", "p1"));
  check("(5) ghost-session snapshot reclaimed", db.getMeta("board_read:ghost-session:p1") === undefined);
  check("(5) recently archived snapshot spared", computed("recent-arch", "p1"));
  check("(5) live session snapshot spared", computed("live-one", "p1"));
} finally {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best-effort */ }
}

console.log(failures === 0
  ? "\n✅ ALL PASS — board-read snapshots survive the exit/crash archive into a resume, are inherited by same-project recycle successors, and are reclaimed by the boot sweep; retirement still purges."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
