import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card b7878266 (follow-up to 1143e6c3) — canonicalGit REFUSES a name-listing diff (`--name-only`/`--name-status`/`--raw`) that compares the
// WORKING TREE. With `diff.autoRefreshIndex=false` (CANONICAL_GIT_CONFIG) such a call lists every stat-stale, content-identical file as modified.
//   (U) unit: the argv classifier refuses / allows the right shapes (incl. `--`, `--end-of-options`, abbreviations, diff-files/diff-index).
//   (C) every real caller's argv shape (git/worktrees.ts, git/batch-merge.ts, git/writer.ts, git/unanchored-comment-blocks.ts) is allowed.
//   (R) real git on a stat-stale fixture: positive control (the phantom list is real, with NO operand and with ONE commit operand), then
//       canonicalGit.raw / killableCanonicalRaw / .diff / .diffSummary refuse, while --cached, a two-tree pair, a range and the
//       content-based --stat/--numstat family still run and report only the one real change.
// RED/GREEN: drop the assertNoWorkingTreeNameListingDiff calls (canonicalRaw, killableCanonicalRaw, the canonicalGit proxy) in git/bounded.ts,
// rebuild — (R2)/(R3)/(R4) go RED. `pnpm --filter @loom/daemon negative-control --help` scripts that cycle.
// Run: 1) build daemon (pnpm build), 2) node test/canonical-git-working-tree-name-listing-refusal.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-nlrefuse-home-");

const BOUNDED = await import("../dist/git/bounded.js");
const { canonicalGit, killableCanonicalRaw, CanonicalGitRefusal, describeGitFailure } = BOUNDED;
// Absent on pre-fix code: a never-matching class keeps `instanceof` falsy so the run FAILS on assertions (a behavioural RED) instead of throwing.
const CanonicalGitWorkingTreeListingRefusal = BOUNDED.CanonicalGitWorkingTreeListingRefusal ?? class NeverMatches {};
// Tolerate the helper being absent so this same file can run against pre-fix code and fail on assertions (a BEHAVIOURAL red), not on a missing export.
const workingTreeNameListingDiffRefusal = BOUNDED.workingTreeNameListingDiffRefusal ?? (() => undefined);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const refused = (...args) => workingTreeNameListingDiffRefusal(args) !== undefined;

