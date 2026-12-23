// The stored pause (card b4256302): unreadable values, failed writes, recycle successors, deletes and kill-all order.
// Faults are injected with SQLite triggers on the real Db, or with a fake PauseStore.
import {
  makeWorld, check, exitCode, refusal, SessionService, OrchestrationControl,
} from "./_pause-restart-fixture.mjs";
import { finishAndExit } from "./_tmp-fixture.mjs";

const KEY = "orchestration-pause-v1";

const w = await makeWorld();
/** A second daemon's view of what is on disk right now. */
const nextBoot = () => {
  const db = w.openDb();
  const control = new OrchestrationControl();
  new SessionService(db, w.host, control, {});
  const seen = { paused: control.isGloballyPaused(), scopes: control.pausedScopes(), pauses: control.standingPauses(), control, db };
  db.close();
  return seen;
};
const sql = (text) => w.db.db.exec(text);
const memStore = (initial) => {
  const s = {
    value: initial, kept: undefined, fail: false, writes: 0,
    read: () => s.value,
    write: (v) => { if (s.fail) throw new Error("disk is full"); s.writes++; s.value = v; },
    keepUnreadable: (v) => { s.kept = v; },
  };
  return s;
};

// ── no key: boots as before ──
check("absent: no stored pause means not paused", w.db.getMeta(KEY) === undefined && !nextBoot().paused);

// ── a value that cannot be understood means paused, is kept, and Resume really clears it ──
for (const [name, raw] of [["corrupt", "{not json"], ["unknown version", '{"v":2,"pauses":[]}'], ["empty", ""], ["unknown entry", '{"v":1,"pauses":[{"scope":"fleet"}]}']]) {
  w.db.setMeta(KEY, raw);
  const db = w.openDb();
  const control = new OrchestrationControl();
  new SessionService(db, w.host, control, {});
  check(`${name}: globally paused and marked unreadable`, control.isGloballyPaused() && control.standingPauses()[0]?.unreadable === true, control.standingPauses());
  check(`${name}: the raw value is kept`, db.getMeta(`${KEY}.unreadable`) === raw);
  check(`${name}: still unreadable and paused on the boot after`, nextBoot().pauses[0]?.unreadable === true);
  control.resume("global");
  db.close();
  check(`${name}: after Resume the next boot is not paused`, !nextBoot().paused && w.db.getMeta(KEY) === undefined, w.db.getMeta(KEY));
}

// ── a read that throws ──
{
  const s = memStore("untouched");
  s.read = () => { throw new Error("database is locked"); };
  const c = new OrchestrationControl();
  c.load(s);
  check("read throws: paused, and the stored value is not overwritten", c.isGloballyPaused() && s.writes === 0 && s.value === "untouched");
}

// ── failed writes: the brake never comes off, and the caller is told ──
{
  const s = memStore();
  const c = new OrchestrationControl();
  c.load(s);
  s.fail = true;
  const warnings = c.pause("global");
  check("failed pause: paused anyway, with a warning", c.isPaused("x") && c.isUnsaved() && /restart would lift it/.test(warnings.join()), warnings);
  s.fail = false;
  check("failed pause: pausing again writes it", c.pause("global").length === 0 && !c.isUnsaved() && /global/.test(s.value ?? ""));
  s.fail = true;
  const lift = c.resume("global");
  check("failed lift: lifted now, and says it will come back", !c.isPaused("x") && c.isUnsaved() && /come back at the next restart/.test(lift.join()), lift);
  const after = new OrchestrationControl();
  after.load(memStore(s.value));
  check("failed lift: a restart is paused again", after.isGloballyPaused());
  s.fail = false;
  c.resume("global");
  check("failed lift: lifting again clears the stored value", s.value === undefined && !c.isUnsaved());
}

// ── stored lineages are united with the recycle links, never narrowed ──
{
  const stored = JSON.stringify({ v: 1, pauses: [{ scope: "lineage", since: "2026-01-02T03:04:05.000Z", ids: ["m1", "m2"], chain: ["m1", "m2"] }] });
  const s = memStore(stored);
  const c = new OrchestrationControl();
  c.resolveLineage = (id) => (id === "m1" ? ["m1"] : ["m2", "m3"]);
  c.load(s);
  check("union: stored ids and a later generation are both covered", ["m1", "m2", "m3"].every((id) => c.isPaused(id)));
  check("union: the pause is listed by the newest id, dated as stored, and saved", c.pausedScopes().join() === "m3" && c.standingPauses()[0].since === "2026-01-02T03:04:05.000Z" && s.value.includes("m3"), c.standingPauses());
  const broken = new OrchestrationControl();
  broken.resolveLineage = () => { throw new Error("locked"); };
  broken.load(memStore(stored));
  check("union: links that cannot be read leave the stored ids covered", broken.isPaused("m1") && broken.isPaused("m2"));
}
{
  const c = new OrchestrationControl();
  c.resolveLineage = () => { throw new Error("database is locked"); };
  const warnings = c.pause("m9");
  check("pause with unreadable links: the given id is paused, with a warning", c.isPaused("m9") && /generations/.test(warnings.join()), warnings);
}

// ── past pauses are evicted before a standing one ──
{
  const c = new OrchestrationControl();
  let t = 1000;
  c.now = () => ++t;
  c.pause("m1");
  const at = t + 1;
  t += 5;
  for (let i = 0; i < 150; i++) { c.pause("m2"); c.resume("m2"); }
  check("history: a standing pause keeps its entry past 100 later ones", c.wasPausedAt("m1", at));
}

