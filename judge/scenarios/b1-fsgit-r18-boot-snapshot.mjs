// fs-git B1 round 18: a graceful stop that leaves a parked worker's archive alone, and a boot snapshot that meets a resume doc it cannot copy.
// Planted state, not a product route: the judge appends to a parked worker's transcript and sets its mtime, and plants a regular file where a resume doc's archive directory would be created. Every read follows a completed stop or start.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { archived, parkAndWait } from "../lib/park.mjs";
import { idleWorker } from "../lib/idle.mjs";
import { own } from "../lib/runner.mjs";

const readOr = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } };
const names = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return undefined; } };
const ours = (list) => list.filter((n) => n !== ".git" && n !== "README.md");

const transcriptOf = (c, row) => path.join(c.daemon.sandboxHome, ".claude", "projects", path.resolve(row.cwd).replace(/[^a-zA-Z0-9]/g, "-"), `${row.engineSessionId}.jsonl`);
const archiveOf = (c, row) => path.join(c.daemon.loomHome, "archives", row.projectId, `${row.id}.jsonl`);

export default [
  own("graceful-stop-leaves-the-archive-of-a-parked-worker-that-already-exited-as-its-exit-wrote-it", "a worker that was parked (its process exited, its row not archived) keeps the archive its exit wrote when its transcript is appended to and made newer and the daemon is stopped gracefully, while the manager still live at that stop is archived", ["POST /internal/shutdown"], async (c) => {
    const mgr = await c.manager(await c.project(c.uniq("stopparked"), { config: { orchestration: { maxConcurrentWorkers: 4 } } }));
    const w = await idleWorker(c, mgr, "feat(judge): parked worker for the stop");
    await parkAndWait(c, mgr, w);
    const row = await c.sessionRow(w.id);
    c.eq("(setup) the parked worker's row is listed as exited and is not archived, so the stop's walk meets it", [row?.processState, await archived(c, w.id)], ["exited", false]);
    const [src, dst] = [transcriptOf(c, row), archiveOf(c, row)];
    await waitFor(() => fs.existsSync(dst), { what: "the exit archived the parked worker's transcript", timeoutMs: 20000 });
    const atExit = readOr(dst);
    c.eq("(setup) the exit archived the transcript byte for byte", atExit, readOr(src));
    fs.appendFileSync(src, "{\"type\":\"user\",\"judge\":\"written after the worker exited\"}\n");
    const later = new Date(fs.statSync(dst).mtimeMs + 60000);
    fs.utimesSync(src, later, later);
    const mgrRow = await c.sessionRow(mgr.sess.id);
    const [srcM, dstM] = [transcriptOf(c, mgrRow), archiveOf(c, mgrRow)];
    c.eq("(setup) the appended line is read back, the transcript is newer than the archive, the live manager has a transcript and no archive", [readOr(src).endsWith("written after the worker exited\"}\n"), readOr(src).length > atExit.length, fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs, fs.existsSync(srcM), fs.existsSync(dstM)], [true, true, true, true, false]);
    const textM = readOr(srcM);
    await c.daemon.stop({ keep: true });
    c.eq("(stop) the manager that was live is archived byte for byte, so the stop did snapshot", readOr(dstM), textM);
    c.eq("(stop) the parked worker's archive is still the one its exit wrote", readOr(dst), atExit);
    await c.daemon.start();
  }),

  own("boot-resume-doc-snapshot-goes-on-past-a-doc-it-cannot-copy-and-copies-the-docs-after-it", "when a project's resume doc cannot be copied because a regular file stands where its archive directory belongs, the daemon still boots, leaves that doc and file as they were, copies a Lead resume doc of the same project into its own archive and copies the resume doc of a project that sorts after it", ["daemon boot (resume doc snapshot)"], async (c) => {
    const badVault = c.makeRepo();
    const goodVault = c.makeRepo();
    const bad = await c.project(c.uniq("aabadsnap"), { repoPath: c.makeRepo(), vaultPath: badVault });
    const good = await c.project(c.uniq("zzgoodsnap"), { repoPath: c.makeRepo(), vaultPath: goodVault });
    c.check("(setup) the failing project sorts before the other by name, the order the boot visits them in", bad.name < good.name, `${bad.name} vs ${good.name}`);
    const DOC = "# Orchestrator Log\nstate a manager resumes from\n";
    const LEAD = "the Lead doc beside it\n";
    const BLOCK = "a file, not a directory\n";
    fs.writeFileSync(path.join(badVault, "Orchestrator Log.md"), DOC);
    fs.writeFileSync(path.join(badVault, "Orchestrator Log.archive"), BLOCK);
    fs.writeFileSync(path.join(badVault, "PLATFORM-LEAD-RESUME.md"), LEAD);
    fs.writeFileSync(path.join(goodVault, "Orchestrator Log.md"), DOC);
    c.eq("(setup) the failing vault holds the doc, the blocking file and the Lead doc; the other holds the doc and no archive", [names(badVault), names(goodVault)].map(ours), [["Orchestrator Log.archive", "Orchestrator Log.md", "PLATFORM-LEAD-RESUME.md"], ["Orchestrator Log.md"]]);
    await c.daemon.stop({ keep: true });
    await c.daemon.start();
    c.eq("(boot) the doc and the blocking file that could not be copied are as they were", [readOr(path.join(badVault, "Orchestrator Log.md")), readOr(path.join(badVault, "Orchestrator Log.archive"))], [DOC, BLOCK]);
    const leadArchive = path.join(badVault, "PLATFORM-LEAD-RESUME.archive");
    const leadCopies = (names(leadArchive) ?? []).filter((n) => /^auto-.*\.md$/.test(n));
    c.eq("(boot) the Lead doc of the failing project was copied into its own archive, byte for byte", [leadCopies.length, readOr(path.join(leadArchive, leadCopies[0] ?? "none"))], [1, LEAD]);
    const goodCopies = (names(path.join(goodVault, "Orchestrator Log.archive")) ?? []).filter((n) => /^auto-.*\.md$/.test(n));
    c.eq("(boot) the project after it had its doc copied byte for byte", [goodCopies.length, readOr(path.join(goodVault, "Orchestrator Log.archive", goodCopies[0] ?? "none"))], [1, DOC]);
  }),
];
