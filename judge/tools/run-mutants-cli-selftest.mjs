#!/usr/bin/env node
// Self-test of run-mutants.mjs's argument handling, platform filter and host-requirement skip (JUDGE_HOST_GIT stands in for an old host git). Every spawn also passes `--only zz-no-such-mutant`
// so that a run-mutants that ignores its flags selects no mutant and cannot start the real suite.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { countMatches, describeFindProblem, finalExit, findMatchProblems, hostGitVersion, parseArgs, requirementProblem, runsOn, summarizeRows, unmetRequirement, USAGE } from "../mutants/cli.mjs";
import mutants from "../mutants/mutants.mjs";

const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mutants", "run-mutants.mjs");
const run = (...a) => spawnSync(process.execPath, [runner, ...a, "--only", "zz-no-such-mutant"], { encoding: "utf8" });
let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };

const bogus = run("--bogus");
t("an unknown flag exits 2 with the usage on stderr", bogus.status === 2 && bogus.stderr.includes("unknown argument: --bogus") && bogus.stderr.includes(USAGE));
t("an unknown flag runs nothing", !/^(OK|BAD) /m.test(bogus.stdout) && !/mutants killed/.test(bogus.stdout));
const help = run("--help");
t("--help prints the usage on stdout and exits 0", help.status === 0 && help.stdout.includes(USAGE));
t("--only with no value is an error", /--only needs a value/.test(parseArgs(["--only"]).error ?? ""));
t("the known flags parse", (() => { const p = parseArgs(["--only", "m1", "--full", "--log-dir", "d"]); return p.only === "m1" && p.full && p.logDir === "d" && !p.error; })());

t("--confirm defaults on; =off turns it off; a bad value is an error; --report takes a value", parseArgs([]).confirm === true && parseArgs(["--confirm=off"]).confirm === false && parseArgs(["--confirm=on"]).confirm === true && /needs on or off/.test(parseArgs(["--confirm=maybe"]).error ?? "") && parseArgs(["--report", "r.json"]).report === "r.json");
t("--confirm on / off (space form) parses like =on / =off, and a missing or bad value is an error", parseArgs(["--confirm", "off"]).confirm === false && parseArgs(["--confirm", "on", "--full"]).full === true && parseArgs(["--confirm", "off", "--full"]).confirm === false && !!parseArgs(["--confirm"]).error && !!parseArgs(["--confirm", "maybe"]).error);
t("--confirm=off still prints its banner only on a non-dry run: --check-finds output is unchanged", (() => { const d = spawnSync(process.execPath, [runner, "--check-finds", "--confirm=off"], { encoding: "utf8" }); return d.status === 0 && !/CONFIRMATION OFF/.test(d.stdout); })());

t("a mutant without platforms runs everywhere", runsOn({}, "linux") && runsOn({}, "win32"));
t("a platforms-marked mutant runs only on a listed platform", runsOn({ platforms: ["win32"] }, "win32") && !runsOn({ platforms: ["win32"] }, "linux"));
const marked = { "m1191-": "win32", "m765-": "win32", "m1062-": "win32", "m766-": "linux,darwin" };
for (const [prefix, platforms] of Object.entries(marked)) {
  const m = mutants.find((x) => x.id.startsWith(prefix));
  t(`${prefix} is marked ${platforms}-only with a reason`, !!m && m.platforms?.join() === platforms && !!m.platformReason && !runsOn(m, platforms === "win32" ? "linux" : "win32"));
}

