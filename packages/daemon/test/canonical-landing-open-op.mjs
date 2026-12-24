import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — a git operation the owner has open in the canonical checkout refuses every landing, and
// nothing there is cleaned: a resolution not yet added exists only on disk.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-open-op.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clp-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, hook, makeRepo, land, pool } = await import("./_canonical-landing-fixture.mjs");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 600)}`); } };
const jobs = [];
const job = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });
/** A git command that is meant to stop on a conflict. */
const stops = (cwd, ...args) => { try { g(cwd, ...args); } catch { return; } throw new Error(`git ${args[0]} did not stop`); };

/** main has two commits to `b.txt`, `side` two others: every operation below conflicts on it. */
function contested() {
  const repo = makeRepo();
  const m = repo.main;
  const commit = (text, subject) => { put(m, "b.txt", `${text}\n`); g(m, "commit", "-qam", subject); };
  g(m, "checkout", "-qb", "side");
  commit("side1", "side1"); commit("side2", "side2");
  g(m, "checkout", "-q", "main");
  commit("main1", "main1"); commit("main2", "main2");
  repo.base = g(m, "rev-parse", "HEAD");
  return repo;
}
const START = {
  merge: [(m) => stops(m, "merge", "side"), "a merge in progress", "MERGE_HEAD"],
  "cherry-pick": [(m) => stops(m, "cherry-pick", "side~1", "side"), "cherry-pick", "CHERRY_PICK_HEAD"],
  revert: [(m) => stops(m, "revert", "--no-edit", "HEAD~1"), "a revert in progress", "REVERT_HEAD"],
  rebase: [(m) => stops(m, "rebase", "side"), "rebase", "rebase-merge/head-name"],
  "unmerged files with no operation": [(m) => stops(m, "merge", "--squash", "side"), "unmerged files", null],
};
const snapshot = (m, marker) => JSON.stringify([
  read(m, "b.txt"), g(m, "ls-files", "-s"), g(m, "rev-parse", "HEAD"), marker ? read(path.join(m, ".git"), marker) : null,
]);
const noCommands = (why) => !why.includes("`") && !/\bgit (merge|reset|checkout|restore|add|commit|rebase|cherry-pick|revert)\b/.test(why);

for (const [name, [start, named, marker]] of Object.entries(START)) {
  // Unmerged files with no operation, once added, are only staged content: the staged-changes rules cover those.
  for (const added of marker ? [false, true] : [false]) {
    for (const mode of ["solo", "batch"]) {
      job(`${name}, resolution ${added ? "added" : "not added"} [${mode}]`, async (label) => {
        const repo = contested();
        let before;
        const r = await land(mode, { owner: (m) => {
          start(m);
          put(m, "b.txt", "RESOLVED BY HAND\n");
          if (added) g(m, "add", "b.txt");
          before = snapshot(m, marker);
        } }, repo);
        check(`${label}: refused and named, every byte as it was, no command in the text`,
          !r.ok && r.why.includes(named) && noCommands(r.why) && snapshot(r.main, marker) === before, { why: r.why, before, after: snapshot(r.main, marker) });
      });
    }
  }
}
for (const mode of ["solo", "batch"]) {
  job(`bisect [${mode}]`, async (label) => {
    const r = await land(mode, { owner: (m) => g(m, "bisect", "start") });
    check(`${label}: refused and named`, !r.ok && r.why.includes("bisect"), { why: r.why });
  });
}

// ---- what the texts say about whose it is, and about what a later step would do
job("the text for a bisect", async (label) => {
  const r = await land("solo", { owner: (m) => g(m, "bisect", "start") });
  check(`${label}: says it stays open after switching back`, /stays open until it is ended/.test(r.why) && noCommands(r.why), { why: r.why });
});
job("the text for unmerged files", async (label) => {
  const repo = contested();
  const r = await land("solo", { owner: START["unmerged files with no operation"][0] }, repo);
  check(`${label}: says they may be left by an interrupted landing`, /left by an earlier interrupted landing/.test(r.why) && /ask the owner/i.test(r.why) && noCommands(r.why), { why: r.why });
});
const STAGED = {
  "a path the branch changes": [(m) => { put(m, "local.env", "WORKER\n"); g(m, "add", "-f", "local.env"); }, (why) => /`local\.env`/.test(why) && /by hand, without its trailers/.test(why)],
  "a path the branch does not change": [(m) => { put(m, "b.txt", "OWNER\n"); g(m, "add", "b.txt"); }, (why) => /None of them is a path 'loom\/x' changes/.test(why) && !/by hand, without its trailers/.test(why)],
};
for (const [name, [stage, says]] of Object.entries(STAGED)) {
  job(`the text for staged changes, ${name}`, async (label) => {
    const r = await land("solo", { owner: stage });
    check(`${label}: says whose they may be, asks the owner, no command`, !r.ok && says(r.why) && /ask the owner/i.test(r.why) && noCommands(r.why.split("Staged state:")[0].replace(/`local\.env`/g, "")) && !/discard|unstage/i.test(r.why), { why: r.why });
  });
}
job("the text for a staged path a batch writes", async (label) => {
  const r = await land("batch", { owner: STAGED["a path the branch changes"][0] });
  check(`${label}: warns that committing it lands the change by hand`, !r.ok && /by hand, without its trailers/.test(r.why) && noCommands(r.why.replace(/`local\.env`/g, "")), { why: r.why });
});

// ---- after our own squash: take back only what it staged, and nothing beside an operation
job("an operation opened between the squash and the cleanup", async (label) => {
  const r = await land("solo", { owner: (m) => hook(m, "pre-commit", "git rev-parse HEAD > .git/MERGE_HEAD; exit 1") });
  check(`${label}: nothing is cleaned, and it says why`, !r.ok && g(r.main, "diff", "--cached", "--name-only") !== "" && r.why.includes("not cleaned") && r.why.includes("merge in progress"), { why: r.why });
});
job("something else staged between the squash and the cleanup", async (label) => {
  const r = await land("solo", { owner: (m) => hook(m, "pre-commit", "echo OWNER > b.txt; git add b.txt; exit 1") });
  check(`${label}: nothing is cleaned, the staged work stays`,
    !r.ok && r.why.includes("not cleaned") && r.why.includes("b.txt") && read(r.main, "b.txt") === "OWNER\n" && fs.existsSync(path.join(r.main, "local.env")), { why: r.why });
});

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
