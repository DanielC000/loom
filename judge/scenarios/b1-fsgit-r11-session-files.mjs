// fs-git B1 round 11: the files a live session leaves in the daemon's home: its log across a resume, and the snapshot of its engine transcript at a periodic tick and at a graceful stop.
// The engine is the judge's fake claude; its transcript is read from the sandbox home it writes to. Every read follows a completed stop, a completed start or an observed snapshot file.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

const readOr = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } };
const AFTER_REOPEN = /^\n--- session log reopened \S+ \(resume\) ---\n/;
const SEP = /^--- session log reopened (\S+) \((.+)\) ---$/;
const sepOf = (text) => text.split("\n").map((l) => SEP.exec(l)).filter(Boolean).map((m) => m[2]);
const transcriptOf = (c, row) => path.join(c.daemon.sandboxHome, ".claude", "projects", path.resolve(row.cwd).replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`);
const archiveOf = (c, row) => path.join(c.daemon.loomHome, "archives", row.projectId, `${row.id}.jsonl`);
const stopHard = async (c, id) => {
  c.status("the session is stopped", await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200);
  await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: "the session stopped" });
};
const resume = async (c, id) => {
  c.status("the session is resumed", await c.api.post(`/api/sessions/${id}/resume`, {}), 200);
  await waitFor(async () => { const r = await c.sessionRow(id); return r?.processState === "live" && r.reachedReadyAt; }, { what: "the resumed session ready", timeoutMs: 40000 });
};
const settled = async (p) => { let prev; return waitFor(() => { const now = readOr(p); const same = now !== undefined && now === prev; prev = now; return same ? now : null; }, { what: `${p} unchanged between two reads` }); };
const live = async (c) => {
  const p = await c.project(c.uniq("slog"));
  const s = await c.session((await c.agent(p.id)).id);
  return { s, row: await c.sessionRow(s.id) };
};

export default [
  own("session-log-is-appended-across-a-resume-with-a-reopen-line-naming-fresh-spawn-or-resume", "a session's log file opens with a reopen line naming a fresh spawn, and after a stop and a resume the earlier text is still there followed by a reopen line naming a resume", ["POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const { s } = await live(c);
    const log = path.join(c.daemon.loomHome, "logs", `${s.id}.log`);
    await stopHard(c, s.id);
    const first = await settled(log);
    c.eq("(first run) the log has one reopen line and it names a fresh spawn", sepOf(first), ["fresh spawn"]);
    c.check("(first run) the log holds more than the reopen line", first.trimEnd().split("\n").length > 2, JSON.stringify(first.slice(0, 200)));
    await resume(c, s.id);
    const marker = c.uniq("RESUMED");
    c.status("(resume) the resumed engine is told to print a marker line", await c.api.post(`/api/sessions/${s.id}/input`, { text: `FAKE:FLOOD 0 ${marker}` }), 200);
    const printed = `FLOOD-END-${marker}`;
    await waitFor(() => (readOr(log) ?? "").slice(first.length).includes(printed), { what: "the resumed engine's marker in the log", timeoutMs: 20000 }).catch(() => {});
    await stopHard(c, s.id);
    const second = await settled(log);
    c.eq("(resume) the first run's text is still the start of the log", second.startsWith(first), true);
    const tail = second.slice(first.length);
    c.eq("(resume) a reopen line naming a resume follows it", sepOf(tail), ["resume"]);
    const reopenAt = tail.search(/--- session log reopened \S+ \(resume\) ---/);
    c.check("(resume) the resumed engine's marker line is in the log after the reopen line", tail.indexOf(printed) > reopenAt && reopenAt >= 0, `text after the reopen line ${JSON.stringify(tail.slice(0, 200))}`);
  }),

  S("session-log-is-rotated-to-one-prior-generation-when-it-is-over-the-size-limit-at-reopen", "with a one-byte rotation limit a resume moves the earlier log to <id>.log.1 untouched and starts a new log, and the next resume replaces that file with the log the stop left, keeping one generation", ["POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const { s } = await live(c);
    const log = path.join(c.daemon.loomHome, "logs", `${s.id}.log`);
    await stopHard(c, s.id);
    const first = await settled(log);
    await resume(c, s.id);
    await stopHard(c, s.id);
    const second = await settled(log);
    c.eq("(rotate 1) the first log is now <id>.log.1 byte for byte", readOr(`${log}.1`), first);
    c.eq("(rotate 1) the new log does not carry the first log's text and opens with a resume line", [second.startsWith(first), sepOf(second)], [false, ["resume"]]);
    await resume(c, s.id);
    await stopHard(c, s.id);
    const third = await settled(log);
    c.eq("(rotate 2) <id>.log.1 is now the second log byte for byte, so only one prior generation stays", [readOr(`${log}.1`) === second, readOr(`${log}.1`) === first], [true, false]);
    c.eq("(rotate 2) the newest log opens with a resume line and carries neither earlier log", [sepOf(third), third.includes(second), third.includes(first)], [["resume"], false, false]);
  }, { own: true, env: { LOOM_SESSION_LOG_ROTATE_BYTES: "1" } }),

  S("periodic-snapshot-copies-a-live-session-s-engine-transcript-to-the-archive-and-refreshes-it-when-the-transcript-grows", "with a 5 s snapshot tick a live session's transcript appears in the archive byte for byte while the session is still live, and after the transcript grows the archive follows it", ["daemon boot (periodic transcript snapshot)"], async (c) => {
    const { s, row } = await live(c);
    const src = transcriptOf(c, row);
    const dst = archiveOf(c, row);
    c.eq("(setup) the engine wrote a transcript and the session is live", [fs.existsSync(src), (await c.sessionRow(s.id)).processState], [true, "live"]);
    const found = await waitFor(() => fs.existsSync(dst), { what: "the periodic tick archived the transcript", timeoutMs: 40000 }).then(() => true, () => false);
    c.check("(tick) the archive file appeared while the session was live", found);
    c.eq("(tick) it is the transcript byte for byte", readOr(dst), readOr(src));
    fs.appendFileSync(src, `${JSON.stringify({ type: "user", message: { content: "a later turn the next tick must pick up" } })}\n`);
    const later = (fs.statSync(dst).mtimeMs + 2000) / 1000;
    fs.utimesSync(src, later, later);
    c.check("(setup) the transcript's mtime is set later than the archive's, so no clock tie decides the refresh", fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs, `${fs.statSync(src).mtimeMs} vs ${fs.statSync(dst).mtimeMs}`);
    const grown = readOr(src);
    const followed = await waitFor(() => readOr(dst) === grown, { what: "the archive followed the transcript", timeoutMs: 40000 }).then(() => true, () => false);
    c.check("(growth) the archive caught up with the longer transcript", followed, `${readOr(dst)?.length} vs ${grown.length}`);
  }, { own: true, env: { LOOM_SNAPSHOT_INTERVAL_MS: "5000" } }),

  own("graceful-stop-snapshots-a-live-session-s-engine-transcript-into-the-archive", "a graceful stop of the daemon archives the transcript of a session that was live and not yet archived, byte for byte", ["POST /internal/shutdown"], async (c) => {
    const { row } = await live(c);
    const src = transcriptOf(c, row);
    const dst = archiveOf(c, row);
    const before = readOr(src);
    c.eq("(setup) the engine wrote a transcript, and no archive exists yet", [before !== undefined, fs.existsSync(dst)], [true, false]);
    await c.daemon.stop({ keep: true });
    c.eq("(stop) the transcript is archived byte for byte", readOr(dst), readOr(src));
    await c.daemon.start();
  }),
];
