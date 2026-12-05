// B1 MCP round 15: worker_merge reviews a large branch as a bounded per-file diffstat with no patch, and returns the full patch only when fullDiff is asked for (TS test merge-review-diffstat).
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";
import { doneWorker, fixture, git } from "../lib/fsgit.mjs";

const NFILES = 12;
const LINES = 400;
const body = (i) => `${Array.from({ length: LINES }, (_, n) => `file ${i} line ${n} — padding to make the patch large`).join("\n")}\n`;
const NOTE = "Diffstat only — re-call worker_merge with fullDiff:true for the full unified patch.";

export default [
  S("mcp-worker-merge-reviews-a-large-branch-as-a-bounded-diffstat-without-a-patch-and-returns-the-full-patch-only-on-request", "worker_merge on a twelve-file branch of 400 added lines each answers one row per file with its added and removed counts, the totals and the diffstat-only note and no patch, at under a tenth of the size of the full patch, and with fullDiff the same stat rows plus a patch too large to inline, written to a file that holds the whole diff", ["worker_merge"], async (c) => {
    const f = await fixture(c, { "README.md": "# v1\n" });
    const files = Object.fromEntries(Array.from({ length: NFILES }, (_, i) => [`big-${i}.txt`, body(i)]));
    const w = await doneWorker(c, f.mgr, files, "feat(judge): large diff");
    const names = Object.keys(files).sort();

    const stat = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("(1) the default review counts every changed file and the added lines, with none removed", [stat.filesChanged, stat.insertions, stat.deletions], [NFILES, NFILES * LINES, 0]);
    c.eq("(1) it lists one row per file, each with the file name, its 400 added and 0 removed lines and binary false", stat.files.map((x) => [x.file, x.insertions, x.deletions, x.binary]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), names.map((n) => [n, LINES, 0, false]));
    c.eq("(1) it carries no patch and no patch file, and its note says it is a diffstat only", [stat.patch, stat.patchFile, stat.note], [undefined, undefined, NOTE]);

    const full = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id, fullDiff: true })).data;
    c.eq("(2) the fullDiff review has the same counts and the same stat rows", [full.filesChanged, full.insertions, full.deletions, full.files], [stat.filesChanged, stat.insertions, stat.deletions, stat.files]);
    c.eq("(2) a patch this large is not inlined: it is named by a file and its length instead", [full.patch, typeof full.patchFile, Number.isInteger(full.patchChars) && full.patchChars > 100_000], [undefined, "string", true]);
    const patch = fs.readFileSync(full.patchFile, "utf8");
    c.eq("(2) the file holds the whole patch: its length is the stated one and it names every file and the last added line", [patch.length, names.every((n) => patch.includes(`+++ b/${n}`)), patch.includes("+file 11 line 399 — padding to make the patch large")], [full.patchChars, true, true]);
    const statBytes = JSON.stringify({ filesChanged: stat.filesChanged, insertions: stat.insertions, deletions: stat.deletions, files: stat.files }).length;
    c.eq("(2) the default stat is under a tenth of the size of the full patch", statBytes < full.patchChars / 10, true);
    const rest = await c.api.get(`/api/sessions/${w.id}/diff`);
    c.eq("(5) the diff route of a worker with a live worktree answers the uncommitted diff: totals, the fullDiff file's patch, the flag, no stat rows", [rest.status, rest.json.filesChanged, rest.json.insertions, rest.json.deletions, rest.json.patch === patch, rest.json.files, rest.json.uncommitted], [200, NFILES, NFILES * LINES, 0, true, undefined, true]);
  }),
  S("mcp-worker-merge-with-fulldiff-inlines-the-patch-of-a-small-branch", "worker_merge with fullDiff on a one-file branch returns the patch inline, whole, with the same stat row, and without fullDiff the same branch is a diffstat with no patch", ["worker_merge"], async (c) => {
    const f = await fixture(c, { "README.md": "# v1\n" });
    const w = await doneWorker(c, f.mgr, { "small.txt": "one\ntwo\n" }, "feat(judge): small diff");
    const stat = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id })).data;
    c.eq("(3) without fullDiff the small branch is a one-row diffstat with no patch", [stat.filesChanged, stat.files.map((x) => [x.file, x.insertions, x.deletions]), stat.patch, stat.note], [1, [["small.txt", 2, 0]], undefined, NOTE]);
    const full = (await f.mgr.orch.call("worker_merge", { workerSessionId: w.id, fullDiff: true })).data;
    const expected = execFileSync("git", ["-c", "core.quotepath=false", "diff", "--end-of-options", `HEAD...${w.branch}`], { cwd: f.repo, encoding: "utf8" });
    c.eq("(3) with fullDiff the patch is inline and is the whole of git's own diff of the branch, and there is no note or patch file", [full.patch, full.patchFile, full.note], [expected, undefined, undefined]);
    c.check("(3) that diff is not trivially empty: it names the file and holds both added lines", expected.includes("+++ b/small.txt") && expected.includes("+one\n+two\n"), expected);

    c.status("the worker is stopped so its worktree can be removed by hand (PLANTED: no product route leaves a branch alive with its worktree gone)", await c.api.post(`/api/sessions/${w.id}/stop`, { mode: "hard" }), 200);
    git(f.repo, "worktree", "remove", "--force", w.worktreePath);
    c.eq("(setup) PLANTED by the judge's own git worktree remove: the worktree is gone and the branch is still there", [fs.existsSync(w.worktreePath), git(f.repo, "branch", "--list", w.branch).includes(w.branch)], [false, true]);
    const rest = await c.api.get(`/api/sessions/${w.id}/diff`);
    c.eq("(4) PLANTED state: the diff route of a worker with no worktree answers the branch diff: totals, stat rows, the whole patch, no uncommitted flag", [rest.status, rest.json.filesChanged, rest.json.insertions, rest.json.deletions, rest.json.files?.map((x) => [x.file, x.insertions, x.deletions]), rest.json.patch, rest.json.uncommitted], [200, 1, 2, 0, [["small.txt", 2, 0]], expected, undefined]);
  }),
];
