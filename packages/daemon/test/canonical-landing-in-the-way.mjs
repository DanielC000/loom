import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — nothing of the owner's may stand where a landing writes: the refusal names the path,
// gives no command and leaves every byte, and the ordinary shapes beside it still land.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-in-the-way.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clw-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, ignore, junction, makeRepo, land, state, pool } = await import("./_canonical-landing-fixture.mjs");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 800)}`); } };
const jobs = [];
const noCommand = (why) => !/`git |git (merge|reset|checkout|restore|add|commit|stash|rm|update-index|sparse-checkout|worktree)\b|Please (move|commit)/.test(why);
const mark = (flag, p, text) => (m) => { g(m, "update-index", flag, p); put(m, p, text); };
const gitlink = (m, at) => g(m, "update-index", "--add", "--cacheinfo", `160000,${g(m, "rev-parse", "HEAD")},${at}`);
const ownRepo = (m) => { fs.mkdirSync(path.join(m, "n")); g(path.join(m, "n"), "init", "-q"); put(m, "n/own", "OWN\n"); };
const add = (p, text = "W\n") => (m) => put(m, p, text);
const removeFolder = (m) => { g(m, "rm", "-rq", "t"); put(m, "t", "W\n"); };

/** Refused, naming `names`, and `kept(main, outside)` says the owner's content is as it was. */
const BLOCKED = [
  { name: "an ignored file where one is added", branch: add("l.env"), owner: (m) => { ignore(m, "l.env"); put(m, "l.env", "OWN\n"); }, names: "l.env", kept: (m) => read(m, "l.env") === "OWN\n" },
  { name: "a file where a folder is needed", branch: add("v/x"), owner: (m) => { ignore(m, "v"); put(m, "v", "OWN\n"); }, names: "v", kept: (m) => read(m, "v") === "OWN\n" },
  { name: "an ignored junction as a parent", branch: add("v/x"), owner: (m, out) => { ignore(m, "v"); junction(path.join(m, "v"), out); }, names: "v", kept: (m, out) => fs.readdirSync(out).length === 0 && fs.lstatSync(path.join(m, "v")).isSymbolicLink() },
  { name: "an ignored junction where a file is added", branch: add("v"), owner: (m, out) => { ignore(m, "v"); junction(path.join(m, "v"), out); }, names: "v", kept: (m) => fs.lstatSync(path.join(m, "v")).isSymbolicLink() },
  { name: "a repository of the owner's where a file is added", branch: add("n/new"), owner: ownRepo, names: "n", kept: (m) => read(m, "n/new") === "<none>" && read(m, "n/own") === "OWN\n" },
  { name: "a linked worktree of the owner's where a file is added", branch: add("n/new"), owner: (m) => g(m, "worktree", "add", "-q", "--detach", path.join(m, "n")), names: "n", says: "never move it by hand", kept: (m) => read(m, "n/new") === "<none>" },
  { name: "a file where a new submodule goes", branch: (m) => { gitlink(m, "sub"); fs.mkdirSync(path.join(m, "sub")); }, owner: (m) => { fs.rmSync(path.join(m, "sub"), { recursive: true, force: true }); ignore(m, "sub"); put(m, "sub", "OWN\n"); }, names: "sub", kept: (m) => read(m, "sub") === "OWN\n" },
  { name: "a folder that becomes a file and holds an ignored file", base: { "t/x": "x\n" }, branch: removeFolder, owner: (m) => { ignore(m, "t/own"); put(m, "t/own", "OWN\n"); }, names: "t/own", kept: (m) => read(m, "t/own") === "OWN\n" && read(m, "t/x") === "x\n" },
  { name: "a linked worktree inside a folder that becomes a file", base: { "t/x": "x\n" }, branch: removeFolder, owner: (m) => { ignore(m, "t/wt"); g(m, "worktree", "add", "-q", "--detach", path.join(m, "t", "wt")); }, names: "t/wt", says: "never move it by hand, ask the owner", kept: (m) => fs.existsSync(path.join(m, "t", "wt", ".git")) && read(m, "t/x") === "x\n" },
  { name: "a linked worktree where a folder becomes a file", base: { "t/x": "x\n" }, branch: removeFolder, owner: (m) => { fs.rmSync(path.join(m, "t"), { recursive: true }); g(m, "worktree", "add", "-q", "--detach", path.join(m, "t")); }, names: "t", says: "never move it by hand, ask the owner", kept: (m) => fs.existsSync(path.join(m, "t", ".git")) },
  { name: "a repository inside a folder that becomes a file", base: { "t/x": "x\n" }, branch: removeFolder, owner: (m) => { ignore(m, "t/n"); fs.mkdirSync(path.join(m, "t", "n")); g(path.join(m, "t", "n"), "init", "-q"); put(m, "t/n/own", "OWN\n"); }, names: "t/n", says: "repository of its own", kept: (m) => read(m, "t/n/own") === "OWN\n" },
  { name: "a skip-worktree file on disk", base: { s: "s\n" }, branch: add("s"), owner: mark("--skip-worktree", "s", "OWN\n"), names: "s", says: "does not show", kept: (m) => read(m, "s") === "OWN\n" },
  { name: "an edited assume-unchanged file the landing changes", base: { s: "s\n" }, branch: add("s"), owner: mark("--assume-unchanged", "s", "OWN\n"), names: "s", says: "does not show", kept: (m) => read(m, "s") === "OWN\n" },
  { name: "an edited assume-unchanged file the landing removes", base: { s: "s\n" }, branch: (m) => g(m, "rm", "-q", "s"), owner: mark("--assume-unchanged", "s", "OWN\n"), names: "s", says: "does not show", kept: (m) => read(m, "s") === "OWN\n" },
];

const LANDS = [
  { name: "an ignored parent folder", branch: add("out/new"), owner: (m) => { ignore(m, "out/"); put(m, "out/own", "OWN\n"); }, landed: (m) => read(m, "out/new") === "W\n" && read(m, "out/own") === "OWN\n" },
  { name: "a submodule bump", base: { "k/k": "k\n" }, setup: (m) => { gitlink(m, "sub"); fs.mkdirSync(path.join(m, "sub")); }, branch: (m) => gitlink(m, "sub"), mainMoves: add("k/k", "k2\n"), landed: (m) => g(m, "ls-files", "-s", "sub").startsWith("160000") },
  { name: "a path a sparse checkout excludes", base: { "d/s": "s\n", "k/k": "k\n" }, branch: add("d/s"), owner: (m) => g(m, "sparse-checkout", "set", "k"), landed: (m) => read(m, "d/s") === "<none>" && g(m, "show", "HEAD:d/s") === "W" },
  { name: "an edited marked file the landing does not touch", base: { s: "s\n" }, branch: add("new"), owner: mark("--assume-unchanged", "s", "OWN\n"), landed: (m) => read(m, "s") === "OWN\n" && read(m, "new") === "W\n" },
  { name: "a marked file that is as the index has it", base: { s: "s\n" }, branch: add("s"), owner: (m) => g(m, "update-index", "--assume-unchanged", "s"), landed: (m) => read(m, "s") === "W\n" },
  { name: "a rename in letter case only", base: { "Readme.md": "r\n" }, branch: (m) => g(m, "mv", "Readme.md", "README.md"), landed: (m) => fs.readdirSync(m).includes("README.md") },
  { name: "a folder of the landing's own becoming a file", base: { "t/x": "x\n" }, branch: removeFolder, landed: (m) => read(m, "t") === "W\n" },
];

// The branch's own bytes are refused too, and said to be identical only when the bytes really are.
for (const mode of ["solo", "batch"]) {
  jobs.push(async () => {
    const label = `an ignored file with the branch's own bytes [${mode}]`;
    try {
      const repo = makeRepo({ branch: add("l.env") });
      const r = await land(mode, { owner: (m) => { ignore(m, "l.env"); put(m, "l.env", "W\n"); } }, repo);
      check(`${label}: refused, said to be identical, the owner is to be asked, nothing changed`,
        !r.ok && r.why.includes("`l.env`") && r.why.includes("identical") && r.why.includes("ask the owner") && noCommand(r.why) && read(r.main, "l.env") === "W\n" && state(r).commits === 0, { why: r.why });
      fs.renameSync(path.join(r.main, "l.env"), path.join(r.dir, "moved-by-owner"));
      if (mode === "batch") { g(r.main, "worktree", "remove", "--force", path.join(r.dir, "wt")); g(r.main, "branch", "-qD", "loom/batch"); }
      const again = await land(mode, {}, repo);
      check(`${label}: once it is moved away the same confirm lands`, again.ok && read(again.main, "l.env") === "W\n", { why: again.why, s: state(again) });
    } catch (e) { check(`${label} (ran)`, false, e.stack); }
  });
  jobs.push(async () => {
    const label = `an ignored file equal only by line endings [${mode}]`;
    try {
      const r = await land(mode, { owner: (m) => { g(m, "config", "core.autocrlf", "true"); ignore(m, "l.env"); put(m, "l.env", "W\r\n"); } }, makeRepo({ branch: add("l.env") }));
      check(`${label}: refused, and not called identical`, !r.ok && r.why.includes("`l.env`") && !r.why.includes("identical") && read(r.main, "l.env") === "W\r\n", { why: r.why });
    } catch (e) { check(`${label} (ran)`, false, e.stack); }
  });
}

