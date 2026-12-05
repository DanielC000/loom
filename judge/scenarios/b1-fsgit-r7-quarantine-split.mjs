// fs-git B1 round 7: latch files of a repository that does not exist (a ghost X) the judge PLANTS in the daemon's own home beside a real repository whose key X's latch records.
// Planted state, not a product route. Whether X's quarantine is reported once is read over GET /internal/merge-quarantine/list, never from the daemon's internal maps, over three boots.
import fs from "node:fs";
import path from "node:path";
import { realTmpdir } from "../lib/daemon.mjs";
import { clearId, clearPath, dbg, hashOf, itemOf, keyOf, list, plantAndBoot, readLatch } from "../lib/quarantine-plant.mjs";
import { own } from "../lib/runner.mjs";

const ghost = (c, tag) => path.join(realTmpdir(), `judge-r7-ghost-${tag}-${path.basename(c.daemon.loomHome)}`);
const reports = (l, x) => l.items.filter((i) => i.repoPath === x);
const entry = (x, kx, tag, extra) => ({ repoPath: x, branch: "x-branch", reason: `X's latch (${tag})`, enteredAt: Date.now() - 120000, tokens: [`token-x-${tag}`], resolvedKey: kx, ...extra });

export default [
  own("merge-quarantine-boot-lists-a-missing-repository-once-when-its-latch-and-a-torn-copy-of-the-same-latch-are-both-read", "a latch of a repository that does not exist, filed at the key of a real registered repository, and a torn temp copy of the same latch are read at boot as ONE quarantine of the missing repository, listed once with the token of both files in no second item, on the boot and on two later boots, whichever file entered first", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list"], async (c) => {
    const cases = {};
    for (const tag of ["jsonolder", "tmpolder"]) {
      const host = c.makeRepo();
      await c.project(undefined, { repoPath: host });
      cases[tag] = { host, x: ghost(c, tag), kx: keyOf(host) };
    }
    const files = {};
    const now = Date.now();
    for (const [tag, k] of Object.entries(cases)) {
      const jsonAt = now - (tag === "jsonolder" ? 120000 : 30000);
      const tmpAt = now - (tag === "jsonolder" ? 60000 : 180000);
      files[`${hashOf(k.kx)}.json`] = entry(k.x, k.kx, `${tag}-json`, { enteredAt: jsonAt });
      files[`${hashOf(k.kx)}.json.tmp-424242`] = entry(k.x, k.kx, `${tag}-tmp`, { enteredAt: tmpAt });
      k.earlier = jsonAt < tmpAt ? { reason: `X's latch (${tag}-json)`, enteredAt: jsonAt } : { reason: `X's latch (${tag}-tmp)`, enteredAt: tmpAt };
    }
    await plantAndBoot(c, files);
    for (const boot of ["boot", "reboot 1", "reboot 2"]) {
      if (boot !== "boot") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      for (const [tag, k] of Object.entries(cases)) {
        const r = reports(l, k.x);
        c.eq(`(${boot}, ${tag}) the missing repository is one item with the earlier file's reason and time, and the host is not listed`, [r.length, r.map((i) => [i.branch, i.reason, i.enteredAt, i.orphanLatchFiles, i.placeholder, i.registered]), l.items.some((i) => i.repoPath === k.host)], [1, [["x-branch", k.earlier.reason, k.earlier.enteredAt, [], false, false]], false]);
      }
    }
  }),

  own("merge-quarantine-boot-lists-a-missing-repository-once-when-an-unrelated-torn-latch-is-read-beside-its-latch", "a latch of a repository that does not exist, filed at the key of a real registered repository, is listed once at boot and on two later boots when a torn latch file that matches no registered repository is read beside it, and a clear of the missing repository by its path lifts it for good", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const host = c.makeRepo();
    await c.project(undefined, { repoPath: host });
    const x = ghost(c, "orphan");
    const kx = keyOf(host);
    const orphan = `${hashOf("orphan-no-repository-has-this-key")}.json`;
    const planted = entry(x, kx, "orphan");
    await plantAndBoot(c, { [`${hashOf(kx)}.json`]: planted, [orphan]: "{ corrupt orphan, matches no registered repo" });
    for (const boot of ["boot", "reboot 1", "reboot 2"]) {
      if (boot !== "boot") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      c.eq(`(${boot}) the missing repository is one item with its own reason and time naming the torn file as an orphan, and nothing else is listed`, [l.items.length, reports(l, x).map((i) => [i.branch, i.reason, i.enteredAt, i.orphanLatchFiles, i.placeholder, i.registered])], [1, [["x-branch", planted.reason, planted.enteredAt, [orphan], false, false]]]);
    }
    const cleared = await clearPath(c, x);
    dbg("cleared", cleared);
    c.eq("(clear) a clear of the missing repository by its path lifts it and it is no longer listed", [cleared.ok, cleared.wasQuarantined, cleared.liftedRepoPaths, reports(await list(c), x).length], [true, true, [x], 0]);
    await c.daemon.restart();
    c.eq("(restart) the missing repository is not quarantined again", reports(await list(c), x).length, 0);
  }),

  own("merge-quarantine-boot-keeps-a-missing-repository-listed-once-when-another-repository-is-moved-onto-the-file-its-latch-is-filed-in", "a latch of a repository that does not exist, filed in the file another registered repository's stale-named latch is moved to, is listed once on the boot and on two later boots whichever file is read first, the other repository's latch is written to that file, a clear of the missing repository by its id lifts it and leaves the other one, and it is not brought back by a later boot", ["daemon boot (merge quarantine)", "GET /internal/merge-quarantine/list", "POST /internal/merge-quarantine/clear-by-path"], async (c) => {
    const cases = {};
    for (const [tag, prefix] of [["first", "!"], ["last", "~"]]) {
      const host = c.makeRepo();
      const team = c.makeRepo();
      for (const d of [host, team]) await c.project(undefined, { repoPath: d });
      cases[tag] = { host, team, prefix, x: ghost(c, tag), kx: keyOf(host), kb: keyOf(team) };
    }
    const files = {};
    for (const [tag, k] of Object.entries(cases)) {
      k.planted = entry(k.x, k.kx, tag);
      k.teamEntry = { repoPath: k.team, branch: "team-branch", reason: `team's real raise (${tag})`, enteredAt: Date.now(), tokens: [`token-team-${tag}`] };
      files[`${hashOf(k.kb)}.json`] = k.planted;
      files[`${k.prefix}stale-team-${tag}.json`] = k.teamEntry;
    }
    await plantAndBoot(c, files);
    const safetyName = (k) => new RegExp(`^${hashOf(k.kb)}\\.json\\.tmp-safety-\\d+-[0-9a-f]{8}$`);
    for (const boot of ["boot", "reboot 1", "reboot 2"]) {
      if (boot !== "boot") await c.daemon.restart();
      const l = await list(c);
      dbg(boot, l);
      for (const [tag, k] of Object.entries(cases)) {
        const x = reports(l, k.x);
        const team = reports(l, k.team);
        c.eq(`(${boot}, ${tag}) the missing repository is quarantined once with its own branch, reason and time and the other repository once with its own`, [x.length, x.map((i) => [i.branch, i.reason, i.enteredAt, i.placeholder, i.registered]), team.map((i) => [i.id, i.branch, i.reason, i.enteredAt, i.orphanLatchFiles, i.registered])], [1, [["x-branch", k.planted.reason, k.planted.enteredAt, false, false]], [[hashOf(k.kb), "team-branch", k.teamEntry.reason, k.teamEntry.enteredAt, [], true]]]);
        c.eq(`(${boot}, ${tag}) the missing repository's orphan latch files are the one safety copy of the file the other repository's latch took over`, [x[0]?.orphanLatchFiles.length, safetyName(k).test(x[0]?.orphanLatchFiles[0] ?? "")], [1, true]);
      }
    }
    const l = await list(c);
    for (const [tag, k] of Object.entries(cases)) {
      c.eq(`(${tag}) the other repository's latch is filed in the file the missing repository's latch was in`, readLatch(c, `${hashOf(k.kb)}.json`)?.repoPath, k.team);
      const byId = await clearId(c, itemOf(l, k.x)?.id);
      dbg(`clear ${tag}`, byId.json);
      const now = await list(c);
      c.eq(`(${tag}) a clear of the missing repository by its id lifts it, it is no longer listed and the other repository still is`, [byId.status, byId.json?.ok, byId.json?.wasQuarantined, byId.json?.liftedRepoPaths, reports(now, k.x).length, reports(now, k.team).length], [200, true, true, [k.x], 0, 1]);
    }
    await c.daemon.restart();
    const after = await list(c);
    dbg("after", after);
    for (const [tag, k] of Object.entries(cases)) c.eq(`(restart, ${tag}) the missing repository is not brought back and the other repository is still quarantined`, [reports(after, k.x).length, reports(after, k.team).length], [0, 1]);
  }),
];