// ---- (U) argv classifier ------------------------------------------------------------------------------------
{
  for (const flag of ["--name-only", "--name-status", "--raw"]) {
    check(`U1: \`diff ${flag}\` (no operand) is refused`, refused("diff", flag));
    check(`U2: \`diff ${flag} HEAD\` (ONE commit operand — still the working tree) is refused`, refused("diff", flag, "HEAD"));
    check(`U3: \`diff ${flag} -- path\` (pathspec only) is refused`, refused("diff", flag, "--", "path"));
    check(`U4: \`diff ${flag} --cached\` is allowed`, !refused("diff", flag, "--cached"));
    check(`U5: \`diff ${flag} --staged HEAD\` is allowed`, !refused("diff", flag, "--staged", "HEAD"));
    check(`U6: \`diff ${flag} A B\` (tree pair) is allowed`, !refused("diff", flag, "A", "B"));
    check(`U7: \`diff ${flag} A..B\` / \`A...B\` is allowed`, !refused("diff", flag, "A..B") && !refused("diff", flag, "A...B"));
    check(`U8: \`diff ${flag} --end-of-options A B\` is allowed; \`--end-of-options A\` alone is refused`, !refused("diff", flag, "--end-of-options", "A", "B") && refused("diff", flag, "--end-of-options", "A"));
  }
  check("U9: global options before the subcommand are walked (`-c k=v diff --name-only`) → refused", refused("-c", "core.quotePath=false", "diff", "--name-only", "--no-renames"));
  check("U10: `-C <path> diff --name-only` refused; a value named like a subcommand is not misread", refused("-C", "diff", "diff", "--name-only"));
  check("U11: flag value form `--name-status=x`-style and abbreviations (`--name-o`, `--ra`) are refused", refused("diff", "--name-o") && refused("diff", "--ra") && !refused("diff", "--name-o", "--cache"));
  check("U12: a flag AFTER `--` is a pathspec, not a flag: `diff A B -- --name-only` is allowed", !refused("diff", "A", "B", "--", "--name-only"));
  check("U13: content-based output is never refused (--stat, --numstat, --shortstat, --dirstat, --summary, patch)",
    ["--stat", "--numstat", "--shortstat", "--dirstat", "--summary", "--compact-summary", "--patch"].every((f) => !refused("diff", f) && !refused("diff", f, "HEAD")) && !refused("diff"));
  check("U14: non-diff subcommands are untouched (`ls-tree --name-only`, `log --name-only`, `diff-tree --name-only`)", !refused("ls-tree", "-r", "--name-only", "T") && !refused("log", "--name-only") && !refused("diff-tree", "--name-only", "-r", "A", "B"));
  check("U15: diff-files --name-only is ALWAYS refused (even with --cached); diff-index needs --cached", refused("diff-files", "--name-only") && refused("diff-files", "--raw", "--cached") && refused("diff-index", "--raw", "HEAD") && !refused("diff-index", "--cached", "--raw", "HEAD"));
  check("U16: --no-index (file vs file) is allowed", !refused("diff", "--name-only", "--no-index", "a", "b"));
  check("U17: an empty / subcommand-less argv is not refused", !refused() && !refused("-c", "k=v"));
  const msg = workingTreeNameListingDiffRefusal(["diff", "--name-only"]) ?? "";
  check("U18: the message names the rule (WORKING TREE, autoRefreshIndex, the alternatives)", /WORKING TREE/.test(msg) && /autoRefreshIndex=false/.test(msg) && /--cached/.test(msg));
  check("U19: FLAGLESS diff-files / diff-index (default raw output) are refused, with and without HEAD", refused("diff-files") && refused("diff-files", "HEAD") && refused("diff-index") && refused("diff-index", "HEAD"));
  check("U20: flagless diff-index --cached is allowed; plumbing carrying a CONTENT format (-p, --numstat, --stat) is not a listing", !refused("diff-index", "--cached", "HEAD") && !refused("diff-files", "-p") && !refused("diff-files", "--numstat") && !refused("diff-index", "--stat", "HEAD"));
  check("U21: a flagless PORCELAIN `diff` (default patch) is still allowed", !refused("diff") && !refused("diff", "HEAD"));
  check("U23: plumbing content formats are not listings: -U3, --unified=3, --word-diff, --check, -W, --binary, --cc, -c, bundled -pz",
    [["-U3"], ["--unified=3"], ["--word-diff"], ["--check"], ["-W"], ["--binary"], ["--cc"], ["-c"], ["-pz"]].every((f) => !refused("diff-files", ...f) && !refused("diff-index", ...f, "HEAD")));
  check("U24: value-taking short flags do not smuggle a content format: `diff-files -Gpattern`/`-Spuc` are still listings; `--quiet` on plumbing is refused",
    refused("diff-files", "-Gpattern") && refused("diff-files", "-Spuc") && refused("diff-files", "--quiet") && refused("diff-files", "-z"));
  const pm = workingTreeNameListingDiffRefusal(["diff-files"]) ?? "";
  const dm = workingTreeNameListingDiffRefusal(["diff", "--name-only"]) ?? "";
  check("U25: plumbing message says it is independent of diff.autoRefreshIndex; porcelain message names autoRefreshIndex=false", /plumbing/.test(pm) && /independent of diff\.autoRefreshIndex/.test(pm) && /autoRefreshIndex=false/.test(dm) && !/plumbing/.test(dm));
  check("U22: one-sided ranges (`..B`, `A..`, `A^!`) are refused (named over-refusal: fail-safe, no real caller builds one)", refused("diff", "--name-only", "..B") && refused("diff", "--name-only", "A..") && refused("diff", "--name-only", "A^!"));
}

