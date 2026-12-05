// fs-git B1 round 11: the files the daemon writes into its home and into a project's vault around a stop and a boot: the last-shutdown marker and the boot snapshot of every resume doc.
// Planted state, not a product route: the judge plants files into the stopped daemon's home or vault (the marker contents, the snapshot directory) and reads what the next boot leaves behind. Every read follows a completed stop or a completed start.
import fs from "node:fs";
import path from "node:path";
import { setCfg } from "../lib/fsgit.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return undefined; } };
const readOr = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } };
const names = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return undefined; } };

export default [
  own("shutdown-marker-records-an-intentional-stop-with-its-reason-and-pid-and-the-next-boot-consumes-any-marker-valid-or-not", "a graceful stop through POST /internal/shutdown leaves last-shutdown.json with the intentional kind, that route as its detail, no signal and the daemon's pid; the next boot deletes it, and deletes a corrupt, an unknown-kind and a signal-kind one too; no marker is left after the restart boot that follows a hard kill; on a host with signals a SIGTERM leaves a signal-kind record", ["POST /internal/shutdown", "daemon boot (last-shutdown.json)"], async (c) => {
    const file = path.join(c.daemon.loomHome, "last-shutdown.json");
    const pid = c.daemon.child.pid;
    c.eq("(setup) a daemon that is running has no marker", fs.existsSync(file), false);
    const t0 = Date.now();
    await c.daemon.stop({ keep: true });
    const t1 = Date.now();
    const rec = readJson(file);
    c.eq("(stop) the marker holds exactly the five fields", Object.keys(rec ?? {}).sort(), ["at", "detail", "pid", "reason", "signal"]);
    c.eq("(stop) it names an intentional stop through the shutdown route, no signal, and the daemon's pid", [rec?.reason, rec?.detail, rec?.signal, rec?.pid], ["intentional", "POST /internal/shutdown", null, pid]);
    const at = Date.parse(rec?.at);
    c.check("(stop) its time is an ISO stamp taken during the stop", at >= t0 - 1000 && at <= t1 + 1000, `${rec?.at} not within ${new Date(t0).toISOString()}..${new Date(t1).toISOString()}`);
    await c.daemon.start();
    c.eq("(boot) the next boot deleted the marker", fs.existsSync(file), false);
    const planted = [
      ["a corrupt record", "{not json"],
      ["a record of an unknown kind", JSON.stringify({ reason: "bogus", detail: "x", signal: null, at: "", pid: 1 })],
      ["a signal-kind record", JSON.stringify({ reason: "signal", detail: "SIGTERM", signal: "SIGTERM", at: new Date().toISOString(), pid: 1 })],
    ];
    for (const [what, content] of planted) {
      await c.daemon.stop({ keep: true });
      fs.writeFileSync(file, content);
      c.eq(`(setup) ${what} stands in place of the stop's own record`, fs.readFileSync(file, "utf8"), content);
      await c.daemon.start();
      c.eq(`(boot) the boot over ${what} deleted it`, fs.existsSync(file), false);
    }
    let afterKill;
    await c.daemon.killEditStart(() => { afterKill = fs.existsSync(file); });
    c.eq("(kill) the hard kill itself left no marker behind", afterKill, false);
    c.eq("(kill) after the restart boot following a hard kill, no marker is left", fs.existsSync(file), false);
    if (process.platform === "win32") c.skip("(signal) a SIGTERM leaves a signal-kind record naming the signal", "Windows has no signal delivery to a node child that runs its handlers");
    else {
      const gone = c.daemon.child;
      gone.kill("SIGTERM");
      await waitFor(() => c.daemon.exited, { what: "the daemon exited after SIGTERM", timeoutMs: 20000 });
      const sig = readJson(file);
      c.eq("(signal) a SIGTERM left a signal-kind record naming the signal and the pid", [sig?.reason, sig?.detail, sig?.signal, sig?.pid], ["signal", "SIGTERM", "SIGTERM", gone.pid]);
      await c.daemon.start();
      c.eq("(signal) the next boot deleted it", fs.existsSync(file), false);
    }
  }),

  own("resume-doc-boot-snapshot-copies-each-non-empty-doc-beside-it-keeps-the-twenty-newest-auto-copies-and-leaves-rotation-archives-and-the-doc-alone", "at boot every project's non-empty resume doc, under its configured name, is copied byte for byte to <name>.archive/auto-<ISO>.md; a missing or empty doc is skipped without creating an archive; of the auto copies only the twenty newest stay and a rotation archive in the same folder is never touched; the doc itself is untouched, and a copy survives the doc being emptied", ["daemon boot (resume doc snapshot)", "PATCH /api/projects/:id/config"], async (c) => {
    const make = async (label, config) => {
      const vault = c.makeRepo();
      const p = await c.project(c.uniq(label), { repoPath: c.makeRepo(), vaultPath: vault });
      if (config) c.eq(`(setup) ${label} config is accepted`, (await setCfg(c, p, config)).status, 200);
      return vault;
    };
    const DOC = "# Orchestrator Log\nthe state a manager resumes from\n";
    const CUSTOM = "# Custom Log\nunder an override name\n";
    const vDefault = await make("rdsnap");
    const vEmpty = await make("rdempty");
    const vMissing = await make("rdmissing");
    const vCustom = await make("rdcustom", { resumeDocFilename: "Custom Log.md" });
    fs.writeFileSync(path.join(vDefault, "Orchestrator Log.md"), DOC);
    fs.writeFileSync(path.join(vEmpty, "Orchestrator Log.md"), "");
    fs.writeFileSync(path.join(vCustom, "Custom Log.md"), CUSTOM);
    fs.writeFileSync(path.join(vCustom, "Orchestrator Log.md"), "the default name beside an override\n");
    const archive = path.join(vDefault, "Orchestrator Log.archive");
    fs.mkdirSync(archive);
    const old = ["_", "a"].flatMap((ch) => Array.from({ length: 15 }, (_, i) => `auto-2000-${ch}${String(i).padStart(2, "0")}.md`));
    const byCode = [...old].sort();
    for (const f of [...byCode].reverse()) fs.writeFileSync(path.join(archive, f), `old copy ${f}\n`);
    const raw = fs.readdirSync(archive).filter((n) => n.startsWith("auto-"));
    const listedApart = raw.slice(0, 11).join() !== byCode.slice(0, 11).join();
    if (listedApart || process.platform === "win32") c.check("(setup) the planted copies' directory order puts different names first than their code-unit order does", listedApart, `listing began ${raw.slice(0, 3)}`);
    else c.skip("(setup) the planted copies' directory order differs from their code-unit order", `this host's readdir lists the names sorted (libuv sorts a POSIX listing), so a prune without its own sort cannot be told apart here; listing began ${raw.slice(0, 3)}`);
    fs.writeFileSync(path.join(archive, "2000-rotation.md"), "a rotation archive an agent wrote\n");
    await c.daemon.stop({ keep: true });
    await c.daemon.start();
    const autos = (dir) => (names(dir) ?? []).filter((n) => n.startsWith("auto-"));
    const left = autos(archive);
    const fresh = left.filter((n) => !old.includes(n));
    c.eq("(retain) twenty stay: the boot's own and the nineteen planted copies that sort last by code unit", [left.length, left.filter((n) => old.includes(n)), fresh.length], [20, byCode.slice(11), 1]);
    c.eq("(retain) the rotation archive in the same folder is untouched", readOr(path.join(archive, "2000-rotation.md")), "a rotation archive an agent wrote\n");
    c.eq("(copy) the boot's own copy is the doc byte for byte", fresh.length ? readOr(path.join(archive, fresh[0])) : undefined, DOC);
    c.eq("(copy) the doc itself is as it was", readOr(path.join(vDefault, "Orchestrator Log.md")), DOC);
    c.eq("(skip) an empty doc left no archive folder", names(vEmpty)?.includes("Orchestrator Log.archive"), false);
    c.eq("(skip) a project with no doc has no archive folder", names(vMissing)?.some((n) => n.endsWith(".archive")), false);
    const custom = autos(path.join(vCustom, "Custom Log.archive"));
    c.eq("(override) a project with a configured doc name has one copy of that doc under that name", [custom.length, custom.length ? readOr(path.join(vCustom, "Custom Log.archive", custom[0])) : undefined], [1, CUSTOM]);
    c.eq("(override) the default-named doc beside it was not copied", names(vCustom)?.includes("Orchestrator Log.archive"), false);
    fs.writeFileSync(path.join(vDefault, "Orchestrator Log.md"), "");
    c.eq("(truncate) the copy still holds the original after the doc is emptied", fresh.length ? readOr(path.join(archive, fresh[0])) : undefined, DOC);
  }),
];
