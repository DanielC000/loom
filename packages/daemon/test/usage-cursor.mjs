import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card bc4c1e59: each piece of transcript usage is booked EXACTLY ONCE. The sampler keeps a durable cursor per
// transcript (usage_cursors); these rows drive every way a second booking or a loss happened, on a temp DB with
// invented transcripts. No claude, no network, no waits.
// Run: 1) build, 2) node test/usage-cursor.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond, detail = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || !detail ? "" : `  (${detail})`}`); if (!cond) failures++; };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lucur-"));
process.env.LOOM_HOME = root;
process.env.LOOM_PORT = "45409";
process.env.USERPROFILE = process.env.HOME = path.join(root, "home");
fs.mkdirSync(path.join(root, "logs"), { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });
delete process.env.CLAUDE_CONFIG_DIR; // @decision a92a0913

const { Db } = await import("../dist/db.js");
const { UsageSampler } = await import("../dist/sessions/usage-sampler.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { IncrementalRunUsageReader } = await import("../dist/sessions/context.js");

const DAY = 86_400_000;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const warnings = [];
const realWarn = console.warn;
console.warn = (...a) => { warnings.push(a.join(" ")); };
const shrinkLogs = () => warnings.filter((w) => w.includes("shrank")).length;

const dbs = [];
let n = 0;
function world() {
  const k = ++n;
  const file0 = path.join(root, `d${k}.db`);
  const db = new Db(file0);
  dbs.push(db);
  const cwd = path.join(root, `r${k}`);
  const project = (id) => {
    db.insertProject({ id, name: id, repoPath: cwd, vaultPath: cwd, config: {}, createdAt: iso(), archivedAt: null });
    db.insertAgent({ id: `a-${id}`, projectId: id, name: id, startupPrompt: "x", position: 0, profileId: null, endpoint: true, ioSchema: null });
  };
  project("p");
  const sampler = () => new UsageSampler({ db, intervalMs: 3_600_000, retentionDays: 90 });
  const session = (id, eng, extra = {}) => db.insertSession({ id, projectId: "p", agentId: `a-${extra.projectId ?? "p"}`, engineSessionId: eng, cwd, title: null,
    processState: "live", resumability: "resumable", busy: false, createdAt: iso(-1000), lastActivity: iso(), lastError: null, role: "worker", ...extra });
  /** `ts: null` writes a line without a time. */
  const line = (id, tok, ts = iso()) => JSON.stringify({ type: "assistant", ...(ts === null ? {} : { timestamp: ts }),
    message: { id, model: "claude-opus-4-8", usage: { input_tokens: tok } } }) + "\n";
  const file = (eng) => { const f = engineTranscriptPath(cwd, eng); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
  const add = (eng, ...lines) => fs.appendFileSync(file(eng), lines.join(""));
  const write = (eng, ...lines) => fs.writeFileSync(file(eng), lines.join(""));
  const raw = (fn) => { const c = new Database(file0); try { return fn(c); } finally { c.close(); } };
  const booked = () => db.aggregateSessionUsage({ sinceIso: iso(-1000 * DAY), projectId: "p" }).totals.inputTokens;
  const bookedTo = (sid) => raw((c) => c.prepare("SELECT COALESCE(SUM(input_tokens),0) AS t FROM session_usage_samples WHERE session_id = ?").get(sid).t);
  /** The cursor rows, or null when the table does not exist. */
  const cursors = () => raw((c) => { try { return c.prepare("SELECT * FROM usage_cursors ORDER BY engine_session_id").all(); } catch { return null; } });
  const sql = (s) => raw((c) => { try { c.exec(s); return true; } catch { return false; } });
  /** A row as an older daemon stored it: samples, no cursor. */
  const sample = (sid, tok, ts = iso()) => db.insertUsageSample({ id: `${sid}-${++n}`, sessionId: sid, projectId: "p", agentId: "a-p", model: null, ts,
    inputTokens: tok, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0 });
  const upgraded = () => db.setMeta("usage_backfill_done", iso()); // an install that has run before
  const exit = async (s, id) => { await s.onSessionExit(db.getSession(id)); db.setProcessState(id, "exited"); };
  const resume = (id) => db.setProcessState(id, "live");
  return { db, cwd, project, sampler, session, line, file, add, write, booked, bookedTo, cursors, sql, sample, upgraded, exit, resume };
}
const eq = (label, got, want) => check(label, got === want, `got ${got}, want ${want}`);

try {
  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21));
    await s.tick(); await w.exit(s, "s"); w.resume("s"); await s.tick();
    eq("A exit then resume in one process books once", w.booked(), 21);
    await w.exit(s, "s"); w.resume("s"); await s.tick();
    eq("B a second resume books once", w.booked(), 21); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21));
    await s.tick(); await w.sampler().tick();
    eq("C plain daemon restart books once", w.booked(), 21); }

  { const w = world(), s = w.sampler(); w.session("s", "e1"); w.add("e1", w.line("m1", 100)); await s.tick();
    w.db.setEngineSessionId("s", "e2"); w.add("e2", w.line("n1", 30, iso(5))); await s.tick();
    w.add("e2", w.line("n2", 40, iso(10))); await w.sampler().tick();
    eq("D restart after the transcript id rotated loses nothing", w.booked(), 170);
    w.db.setEngineSessionId("s", "e1"); await s.tick();
    eq("E back to an earlier transcript id books nothing again", w.booked(), 170);
    w.add("e1", w.line("m2", 7, iso(20))); await s.tick();
    eq("E2 the earlier transcript's NEW lines still count (its own bound did not move)", w.booked(), 177); }

  { const w = world(), s = w.sampler(); const old = w.line("m1", 100, iso(-DAY));
    w.session("src", "e1", { createdAt: iso(-2 * DAY) }); w.add("e1", old); await s.tick(); w.db.setProcessState("src", "exited");
    w.session("fork", "e2"); w.add("e2", old, w.line("m2", 7)); await s.tick();
    eq("F a fork's copied history (older than its row) is not booked again", w.booked(), 107); }

  // The line times lie in the PAST (after the row's creation): the sampler's bound is never later than the read, so
  // with times still to come a quick read would count the line AT the last counted time.
  { const w = world(), s = w.sampler(); w.session("s", "e1"); const t = Date.now() - 500;
    const at = (ms) => new Date(t + ms).toISOString();
    // One message written as two lines, the second later: both are copied.
    const hist = [w.line("m1", 100, at(1)), w.line("m2", 50, at(2)), w.line("m2", 50, at(3))];
    w.add("e1", ...hist); await s.tick();
    w.db.setEngineSessionId("s", "e2"); w.add("e2", ...hist, w.line("n1", 9, at(3)), w.line("n2", 30, at(4))); await s.tick();
    eq("L a rotated file that starts with a copy of the history books only what is new (a line AT the last counted time loses)", w.booked(), 180);
    w.db.setEngineSessionId("s", "e3"); w.add("e3", w.line("u1", 5, null)); await s.tick();
    eq("O a line without a time counts in a rotated file", w.booked(), 185); }

  // One message written as two lines, one each side of the row's creation: the later one goes with the first.
  { const w = world(), s = w.sampler(); w.session("s", "e");
    w.add("e", w.line("m0", 40, iso(-DAY)), w.line("m0", 40), w.line("m1", 7)); await s.tick();
    eq("F2 a message that began before the bound is not counted by its later line", w.booked(), 7); }

  // The reader under a bound: another bound on the same file, then the file rewritten shorter.
  { const w = world(), reader = new IncrementalRunUsageReader();
    const cut = Date.now();
    const old = w.line("m0", 40, iso(-DAY));
    w.add("e", old, w.line("m1", 7, iso(1000)), w.line("m2", 5, iso(1000)));
    eq("Y0 the reader counts everything without a bound", (await reader.read("s", w.cwd, "e"))?.inputTokens, 52);
    eq("Y the reader re-reads when the bound changes", (await reader.read("s", w.cwd, "e", cut))?.inputTokens, 12);
    w.write("e", old, w.line("m1", 7, iso(1000)));
    eq("Y2 the bound still holds after the file shrank", (await reader.read("s", w.cwd, "e", cut))?.inputTokens, 7); }

  { const w = world(), s = w.sampler(); w.session("s", "e", { createdAt: iso(-200 * DAY), lastActivity: iso(-100 * DAY) });
    w.add("e", w.line("m1", 500, iso(-100 * DAY))); w.sample("s", 500, iso(-100 * DAY)); w.upgraded();
    await s.tick(); await w.sampler().tick();
    eq("G pruned history is not booked again after a restart", w.booked(), 0);
    w.add("e", w.line("m2", 8)); await w.sampler().tick();
    eq("S an old row's NEW usage still counts after the upgrade", w.booked(), 8); }

  // The owner's usual case: retention removed an old row's history BEFORE the upgrade, so its stored sum is short.
  { const w = world(), s = w.sampler(); w.session("part", "e1", { createdAt: iso(-200 * DAY) }); w.session("none", "e2", { createdAt: iso(-200 * DAY) });
    w.add("e1", w.line("m1", 500, iso(-150 * DAY)), w.line("m2", 100, iso(-DAY))); w.sample("part", 100, iso(-DAY));
    w.add("e2", w.line("n1", 300, iso(-150 * DAY))); w.upgraded();
    s.start(); s.stop(); // the boot: no tick, no exit
    eq("B1 the upgrade runs at boot, before any tick or exit", w.cursors()?.length, 2);
    // Resumed long after the upgrade: what is new since then counts at the very first read.
    w.add("e1", w.line("m3", 70)); await s.tick();
    eq("G2 an old row books nothing stamped before the upgrade, and exactly what is new after it", w.booked(), 170); }

  // An old row whose samples are all pruned rotates to a copy of its history before its first read.
  { const w = world(), s = w.sampler(); w.session("s", "e1", { createdAt: iso(-200 * DAY) });
    const hist = w.line("m1", 500, iso(-150 * DAY)); w.add("e1", hist); w.upgraded();
    s.start(); s.stop();
    w.db.setEngineSessionId("s", "e2"); w.add("e2", hist, w.line("n1", 3, iso(1000))); await s.tick();
    eq("T2 an old row that rotates to a copy before its first read books only what is new", w.booked(), 3); }

  // The first thing to reach the sampler after the upgrade can be an exit.
  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21)); w.sample("s", 21); w.upgraded();
    await s.onSessionExit(w.db.getSession("s"));
    eq("X1 an exit that comes first seeds before it books", w.booked(), 21); }

  // Another session's newer line is no bound for this one.
  { const w = world(), s = w.sampler(); w.session("a", "ea"); w.add("ea", w.line("m1", 10)); await s.tick();
    w.session("b", "eb"); w.add("eb", w.line("n1", 4, iso(-500))); await s.tick();
    eq("X2 the last-line lookup is limited to the row's own transcripts", w.booked(), 14); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21)); await s.tick();
    w.db.clearUsageSamples(); s.backfillOnce();
    eq("X3 clearing the samples clears the cursors, so a rebuild books again", w.booked(), 21); }

  // A line stamped a year ahead (the clock was wrong), then a rotation.
  { const w = world(), s = w.sampler(); w.session("s", "e1"); w.add("e1", w.line("m1", 100, iso(365 * DAY))); await s.tick();
    w.db.setEngineSessionId("s", "e2"); w.add("e2", w.line("n1", 100, iso(5000))); await s.tick();
    eq("X4 a line stamped in the future does not shut out the next transcript", w.booked(), 200); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.write("e", w.line("m1", 100), w.line("m2", 50)); await s.tick();
    const before = shrinkLogs();
    w.write("e", w.line("m1", 100)); await s.tick(); await s.tick();
    eq("H a truncated transcript books nothing", w.booked(), 150);
    eq("H the shrink is logged once", shrinkLogs() - before, 1);
    w.add("e", w.line("m3", 4)); await s.tick();
    eq("W after a shrink only the new usage counts", w.booked(), 154); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21)); await s.tick();
    const f = w.file("e"), away = `${f}.away`; const before = shrinkLogs(); const cur = JSON.stringify(w.cursors());
    fs.renameSync(f, away); await s.tick(); await w.exit(s, "s");
    check("Q a missing transcript moves no cursor and is no shrink", JSON.stringify(w.cursors()) === cur && shrinkLogs() === before);
    fs.renameSync(away, f); w.resume("s"); await s.tick();
    eq("I unreadable at exit, readable after resume: booked once", w.booked(), 21); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21));
    await Promise.all([s.tick(), s.tick(), s.onSessionExit(w.db.getSession("s"))]);
    eq("J two ticks and an exit at once book once", w.booked(), 21); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21)); await s.tick();
    await w.exit(s, "s"); w.add("e", w.line("m2", 9)); w.resume("s"); await w.sampler().tick();
    eq("K exit, tail appended, restart, resume: the tail counts once", w.booked(), 30); }

  // Two rows naming one transcript.
  { const w = world(), s = w.sampler(); w.session("a", "e1"); w.add("e1", w.line("m1", 100)); await s.tick();
    w.db.setEngineSessionId("a", "e2"); w.add("e2", w.line("n1", 30, iso(5))); await s.tick();
    w.session("b", "e1"); w.add("e1", w.line("m2", 6, iso(10))); await s.tick();
    eq("P a transcript another row moved to: history booked once", w.booked(), 136);
    eq("P its history stays with the row that booked it", w.bookedTo("a"), 130);
    eq("P its growth goes to the row that holds it now", w.bookedTo("b"), 6); }

  { const w = world(), s = w.sampler(); w.session("a", "same"); w.session("b", "same"); w.add("same", w.line("m1", 100)); await s.tick();
    eq("P2 two rows holding one id (legacy data) book it once", w.booked(), 100);
    w.add("same", w.line("m2", 50)); await w.exit(s, "b");
    const f = w.file("same"), away = `${f}.away`; fs.renameSync(f, away); await s.tick(); // row a's reader holds an OLDER total
    fs.renameSync(away, f); await s.tick();
    eq("P3 a row's remembered older total is no shrink while the file is missing", w.booked(), 150); }

  // The upgrade: samples an older daemon wrote, no cursors.
  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21)); w.sample("s", 42); w.upgraded();
    const before = shrinkLogs(); await s.tick();
    eq("R an already double-booked row books nothing more", w.booked(), 42);
    eq("R lowering an upgrade seed is not logged as a shrink", shrinkLogs() - before, 0);
    w.add("e", w.line("m2", 9)); await s.tick();
    eq("R2 and its new usage counts", w.booked(), 51); }

  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21), w.line("m2", 9)); w.sample("s", 21); w.upgraded();
    await s.tick();
    eq("R3 an exact row books only the unsampled rest", w.booked(), 30); }

  { const w = world(), s = w.sampler(); w.session("s", "e2"); w.add("e2", w.line("n1", 70)); w.sample("s", 130); w.upgraded();
    await s.tick(); w.add("e2", w.line("n2", 5)); await s.tick();
    eq("R4 a row rotated before the upgrade books nothing old, then only new usage", w.booked(), 135); }

  { const w = world(), s = w.sampler(); w.session("s", "e1", { createdAt: iso(-DAY) });
    const hist = w.line("m1", 100, iso(-3600_000)); w.add("e1", hist); w.sample("s", 100, iso(-1800_000)); w.upgraded();
    await s.onSessionExit({ ...w.db.getSession("s"), engineSessionId: null }); // the seeding, before any read
    w.db.setEngineSessionId("s", "e2"); w.add("e2", hist, w.line("n1", 4)); await s.tick();
    eq("T an upgraded row that rotates to a copy before its first read does not book the copy", w.booked(), 104); }

  { const w = world(), s = w.sampler(); w.session("s", "e", { createdAt: iso(-200 * DAY) }); w.add("e", w.line("m1", 12, iso(-199 * DAY)));
    s.backfillOnce();
    eq("S2 before the first backfill an old row is booked from its transcript, not adopted", w.bookedTo("s"), 12); }

  // Atomicity and the once-only upgrade.
  { const w = world(), s = w.sampler(); w.session("s", "e"); w.add("e", w.line("m1", 21));
    const armed = w.sql("CREATE TRIGGER t BEFORE INSERT ON usage_cursors BEGIN SELECT RAISE(ABORT, 'no'); END");
    await s.tick();
    check("V a failed cursor write leaves no sample row", armed && w.booked() === 0, `armed=${armed} booked=${w.booked()}`);
    w.sql("DROP TRIGGER t"); await s.tick();
    eq("V the next tick books it", w.booked(), 21); }

  { const w = world(), s = w.sampler(); w.session("a", "ea"); w.session("b", "eb"); w.add("ea", w.line("m1", 10)); w.add("eb", w.line("n1", 20));
    w.sample("a", 10); w.sample("b", 20); w.upgraded();
    const armed = w.sql("CREATE TRIGGER t BEFORE INSERT ON usage_cursors WHEN NEW.engine_session_id = 'eb' BEGIN SELECT RAISE(ABORT, 'no'); END");
    await s.tick().catch(() => {});
    check("U an upgrade that fails half way stores nothing and books nothing", armed && w.cursors()?.length === 0 && w.booked() === 30,
      `armed=${armed} cursors=${w.cursors()?.length} booked=${w.booked()}`);
    w.sql("DROP TRIGGER t"); await s.tick();
    eq("U the retry completes it", w.booked(), 30);
    w.session("late", "el"); w.add("el", w.line("l1", 3)); w.sample("late", 1); await w.sampler().tick();
    eq("U2 the upgrade ran once: a later sample row seeds nothing", w.booked(), 34); }

  { const w = world(), s = w.sampler(); w.session("a", "ea"); w.session("b", "eb"); w.add("ea", w.line("m1", 10)); w.add("eb", w.line("n1", 20));
    w.sql("CREATE TRIGGER t BEFORE INSERT ON usage_cursors WHEN NEW.engine_session_id = 'eb' BEGIN SELECT RAISE(ABORT, 'no'); END");
    try { s.backfillOnce(); } catch { /* the injected failure */ }
    w.sql("DROP TRIGGER t"); w.sampler().backfillOnce();
    eq("Z a backfill retried after failing half way books once", w.booked(), 30); }

  { const w = world(), s = w.sampler(); w.project("q"); w.session("s", "e"); w.session("o", "eo", { projectId: "q" });
    w.add("e", w.line("m1", 10)); w.add("eo", w.line("n1", 20)); await s.tick();
    // A transcript first booked by a row of q, then held by a row of p.
    w.session("first", "shared", { projectId: "q" }); w.add("shared", w.line("s1", 6)); await s.tick();
    w.db.setEngineSessionId("first", "gone"); w.session("kept", "shared");
    w.db.deleteProject("q");
    check("X deleting a project removes its cursors and no other", JSON.stringify(w.cursors()?.map((c) => c.engine_session_id)) === '["e","shared"]',
      JSON.stringify(w.cursors()?.map((c) => c.engine_session_id))); }
} finally {
  console.warn = realWarn;
  for (const db of dbs) db.close();
  cleanupPathSync(root);
}

console.log(failures === 0 ? "\nALL PASS — usage is booked exactly once" : `\n${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