// ---- (C) real caller argv shapes (read from the callers; each must be allowed) --------------------------------
{
  const NAME_ONLY_DIFF_FLAGS = ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames"];
  const NAME_STATUS_DIFF_FLAGS = ["-c", "core.quotePath=false", "diff", "--name-status", "--no-renames"];
  const shapes = {
    "worktrees changedPathsBetween": [...NAME_ONLY_DIFF_FLAGS, "--end-of-options", "base..ref"],
    "worktrees stagedPathsAgainstHead": [...NAME_ONLY_DIFF_FLAGS, "--cached", "HEAD"],
    "worktrees changedPathStatusesBetween": [...NAME_STATUS_DIFF_FLAGS, "--end-of-options", "base..ref"],
    "worktrees main-vs-base files": ["diff", "--name-only", "--end-of-options", "baseSha", "mainSha"],
    "worktrees content check range": ["diff", "--name-only", "--end-of-options", "mb..branchRef"],
    "worktrees content check candidate": ["diff", "--name-only", "--end-of-options", "sha", "branchRef", "--", "a", "b"],
    "worktrees attribution": ["diff", "--name-only", "--end-of-options", "m..b"],
    "worktrees diffNameStatus -z / machineReadablePathSet (callers pass `base...tip` or `sha^..sha`)": ["diff", "--name-status", "-z", "--end-of-options", "base...tip"],
    "worktrees dist-importer-check": ["diff", "--name-status", "--no-renames", "--end-of-options", "sha^", "sha", "--", "packages/daemon/src"],
    "worktrees emit-compare classify": ["-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", "--end-of-options", "base..ref"],
    "worktrees staged entry/dirty-overlap/residue": ["diff", "--cached", "--name-only"],
    "worktrees numstat -z (diffBranch, landing)": ["diff", "--numstat", "-z", "--end-of-options", "range"],
    "worktrees gate-stamp diff HEAD": ["diff", "HEAD", "--end-of-options", "--", "f"],
    "worktrees diffBranch patch": ["-c", "core.quotepath=false", "diff", "--end-of-options", "range"],
    "batch-merge content check": ["diff", "--name-only", "--end-of-options", "expectedTree", "landedTree"],
    "batch-merge empty-stage probe": ["diff", "--cached", "--name-only", "--end-of-options", "expectedParent"],
    "writer pre-existing residue (unscoped / scoped)": ["diff", "--cached", "--name-only", "--end-of-options", "--", "p"],
    "unanchored-comment-blocks": ["-c", "core.quotepath=false", "--literal-pathspecs", "diff", "--end-of-options", "a...b", "--", "p"],
  };
  for (const [name, argv] of Object.entries(shapes)) check(`C: caller shape "${name}" is allowed`, !refused(...argv));
}