t("a run that ran nothing exits 3, distinct from all-green (0) and a bad mutant (1)", finalExit({ ran: 0, allOk: true }) === 3 && finalExit({ ran: 2, allOk: true }) === 0 && finalExit({ ran: 2, allOk: false }) === 1);
const summary = summarizeRows([
  { id: "m1-control-bytes-in-title", ok: true },
  { id: "m2-x", ok: false },
  { id: "m3-noop", noop: true, ok: true },
  { id: "m0-identity", control: true, ok: true },
]);
t("a mutant whose id contains \"control\" is counted, and only a control-flagged row is the control", summary.real.length === 2 && summary.killedCount === 1 && summary.controlText === "green");
t("a run with no control-flagged row reads NOT green / not run, even when an id says control", summarizeRows([{ id: "m1-control-bytes", ok: true }]).controlText === "NOT green / not run");
const empty = run();
t("an empty selection exits 3 with a NOTHING RAN message and a '0 skipped (platform)' summary", empty.status === 3 && /NOTHING RAN: no mutant matched/.test(empty.stderr) && /0 skipped \(platform\)/.test(empty.stdout), `${empty.status} ${empty.stderr}`);
t("the usage documents exit 3", /3 nothing ran/.test(USAGE));

const need238 = { id: "x", requires: { git: ">=2.38" } };
t("a requirement is met by a newer or equal git and unmet by an older one", unmetRequirement(need238, [2, 47]) === null && unmetRequirement(need238, [2, 38]) === null && unmetRequirement(need238, [3, 0]) === null && /needs git >=2.38, this host has 2.34/.test(unmetRequirement(need238, [2, 34])) && unmetRequirement(need238, [1, 99]) !== null);
t("a mutant without requires has none unmet", unmetRequirement({ id: "x" }, [1, 0]) === null);
const bad = (r) => requirementProblem({ id: "x", requires: r });
t("a malformed requirement is a problem, a well-formed one and none are not", requirementProblem({ id: "x" }) === null && bad({ git: ">=2.38" }) === null && /unsupported requirement node/.test(bad({ node: ">=20" })) && /unsupported requirement git/.test(bad({ git: "2.38" })) && /unsupported requirement git/.test(bad({ git: ">=2" })) && /unsupported requirement git/.test(bad({ git: ">2.38" })));
t("every mutant in the real corpus has a well-formed requirement", mutants.every((m) => requirementProblem(m) === null));
const probeOf = (text) => () => text;
const probeFails = () => { throw new Error("spawn git ENOENT"); };
t("the host git is read from `git --version` output", (() => { const h = hostGitVersion({}, probeOf("git version 2.47.0.windows.2\n")); return h.version.join() === "2,47" && h.simulated === false; })());
t("JUDGE_HOST_GIT replaces the probe and is flagged as a simulation", (() => { const h = hostGitVersion({ JUDGE_HOST_GIT: "2.34" }, probeFails); return h.version.join() === "2,34" && h.simulated === true; })());
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
t("a failed probe throws instead of reading as no git", throws(() => hostGitVersion({}, probeFails), /cannot probe the host git: spawn git ENOENT/));
t("unparseable probe output throws", throws(() => hostGitVersion({}, probeOf("not git")), /not a git version/));
t("an empty or unparseable JUDGE_HOST_GIT throws", throws(() => hostGitVersion({ JUDGE_HOST_GIT: "" }, probeOf("git version 2.47.0")), /JUDGE_HOST_GIT is not a git version/) && throws(() => hostGitVersion({ JUDGE_HOST_GIT: "abc" }, probeOf("git version 2.47.0")), /JUDGE_HOST_GIT/));
// every marked mutant: its filter selects a scenario whose killing checks c.skip below this git version (confirmed by reading the scenarios)
const requiring = { "m188-": "2.38", "m242-": "2.38", "m245-": "2.38", "m252-": "2.38", "m316-": "2.38", "m317-": "2.38", "m1232-": "2.41", "m1242-": "2.38", "m1372-": "2.38" };
for (const [prefix, v] of Object.entries(requiring)) {
  const m = mutants.find((x) => x.id.startsWith(prefix));
  t(`${prefix} requires git >=${v}`, !!m && m.requires?.git === `>=${v}`);
}
const refuted = ["m49-", "m1234-", "m1370-", "m1371-"]; // a killing check runs before the host-capability skip, so these stay runnable on an old git
t("the candidates refuted by reading their scenarios carry no requirement", refuted.every((p) => { const m = mutants.find((x) => x.id.startsWith(p)); return !!m && !m.requires; }));