// The submodule must be on the base commit, which makeRepo cuts before the branch: commit it there first.
function repoFor(c) {
  if (!c.setup) return makeRepo({ base: c.base, branch: c.branch, mainMoves: c.mainMoves });
  const repo = makeRepo({ base: c.base, branch: (m) => put(m, "placeholder", "p\n") });
  c.setup(repo.main); g(repo.main, "commit", "-qm", "chore: submodule");
  repo.base = g(repo.main, "rev-parse", "HEAD");
  g(repo.main, "checkout", "-qB", "loom/x"); c.branch(repo.main); g(repo.main, "commit", "-qm", "feat: x"); g(repo.main, "checkout", "-qf", "main");
  return repo;
}

for (const mode of ["solo", "batch"]) {
  for (const c of BLOCKED) jobs.push(async () => {
    const label = `${c.name} [${mode}]`;
    try {
      const r = await land(mode, { owner: c.owner }, repoFor(c));
      check(`${label}: refused, naming the path, with no command`,
        !r.ok && r.why.includes(`\`${c.names}\``) && r.why.includes(c.says ?? "nothing was changed") && noCommand(r.why), { why: r.why });
      check(`${label}: nothing of the owner's changed and nothing landed`,
        c.kept(r.main, r.outside) && state(r).commits === 0 && state(r).staged === "" && !fs.existsSync(path.join(r.main, ".git", "loom-undone")), { s: state(r) });
    } catch (e) { check(`${label} (ran)`, false, e.stack); }
  });
  for (const c of LANDS) jobs.push(async () => {
    const label = `${c.name} [${mode}]`;
    try {
      const repo = repoFor(c);
      const r = await land(mode, { owner: c.owner }, repo);
      check(`${label}: still lands`, r.ok && state(r).commits === 1 && c.landed(r.main), { why: r.why, s: state(r) });
    } catch (e) { check(`${label} (ran)`, false, e.stack); }
  });
}

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