// ── a recycle successor's row and its place in the pause are written together ──
const successor = (id, patch = {}) => ({ ...w.db.getSession("mgr-a"), id, recycledFrom: "mgr-a", processState: "exited", engineSessionId: null, ...patch });
w.control.pause("mgr-a");
{
  const why = await refusal(() => w.db.insertSession(successor("bad-row", { cwd: null })));
  check("failed insert: no listed id that never existed", why !== "" && w.control.pausedScopes().join() === "mgr-a" && nextBoot().scopes.join() === "mgr-a", w.control.pausedScopes());
}
{
  sql("CREATE TRIGGER fail_marker BEFORE UPDATE OF recycle_settle_pending_for ON sessions BEGIN SELECT RAISE(ABORT, 'marker'); END");
  const why = await refusal(() => w.db.insertRecycleSuccessor(successor("rolled-back"), "mgr-a"));
  sql("DROP TRIGGER fail_marker");
  check("rolled-back recycle: neither row nor listed id, in memory or on disk", /marker/.test(why) && !w.db.getSession("rolled-back") && w.control.pausedScopes().join() === "mgr-a" && nextBoot().scopes.join() === "mgr-a", [w.control.pausedScopes(), nextBoot().scopes]);
}
{
  sql(`CREATE TRIGGER fail_save BEFORE UPDATE ON app_meta WHEN NEW.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'save'); END`);
  sql(`CREATE TRIGGER fail_save_i BEFORE INSERT ON app_meta WHEN NEW.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'save'); END`);
  const why = await refusal(() => w.db.insertSession(successor("unsaved")));
  sql("DROP TRIGGER fail_save"); sql("DROP TRIGGER fail_save_i");
  check("pause cannot be saved: the successor is refused, not created unpaused", /save/.test(why) && !w.db.getSession("unsaved") && w.control.pausedScopes().join() === "mgr-a", why);
}

// ── deletes: a lineage pause goes only with its last covered row ──
w.db.insertSession(successor("mgr-a2"));
check("successor: covered and listed, on disk too", w.control.isPaused("mgr-a2") && nextBoot().scopes.join() === "mgr-a2");
w.db.setOrchestration("mgr-a2", { recycledFrom: null });
check("unlink: listed by the older id, still covering both", w.control.pausedScopes().join() === "mgr-a" && w.control.isPaused("mgr-a2") && nextBoot().scopes.join() === "mgr-a");
w.control.dropFromListing("mgr-a");
check("the last listed id is never dropped", w.control.pausedScopes().join() === "mgr-a");
{
  sql("CREATE TRIGGER fail_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'delete'); END");
  const why = await refusal(() => w.db.deleteSession("mgr-a"));
  sql("DROP TRIGGER fail_delete");
  check("failed delete: the pause is unchanged", /delete/.test(why) && w.control.pausedScopes().join() === "mgr-a" && nextBoot().scopes.join() === "mgr-a", why);
}
w.db.deleteSession("mgr-a");
check("one covered row left: the pause stays, listed by it", w.control.pausedScopes().join() === "mgr-a2" && nextBoot().scopes.join() === "mgr-a2", w.control.pausedScopes());
w.db.deleteSession("mgr-a2");
check("no covered row left: the pause is dropped, in memory and on disk", w.control.pausedScopes().length === 0 && w.db.getMeta(KEY) === undefined, w.control.pausedScopes());

for (const [name, remove] of [["deleteAgent", (db) => db.deleteAgent("am-a")], ["deleteProject", (db) => db.deleteProject("p-a")]]) {
  const x = await makeWorld();
  x.control.pause("global");
  x.control.pause("mgr-a");
  remove(x.db);
  check(`${name}: drops the lineage pause and keeps the global one`, x.control.pausedScopes().join() === "global" && !x.db.getMeta(KEY).includes("lineage"), x.db.getMeta(KEY));
  x.db.close();
}

// ── kill-all: stop and bar first, write last, and say so when the write fails ──
{
  const x = await makeWorld();
  const live = await x.worker("a", "live");
  const stop = x.host.stop.bind(x.host);
  let storedAtStop = "never stopped";
  x.host.stop = (id, mode) => { if (id === live.id) storedAtStop = x.db.getMeta(KEY); return stop(id, mode); };
  const flush = x.control.flush.bind(x.control);
  let atWrite;
  x.control.flush = () => { atWrite = { alive: x.host.isAlive(live.id), barred: x.db.isWorkerRetirementActive(live.id) }; return flush(); };
  await x.svc.killAllWorkers();
  check("kill-all: nothing is written before the workers are stopped", storedAtStop === undefined, storedAtStop);
  check("kill-all: the write comes after stop and bar, and lands", atWrite?.alive === false && atWrite.barred === true && /global/.test(x.db.getMeta(KEY) ?? ""), atWrite);
  x.db.close();
}
{
  const x = await makeWorld();
  x.db.db.exec(`CREATE TRIGGER fail_save_i BEFORE INSERT ON app_meta WHEN NEW.key = '${KEY}' BEGIN SELECT RAISE(ABORT, 'save'); END`);
  const incomplete = [];
  await x.svc.killAllWorkers(incomplete);
  check("kill-all: a failed write leaves the pause standing and is reported", x.control.isGloballyPaused() && /saving the pause/.test(incomplete.join()), incomplete);
  x.db.close();
}

w.db.close();
await finishAndExit(exitCode());