// A find that matches more than once mutates only the first site, so the intended one is never tested: the runner refuses it.
const fixture = { "a.js": "function one() { guard(); }\nfunction two() { guard(); }\nfunction three() { other(); }\n" };
const readFixture = (rel) => fixture[rel];
const dupFind = { id: "dup", file: "a.js", find: "guard();", replace: "" };
t("the fixture is a real duplicate: the old first-match check (includes) accepts it, two sites match", fixture["a.js"].includes(dupFind.find) && fixture["a.js"].split(dupFind.find).length - 1 === 2);
t("a find matching twice is a problem naming the mutant and the count", JSON.stringify(findMatchProblems(dupFind, readFixture)) === JSON.stringify([{ id: "dup", edit: null, file: "a.js", count: 2 }]) && /NON-UNIQUE FIND dup: 2 match\(es\) in a\.js/.test(describeFindProblem(findMatchProblems(dupFind, readFixture)[0])));
t("a find anchored to its function matches once and is no problem", findMatchProblems({ id: "u", file: "a.js", find: "function two() { guard();", replace: "" }, readFixture).length === 0);
t("a find that matches nothing is a problem with count 0", findMatchProblems({ id: "z", file: "a.js", find: "nope", replace: "" }, readFixture)[0]?.count === 0);
const multi = findMatchProblems({ id: "multi", file: "a.js", edits: [{ find: "other();", replace: "y" }, { find: "guard();", replace: "" }] }, readFixture);
t("each edit of a multi-edit mutant is checked: the one that matches twice is named by its index", multi.length === 1 && multi[0].edit === 1 && multi[0].count === 2);
t("a later edit sees the text an earlier edit produced, so an earlier edit can make a later find unique", findMatchProblems({ id: "seq", file: "a.js", edits: [{ find: "function one() { guard();", replace: "function one() { x();" }, { find: "guard();", replace: "" }] }, readFixture).length === 0);
t("a control mutant has no find to check", findMatchProblems({ id: "c", control: true, file: "index.js", find: "", replace: "" }, () => { throw new Error("must not read"); }).length === 0);
const distRoot = path.join(path.dirname(runner), "..", "..", "packages", "daemon", "dist");
if (fs.existsSync(path.join(distRoot, "index.js"))) {
  const swept = mutants.flatMap((m) => findMatchProblems(m, (rel) => fs.readFileSync(rel.startsWith("bin/") ? path.join(distRoot, "..", "..", "..", rel) : rel.startsWith("fixtures/") ? path.join(distRoot, "..", "..", "..", "judge", rel) : path.join(distRoot, rel), "utf8")));
  t("every registered mutant's find matches exactly once in the built dist", swept.length === 0, swept.map(describeFindProblem).join("\n"));
  const dry = spawnSync(process.execPath, [runner, "--check-finds"], { encoding: "utf8" });
  t("--check-finds exits 0 on the corpus and runs no judge", dry.status === 0 && /every find matches exactly once/.test(dry.stdout) && !/^(OK|BAD) /m.test(dry.stdout), `${dry.status} ${dry.stderr}`);
} else console.log(`SKIP  the corpus uniqueness checks: ${path.join(distRoot, "index.js")} is missing, build the daemon first (pnpm build)`);
t("overlapping matches are counted: \"aa\" occurs twice in \"aaa\"", countMatches("aaa", "aa") === 2 && countMatches("abc", "") === 0 && countMatches("abc", "b") === 1);

