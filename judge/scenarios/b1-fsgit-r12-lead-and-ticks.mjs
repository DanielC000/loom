// fs-git B1 round 12: the Platform Lead resume docs the boot snapshot also copies, the periodic snapshot tick that leaves a current archive alone, and the crash-recovery wording a clean-stop marker changes.
// Planted state, not a product route: the judge plants the Lead resume docs into a project's vault, a sentinel into an archive, and (for the wording) a clean-stop marker into a killed daemon's home. Every read follows a completed start or an observed archive.
import fs from "node:fs";
import path from "node:path";
import { setCfg } from "../lib/fsgit.mjs";
import { waitFor } from "../lib/client.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S, own } from "../lib/runner.mjs";

const readOr = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } };
const names = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return []; } };
const transcriptOf = (c, row) => path.join(c.daemon.sandboxHome, ".claude", "projects", path.resolve(row.cwd).replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`);
const archiveOf = (c, row) => path.join(c.daemon.loomHome, "archives", row.projectId, `${row.id}.jsonl`);
const liveIn = async (c, p) => {
  const s = await c.session((await c.agent(p.id)).id);
  return { s, row: await c.sessionRow(s.id) };
};

export default [
  own("resume-doc-boot-snapshot-also-copies-every-platform-lead-resume-doc-in-the-project-vault-and-nothing-that-only-resembles-one", "at boot a vault holding PLATFORM-LEAD-RESUME.md and a per-lineage PLATFORM-LEAD-RESUME-<id>.md gets each copied byte for byte under its own <stem>.archive; a name that only contains the pattern gets none; a configured doc name equal to a Lead doc is copied once", ["daemon boot (resume doc snapshot)", "PATCH /api/projects/:id/config"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("leadsnap"), { repoPath: c.makeRepo(), vaultPath: vault });
    const same = c.makeRepo();
    const q = await c.project(c.uniq("leadsame"), { repoPath: c.makeRepo(), vaultPath: same });
    c.eq("(setup) a configured doc name equal to the Lead doc is accepted", (await setCfg(c, q, { resumeDocFilename: "PLATFORM-LEAD-RESUME.md" })).status, 200);
    const docs = {
      "PLATFORM-LEAD-RESUME.md": "the base Lead doc\n",
      "PLATFORM-LEAD-RESUME-lin1.md": "a lineage Lead doc\n",
      "NOT-PLATFORM-LEAD-RESUME.md": "a name that only contains the pattern\n",
      "PLATFORM-LEAD-RESUME.txt": "right stem, wrong extension\n",
    };
    for (const [n, t] of Object.entries(docs)) fs.writeFileSync(path.join(vault, n), t);
    fs.writeFileSync(path.join(same, "PLATFORM-LEAD-RESUME.md"), "the doc a project names itself\n");
    c.eq("(setup) no archive folder exists yet", [vault, same].map((v) => names(v).filter((n) => n.endsWith(".archive"))), [[], []]);
    await c.daemon.stop({ keep: true });
    await c.daemon.start();
    const autos = (dir) => names(dir).filter((n) => n.startsWith("auto-"));
    const copyOf = (stem, root = vault) => { const a = autos(path.join(root, `${stem}.archive`)); return [a.length, a.length ? readOr(path.join(root, `${stem}.archive`, a[0])) : undefined]; };
    c.eq("(base) the base Lead doc has one copy of it", copyOf("PLATFORM-LEAD-RESUME"), [1, docs["PLATFORM-LEAD-RESUME.md"]]);
    c.eq("(lineage) the lineage Lead doc has one copy of it under its own archive folder", copyOf("PLATFORM-LEAD-RESUME-lin1"), [1, docs["PLATFORM-LEAD-RESUME-lin1.md"]]);
    c.eq("(resembling) the look-alike names got no archive folder", names(vault).filter((n) => n.endsWith(".archive")), ["PLATFORM-LEAD-RESUME-lin1.archive", "PLATFORM-LEAD-RESUME.archive"]);
    c.eq("(same name) a project whose configured doc is the Lead doc has exactly one copy of it", copyOf("PLATFORM-LEAD-RESUME", same), [1, "the doc a project names itself\n"]);
    c.eq("(untouched) the docs themselves are as planted", Object.keys(docs).map((n) => readOr(path.join(vault, n))), Object.values(docs));
  }),

  S("periodic-snapshot-tick-leaves-an-archive-that-is-already-current-alone", "with a 5 s snapshot tick, an archive whose mtime is newer than its transcript's keeps a planted sentinel across a full tick that began after it was planted", ["daemon boot (periodic transcript snapshot)"], async (c) => {
    const p = await c.project(c.uniq("tickcur"));
    const { row } = await liveIn(c, p);
    const src = transcriptOf(c, row);
    const dst = archiveOf(c, row);
    await waitFor(() => fs.existsSync(dst), { what: "the first tick archived the transcript", timeoutMs: 40000 });
    const SENTINEL = "a sentinel the tick must not overwrite\n";
    fs.writeFileSync(dst, SENTINEL);
    const future = (fs.statSync(src).mtimeMs + 60000) / 1000;
    fs.utimesSync(dst, future, future);
    c.eq("(setup) the sentinel stands, and its mtime is later than the transcript's", [readOr(dst), fs.statSync(dst).mtimeMs > fs.statSync(src).mtimeMs], [SENTINEL, true]);
    const other = await liveIn(c, p);
    const otherDst = archiveOf(c, other.row);
    const otherSrc = transcriptOf(c, other.row);
    await waitFor(() => readOr(otherDst) !== undefined && readOr(otherDst) === readOr(otherSrc), { what: "a tick after the sentinel finished archiving the second session", timeoutMs: 40000 });
    fs.rmSync(otherDst);
    await waitFor(() => fs.existsSync(otherDst), { what: "a tick after the second archive was removed archived the second session again", timeoutMs: 40000 });
    c.eq("(anchor) that later tick archived the second transcript byte for byte", readOr(otherDst), readOr(otherSrc));
    c.eq("(no-op) the same tick left the current archive as it was", readOr(dst), SENTINEL);
  }, { own: true, env: { LOOM_SNAPSHOT_INTERVAL_MS: "5000" } }),

  own("graceful-stop-snapshots-every-live-session-with-a-transcript-and-skips-one-whose-transcript-is-gone", "a graceful stop of the daemon archives the transcripts of two live sessions byte for byte, and a third live session whose transcript the judge deleted gets no archive and does not stop the other two", ["POST /internal/shutdown"], async (c) => {
    const p = await c.project(c.uniq("stopmany"));
    const a = await liveIn(c, p);
    const b = await liveIn(c, p);
    const gone = await liveIn(c, p);
    const [srcA, srcB] = [a, b].map((x) => transcriptOf(c, x.row));
    fs.rmSync(transcriptOf(c, gone.row));
    c.eq("(setup) two transcripts exist, the third is gone, and no archive exists yet", [fs.existsSync(srcA), fs.existsSync(srcB), fs.existsSync(transcriptOf(c, gone.row)), [a, b, gone].map((x) => fs.existsSync(archiveOf(c, x.row)))], [true, true, false, [false, false, false]]);
    const [textA, textB] = [readOr(srcA), readOr(srcB)];
    await c.daemon.stop({ keep: true });
    c.eq("(stop) both transcripts that existed are archived byte for byte", [readOr(archiveOf(c, a.row)), readOr(archiveOf(c, b.row))], [textA, textB]);
    c.eq("(stop) the session whose transcript was gone has no archive", fs.existsSync(archiveOf(c, gone.row)), false);
    await c.daemon.start();
  }),

  own("graceful-stop-that-cannot-write-its-shutdown-marker-still-exits-cleanly-leaves-no-crash-log-and-archives-the-live-transcript", "with a directory standing where last-shutdown.json would be written, a graceful stop still exits with code 0, writes no crash.log, archives a live session's transcript after the failed marker write, and the next boot comes up and leaves that directory alone", ["POST /internal/shutdown", "daemon boot (last-shutdown.json)"], async (c) => {
    const { row } = await liveIn(c, await c.project(c.uniq("nomarker")));
    const marker = path.join(c.daemon.loomHome, "last-shutdown.json");
    const crashLog = path.join(c.daemon.loomHome, "crash.log");
    fs.mkdirSync(marker);
    const text = readOr(transcriptOf(c, row));
    c.eq("(setup) a directory stands in the marker's place, no crash.log exists and the live session has a transcript and no archive", [fs.statSync(marker).isDirectory(), fs.existsSync(crashLog), text !== undefined, fs.existsSync(archiveOf(c, row))], [true, false, true, false]);
    await c.daemon.stop({ keep: true });
    c.eq("(stop) the daemon exited with code 0 on its own, not by a signal", c.daemon.exited, { code: 0, sig: null });
    c.eq("(stop) it wrote no crash.log and the marker's place is still the directory", [fs.existsSync(crashLog), fs.statSync(marker).isDirectory()], [false, true]);
    c.eq("(stop) the teardown went on after the failed write: the live transcript is archived byte for byte", readOr(archiveOf(c, row)), text);
    await c.daemon.start();
    c.eq("(boot) the next boot came up and left the directory where it was", fs.statSync(marker).isDirectory(), true);
    fs.rmdirSync(marker);
  }),

  own("crash-recovery-says-daemon-restarted-and-never-crash-recovered-when-a-clean-stop-marker-is-present", "after a hard kill of a daemon with a manager and an in-flight worker, the manager's resume note names a crash; after a hard kill whose home also holds a valid stop marker, it names a restart and no crash", ["daemon boot (last-shutdown.json)", "boot reconcile of crash-orphaned workers"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const TAG_CRASH = "[loom:crash-recovered]";
    const TAG_RESTART = "[loom:daemon-restarted]";
    const noteCount = (tag) => notesOf(c.promptsOf(mgr.sess.id), tag).length;
    const live = () => waitFor(async () => (await c.sessionRow(w.id))?.processState === "live", { what: "the worker live again", timeoutMs: 60000 });
    const marker = path.join(c.daemon.loomHome, "last-shutdown.json");
    const before = [noteCount(TAG_CRASH), noteCount(TAG_RESTART)];
    c.eq("(setup) the manager has been told nothing about a crash or a restart yet", before, [0, 0]);
    await c.daemon.killEditStart(() => {});
    await live();
    await waitFor(() => noteCount(TAG_CRASH) + noteCount(TAG_RESTART) >= 1, { what: "a resume note of either wording reaching the manager", timeoutMs: 60000 });
    c.eq("(kill, no marker) the manager was told of a crash and of no restart", [noteCount(TAG_CRASH), noteCount(TAG_RESTART)], [1, 0]);
    await c.daemon.killEditStart(() => fs.writeFileSync(marker, JSON.stringify({ reason: "signal", detail: "SIGTERM", signal: "SIGTERM", at: new Date().toISOString(), pid: 1 })));
    await live();
    await waitFor(() => noteCount(TAG_CRASH) + noteCount(TAG_RESTART) >= 2, { what: "a second resume note of either wording reaching the manager", timeoutMs: 60000 });
    c.eq("(kill, marker) the manager was told of a restart, and no second crash note came", [noteCount(TAG_CRASH), noteCount(TAG_RESTART)], [1, 1]);
    c.eq("(consumed) the boot deleted the marker it used", fs.existsSync(marker), false);
  }),
];