// ---- (R) real git, stat-stale fixture ---------------------------------------------------------------------------
const repo = mkdtempManaged("loom-nlrefuse-repo-");
const g = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).toString();
g("init", "-q"); g("config", "user.email", "nl@loom"); g("config", "user.name", "nl"); g("config", "core.autocrlf", "false");
for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(repo, `f${i}.txt`), `line ${i}\n`);
g("add", "-A"); g("commit", "-q", "-m", "one");
fs.writeFileSync(path.join(repo, "f1.txt"), "line 1 v2\n");
g("add", "-A"); g("commit", "-q", "-m", "two");
const headSha = g("rev-parse", "HEAD").trim();
const parentSha = g("rev-parse", "HEAD~1").trim();
const indexHash = () => crypto.createHash("sha1").update(fs.readFileSync(path.join(repo, ".git", "index"))).digest("hex");
// Rewrite every file with IDENTICAL content (new mtime) → all three entries stat-stale; then one REAL edit to f1.txt only.
{
  const t = new Date(Date.now() + 60_000);
  for (let i = 1; i <= 3; i++) { const p = path.join(repo, `f${i}.txt`); fs.writeFileSync(p, fs.readFileSync(p)); fs.utimesSync(p, t, t); }
  fs.writeFileSync(path.join(repo, "f1.txt"), "line 1 v3\n");
}
const rawGit = (...a) => execFileSync("git", ["-C", repo, "-c", "diff.autoRefreshIndex=false", ...a], { stdio: "pipe", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).toString();
const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const before = indexHash();

// R1 positive control: the hazard is real on THIS git, for each flag, with no operand and with one commit operand.
{
  const real = [];
  for (const flag of ["--name-only", "--name-status", "--raw"]) {
    for (const extra of [[], ["HEAD"]]) {
      const out = rawGit("diff", flag, ...extra);
      real.push({ flag, extra, n: lines(out).length });
    }
  }
  check("R1 (positive control): raw `git -c diff.autoRefreshIndex=false diff <flag> [HEAD]` lists all 3 files though only 1 changed", real.every((r) => r.n === 3));
  check("R1b (positive control): the content-based --numstat reports exactly the one real change", lines(rawGit("diff", "--numstat")).length === 1 && /f1\.txt$/.test(lines(rawGit("diff", "--numstat"))[0]));
  // Flagless plumbing: raw output is the DEFAULT, and plumbing never auto-refreshes the index, so each lists all 3 files.
  check("R1c (positive control): FLAGLESS `git diff-files` lists all 3 files though only 1 changed", lines(rawGit("diff-files")).length === 3);
  check("R1d (positive control): FLAGLESS `git diff-index HEAD` lists all 3 files though only 1 changed", lines(rawGit("diff-index", "HEAD")).length === 3);
  check("R1e (positive control): `git diff-files -p` / `diff-index --numstat HEAD` (content formats) report only the one real change",
    lines(rawGit("diff-files", "--numstat")).length === 1 && lines(rawGit("diff-index", "--numstat", "HEAD")).length === 1);
}

// R2 canonicalGit.raw refuses the phantom-prone shapes before any git process runs (index untouched), with the rule named.
const git = canonicalGit(repo, 15_000, undefined, undefined, undefined, repo);
async function rejectsWithRefusal(p) { try { await p; return null; } catch (e) { return e; } }
for (const argv of [["diff", "--name-only"], ["diff", "--name-status"], ["diff", "--raw"], ["diff", "--name-only", "HEAD"], ["diff-files", "--name-only"], ["diff-files"], ["diff-index", "HEAD"]]) {
  const e = await rejectsWithRefusal(git.raw(argv));
  check(`R2: canonicalGit.raw(${JSON.stringify(argv)}) rejects with the DISTINCT subclass (still a CanonicalGitRefusal) naming the rule`,
    e instanceof CanonicalGitWorkingTreeListingRefusal && e instanceof CanonicalGitRefusal && /WORKING TREE/.test(e.message));
}
{
  const sub = new CanonicalGitWorkingTreeListingRefusal("x");
  check("R2c: describeGitFailure reports the subclass as refusal:false (a caller bug is never relabelled a trust refusal) but a plain CanonicalGitRefusal as refusal:true",
    BOUNDED.CanonicalGitWorkingTreeListingRefusal !== undefined && sub instanceof CanonicalGitRefusal && describeGitFailure(sub).refusal === false && describeGitFailure(new CanonicalGitRefusal("x")).refusal === true);
  check("R2d: the content-based plumbing forms run through canonicalGit and report only the one change",
    lines(await git.raw(["diff-files", "--numstat"])).length === 1 && lines(await git.raw(["diff-index", "--numstat", "HEAD"])).length === 1);
}
check("R2b: refusing touched nothing (index bytes unchanged)", indexHash() === before);

// R3 killableCanonicalRaw (the tree-kill spawn path) refuses the same shapes.
{
  const e = await rejectsWithRefusal(killableCanonicalRaw(repo, ["diff", "--name-only"], 15_000, "nl-test"));
  check("R3: killableCanonicalRaw(['diff','--name-only']) rejects with CanonicalGitRefusal", e instanceof CanonicalGitRefusal);
  const e2 = await rejectsWithRefusal(killableCanonicalRaw(repo, ["diff", "--name-only"], 15_000, "nl-test", () => ({ raw: async () => "should-not-run" })));
  check("R3b: …even with an injected gitFactory (the seam used by tests)", e2 instanceof CanonicalGitRefusal);
}

// R4 simple-git's own diff()/diffSummary() (which never go through raw) are checked too.
{
  const e1 = await rejectsWithRefusal(git.diff(["--name-only"]));
  const e2 = await rejectsWithRefusal(git.diff({ "--name-status": null }));
  const e3 = await rejectsWithRefusal(git.diff(["--raw", "HEAD"]));
  const e3b = await rejectsWithRefusal(git.diff(["--", "p"], { "--name-only": null })); // bypass shape: simple-git runs ONLY `diff --name-only`
  check("R4: git.diff(['--name-only']) / git.diff({'--name-status':null}) / git.diff(['--raw','HEAD']) / git.diff(['--','p'], {'--name-only':null}) reject with the subclass",
    [e1, e2, e3, e3b].every((e) => e instanceof CanonicalGitWorkingTreeListingRefusal));
  // The converse: simple-git reads ONLY the last argument, so the object is ignored and it runs plain `diff HEAD` — allowed, and it runs.
  check("R4e: git.diff({'--name-only':null}, ['HEAD']) is NOT refused (simple-git runs plain `diff HEAD`)", typeof (await git.diff({ "--name-only": null }, ["HEAD"])) === "string");
  const e3c = await rejectsWithRefusal(git.diff("--raw HEAD"));
  check("R4f: git.diff('<string>') is rejected by simple-git itself (config error), not as a listing refusal", e3c instanceof Error && !(e3c instanceof CanonicalGitWorkingTreeListingRefusal));
  const e4 = await rejectsWithRefusal(git.diffSummary(["--name-status"]));
  const e5 = await rejectsWithRefusal(git.diffSummary("--raw", { "--name-only": null }));
  const e6 = await rejectsWithRefusal(git.diffSummary({ "--name-status": "x" }));
  check("R4d: git.diffSummary(['--name-status']) / diffSummary('--raw', {…}) (separate first token) / diffSummary({'--name-status':'x'}) reject with the subclass",
    [e4, e5, e6].every((e) => e instanceof CanonicalGitWorkingTreeListingRefusal));
  const ok = await git.diffSummary([parentSha]);
  check("R4b: git.diffSummary([base]) (a --stat) still works and reports only the one real change", ok.files.length === 1 && ok.files[0].file === "f1.txt");
  check("R4c: git.diff([base]) (a patch) still works", /line 1 v3/.test(await git.diff([parentSha])));
}

// R5 the allowed shapes still run through canonicalGit and report CORRECT (non-phantom) results on the same stat-stale tree.
{
  const range = lines(await git.raw(["diff", "--name-only", "--end-of-options", `${parentSha}..${headSha}`]));
  check("R5a: range `--name-only A..B` runs and lists only f1.txt", range.length === 1 && range[0] === "f1.txt");
  const pair = lines(await git.raw(["diff", "--name-status", "--end-of-options", parentSha, headSha]));
  check("R5b: tree pair `--name-status A B` runs", pair.length === 1 && /^M\tf1\.txt$/.test(pair[0]));
  check("R5c: `--cached --name-only` runs and is empty (nothing staged; no phantom)", lines(await git.raw(["diff", "--cached", "--name-only"])).length === 0);
  const num = lines(await git.raw(["diff", "--numstat", "-z", "--end-of-options", parentSha, headSha]));
  check("R5d: `--numstat -z A B` runs", num.length >= 1);
  const wtNum = lines(await git.raw(["diff", "--numstat"]));
  check("R5e: working-tree `--numstat` (content-based) is allowed AND reports only the one real change", wtNum.length === 1 && /f1\.txt$/.test(wtNum[0]));
  const wtStat = await git.raw(["diff", "--stat"]);
  check("R5f: working-tree `--stat` is allowed AND reports 1 file changed", /1 file changed/.test(wtStat));
}
check("R6: no allowed or refused call rewrote the index (still byte-identical)", indexHash() === before);

// R7 the renderer vs the argv simple-git ACTUALLY spawns (outputHandler receives the real args), for shapes that distinguish the rules.
{
  const { simpleGit } = await import("simple-git");
  const render = BOUNDED.simpleGitOptionsToArgs ?? (() => ["<renderer missing>"]);
  const spawned = async (method, callArgs) => {
    let argv = null;
    const sg = simpleGit(repo).outputHandler((_c, _o, _e, args) => { argv = args; });
    try { await sg[method](...callArgs); } catch { /* the call may fail in git or in simple-git; only the spawned argv matters */ }
    return argv;
  };
  const norm = (a) => (a === null ? null : a.slice(a.indexOf("diff")).filter((t) => t !== "--stat=4096"));
  const cb = () => {};
  const shapes = [
    ["diff", [["--", "p"], { "--name-only": null }]],
    ["diff", [{ "--name-only": null }, ["HEAD"]]],
    ["diff", [{ "--name-status": true, "--x": false, "--y": "v", "--n": 3, "--z": [1, "b", true] }]],
    ["diff", [["--raw", "HEAD"], cb]],
    ["diff", [{ "--raw": null }, cb]],
    ["diff", [[parentSha]]],
    ["diffSummary", ["--raw HEAD", { "--name-only": null }]],
    ["diffSummary", [["--name-status"]]],
    ["diffSummary", [parentSha, ["--numstat"]]],
    ["diffSummary", [{ "--numstat": "x" }, cb]],
  ];
  for (const [method, callArgs] of shapes) {
    const real = norm(await spawned(method, callArgs));
    const mine = render(method, callArgs);
    check(`R7: ${method}(${callArgs.map((a) => (typeof a === "function" ? "cb" : JSON.stringify(a))).join(", ")}) renderer == spawned argv ${JSON.stringify(real)}`,
      real !== null && JSON.stringify(real) === JSON.stringify(mine));
  }
}

if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log("\nall passed");