// The real runner against a scratch copy of the judge and a fake dist: a duplicated find is refused with exit 2 before anything is copied, on every selection form.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rmst-"));
try {
  const judgeDir = path.join(path.dirname(runner), "..");
  const scratchJudge = path.join(scratch, "judge");
  fs.mkdirSync(path.join(scratchJudge, "mutants"), { recursive: true });
  fs.mkdirSync(path.join(scratchJudge, "fixtures"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "package.json"), path.join(scratchJudge, "package.json"));
  fs.cpSync(path.join(judgeDir, "lib"), path.join(scratchJudge, "lib"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "tools"), path.join(scratchJudge, "tools"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "fixtures", "mutant-verdict"), path.join(scratchJudge, "fixtures", "mutant-verdict"), { recursive: true });
  for (const f of ["cli.mjs", "run-mutants.mjs", "verdict.mjs", "classify.mjs", "confirm.mjs"]) fs.cpSync(path.join(judgeDir, "mutants", f), path.join(scratchJudge, "mutants", f));
  const scratchDist = path.join(scratch, "packages", "daemon", "dist");
  fs.mkdirSync(scratchDist, { recursive: true });
  fs.writeFileSync(path.join(scratchDist, "index.js"), "");
  fs.writeFileSync(path.join(scratchDist, "a.js"), fixture["a.js"]);
  const scratchRunner = path.join(scratchJudge, "mutants", "run-mutants.mjs");
  const useMutants = (list) => fs.writeFileSync(path.join(scratchJudge, "mutants", "mutants.mjs"), `export default ${JSON.stringify(list)};\n`);
  const copies = () => [...fs.readdirSync(path.join(scratch, "packages", "daemon")), ...fs.readdirSync(scratch)].filter((n) => n.startsWith(".judge-mutant"));
  const env = { ...process.env }; delete env.JUDGE_HOST_GIT;
  const runScratch = (...a) => spawnSync(process.execPath, [scratchRunner, ...a], { encoding: "utf8", env });
  const unique = { id: "uniq", file: "a.js", find: "function two() { guard();", replace: "" };
  const multiEdit = { id: "multi", file: "a.js", edits: [{ find: "other();", replace: "y" }, { find: "function one() { guard();", replace: "z" }] };
  useMutants([dupFind]);
  for (const [label, args] of [["unscoped", []], ["--only", ["--only", "dup"]], ["--check-finds", ["--check-finds"]]]) {
    const r = runScratch(...args);
    t(`a duplicated find is refused on ${label}: exit 2, NON-UNIQUE FIND naming the mutant and count, nothing copied or run`, r.status === 2 && /NON-UNIQUE FIND dup: 2 match\(es\) in a\.js/.test(r.stderr) && copies().length === 0 && !/^(OK|BAD) /m.test(r.stdout), `${r.status} ${r.stderr}`);
  }
  useMutants([unique]);
  const ok = runScratch("--check-finds");
  t("a unique find passes --check-finds with exit 0", ok.status === 0 && /1 mutant\(s\): every find matches exactly once/.test(ok.stdout) && copies().length === 0, `${ok.status} ${ok.stderr}`);
  useMutants([multiEdit]);
  const okMulti = runScratch("--check-finds");
  t("a multi-edit mutant whose every find is unique passes --check-finds with exit 0", okMulti.status === 0 && copies().length === 0, `${okMulti.status} ${okMulti.stderr}`);
  useMutants([{ ...multiEdit, edits: [multiEdit.edits[0], { find: "guard();", replace: "" }] }]);
  const badMulti = runScratch("--only", "multi");
  t("a multi-edit mutant with one duplicated edit is refused naming the edit index", badMulti.status === 2 && /NON-UNIQUE FIND multi \(edit 1\): 2 match\(es\)/.test(badMulti.stderr) && copies().length === 0, `${badMulti.status} ${badMulti.stderr}`);
  fs.writeFileSync(path.join(scratchJudge, "fixtures", "other.mjs"), "x\n");
  fs.writeFileSync(path.join(scratchJudge, "fixtures", "fake-claude.mjs"), "x\n");
  useMutants([{ id: "fx-other", file: "fixtures/other.mjs", find: "x", replace: "y" }]);
  const otherFixture = runScratch("--only", "fx-other");
  t("a mutant of a fixture other than fake-claude.mjs is refused with exit 2 naming it, nothing copied or run", otherFixture.status === 2 && /only fixtures\/fake-claude\.mjs is handed.*fx-other: fixtures\/other\.mjs/.test(otherFixture.stderr) && copies().length === 0 && !/^(OK|BAD) /m.test(otherFixture.stdout), `${otherFixture.status} ${otherFixture.stderr}`);
  useMutants([{ id: "fx-multi", file: "a.js", edits: [{ find: "other();", replace: "y" }, { file: "fixtures/other.mjs", find: "x", replace: "y" }] }]);
  const otherEdit = runScratch("--only", "fx-multi");
  t("the same refusal applies to one edit of a multi-edit mutant", otherEdit.status === 2 && /fx-multi: fixtures\/other\.mjs/.test(otherEdit.stderr), `${otherEdit.status} ${otherEdit.stderr}`);
  useMutants([{ id: "fx-fake", file: "fixtures/fake-claude.mjs", find: "x", replace: "y" }]);
  const fakeFixture = runScratch("--check-finds");
  t("control: a mutant of fixtures/fake-claude.mjs is not refused (--check-finds passes)", fakeFixture.status === 0 && /every find matches exactly once/.test(fakeFixture.stdout), `${fakeFixture.status} ${fakeFixture.stderr}`);
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }

const daemonPkg = path.join(path.dirname(runner), "..", "..", "packages", "daemon");
const strayDirs = () => fs.readdirSync(daemonPkg).filter((n) => n.startsWith(".judge-mutant-"));
const withHost = (host, ...a) => spawnSync(process.execPath, [runner, ...a], { encoding: "utf8", env: { ...process.env, JUDGE_HOST_GIT: host } });
const skippedRun = withHost("git version 2.34.1", "--only", "m188-,m242-");
t("on an old git the requirement-marked mutants read SKIPPED (requirement), run nothing, and exit 3", skippedRun.status === 3 && /SKIPPED \(requirement\): needs git >=2.38, this host has 2.34/.test(skippedRun.stdout) && !/^(OK|BAD) /m.test(skippedRun.stdout) && /0 skipped \(platform\), 2 skipped \(requirement\)/.test(skippedRun.stdout) && /0\/0 mutants killed/.test(skippedRun.stdout) && !/SURVIVED/.test(skippedRun.stdout), `${skippedRun.status} ${skippedRun.stdout}`);

// JUDGE_HOST_GIT is a simulation: a mutant that would really run on it is refused before anything is copied (a regression in the skip logic exits 2, it never starts a real mutant)
const before = strayDirs().length;
const modern = withHost("2.47", "--only", "m188-");
t("a simulated host that would run a real mutant exits 2 naming it, runs and copies nothing", modern.status === 2 && /JUDGE_HOST_GIT simulates a host; refusing to run a real mutant \(m188-/.test(modern.stderr) && !/^(OK|BAD) /m.test(modern.stdout) && strayDirs().length === before, `${modern.status} ${modern.stderr}`);
for (const [label, host] of [["empty", ""], ["unparseable", "abc"]]) {
  const r = withHost(host, "--only", "m188-");
  t(`an ${label} JUDGE_HOST_GIT exits 2 before any mutant runs`, r.status === 2 && /JUDGE_HOST_GIT is not a git version/.test(r.stderr) && !/^(OK|BAD) /m.test(r.stdout) && strayDirs().length === before, `${r.status} ${r.stderr}`);
}
const noGitEnv = { ...process.env, PATH: "" };
delete noGitEnv.JUDGE_HOST_GIT; delete noGitEnv.Path;
if (spawnSync("git", ["--version"], { env: noGitEnv }).status === 0) t("the no-git environment really has no runnable git (else the next case would start a real mutant)", false);
else {
  const noGit = spawnSync(process.execPath, [runner, "--only", "m188-"], { encoding: "utf8", env: noGitEnv });
  t("a real host with no runnable git exits 2 instead of skipping", noGit.status === 2 && /cannot probe the host git/.test(noGit.stderr) && !/SKIPPED/.test(noGit.stdout) && strayDirs().length === before, `${noGit.status} ${noGit.stderr}`);
}

process.exit(failures ? 1 : 0);
