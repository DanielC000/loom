// Usage: node judge/ci/collect.mjs <downloaded-dir> <dest-dir> (--snapshot <snapshot sha> | --tree <source tree sha>) [--remote <ssh host>]
// --remote <host> (a ssh-run box leg): that host's address (`ssh -G`, plus JUDGE_SCRUB_EXTRA_HOSTS) and login user (`id -un`, plus JUDGE_SCRUB_BARE_NAMES) may appear in no collected file; exit 2 when they cannot be read.
// Run by a worker after `gh run download`. Re-checks the logs (check-public.mjs), requires every job's provenance to name the expected SOURCE tree, then copies
// the logs, keeping each file's path relative to <downloaded-dir>, into <dest-dir> (a judge/runs/<id>/ folder; an existing destination file is refused, never overwritten)
// and writes SUMMARY.txt: what was run (mode, chunks or mutants, coverage), then one line per job with its EXIT= verdict, image and tool versions.
// --snapshot (a judge-run snapshot made here by make-snapshot.mjs): the source tip and tree are read from the snapshot's run-request.json and checked against this
// repository (the tip exists, its tree matches, the snapshot differs from it only by that file), every job's own checked-out TREE must equal the snapshot's, and the
// request is planned again: every planned job must be present (provenance and log) and no other job may be.
// --tree (a ssh-run box has no .git, and no request here): only the source tree the box was told it ran is compared (an attested value, not a measured one), and
// SUMMARY.txt says completeness is unchecked.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extraBareNames, extraHosts, mangledBareNames, mangledExtraHosts } from "../lib/scrub.mjs";
import { remoteIdentity } from "../lib/ssh.mjs";
import { canonicalJson } from "./job-json.mjs";
import { cargoFailedTests, cargoLogProblems, cargoTotals } from "./cargo-log.mjs";
import { filesUnder, publicProblems } from "./check-public.mjs";
import { MAX_PATH_CHARS, overLimit, trackedForm } from "./path-limit.mjs";
import { REQUEST_FILE, planMatrix, validateRequest } from "./request.mjs";

const argv = process.argv.slice(2);
const requestAt = argv.indexOf("--request");
const requestFile = requestAt < 0 ? undefined : argv.splice(requestAt, 2)[1];
const expectOsAt = argv.indexOf("--expect-os");
const expectOsArg = expectOsAt < 0 ? undefined : argv.splice(expectOsAt, 2)[1];
const [src, dest, flag, value, remoteFlag, remote, ...extra] = argv;
if (!src || !dest || !["--snapshot", "--tree"].includes(flag) || !/^[0-9a-f]{40}$/.test(value ?? "") || extra.length || (expectOsAt >= 0 && (requestAt < 0 || !/^[a-z]+(,[a-z]+)*$/.test(expectOsArg ?? ""))) || (requestAt >= 0 && (!requestFile || requestFile.startsWith("-") || flag !== "--tree")) || (remoteFlag !== undefined && (remoteFlag !== "--remote" || !remote || remote.startsWith("-")))) { console.error("usage: collect.mjs <downloaded-dir> <dest-dir> (--snapshot <sha> | --tree <source tree sha>) [--remote <ssh host>] [--request <request.json> (with --tree only) [--expect-os <os,os> (with --request only: the OSes whose cargo job must show every expected test)]]"); process.exit(2); }
/** The scope lines SUMMARY.txt opens with: what the request asked for and how much of it that covers. */
let expectOses;
const scopeOf = (request, planned) => {
  const scope = [];
  scope.push(`mode=${request.mode}`, `tag=${request.tag}`, `oses=${request.oses.join(",")}`);
  if (request.mode === "full") scope.push(...(request.target === undefined ? [] : [`target=${request.target}`]), `shards=${request.shards}`, `chunksRun=${[...new Set(planned.map((j) => j.shard))].sort((a, b) => a - b).join(",")}`, `coverage=${request.chunks === undefined ? "every chunk" : "PARTIAL, chunks listed in the request only"}`);
  else if (request.mode === "cargo") scope.push(request.workspace ? "workspace=true" : `packages=${request.packages.join(",")}`, "locked=true", `testFilter=${(request.testFilter ?? []).join(",") || "none"}`, `expectTests=${(request.expectTests ?? []).join(",") || "none"}`, `expectOses=${(expectOses ?? request.oses).join(",")}${expectOsArg ? " (collect flag --expect-os)" : ""}`, `coverage=${request.workspace && !request.testFilter ? "the whole workspace" : "PARTIAL, the listed packages or filter only"}`);
  else if (request.mode === "scenarios") scope.push(`target=${request.target}`, `scenarios=${request.scenarios.join(",")}`, "coverage=PARTIAL, the listed scenarios only");
  else scope.push(`mutantsRun=${[...new Set(planned.map((j) => j.mutant))].join(",")}`, "coverage=PARTIAL, the listed mutants only");
  return scope;
};
const mangledHosts = mangledExtraHosts() ?? mangledBareNames();
if (mangledHosts) { console.error(`collect: ${mangledHosts}`); process.exit(2); }
const id = remote ? remoteIdentity(remote) : { hosts: extraHosts(), names: extraBareNames() };
if (!id) { console.error(`collect: cannot read the address or login user of ${remote}; refusing to collect its logs without them`); process.exit(2); }
if (fs.existsSync(path.join(src, "RAM-REAPED.txt"))) { console.error("collect: ssh-run left RAM-REAPED.txt: the box's RAM backstop ABORTED this run, nothing was judged, and it is never a pass"); process.exit(1); }
const git = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const real = fs.realpathSync.native;
const repoContaining = (target) => {
  const abs = path.resolve(target);
  let dir = abs;
  while (!fs.existsSync(dir)) {
    if (path.dirname(dir) === dir) return null;
    dir = path.dirname(dir);
  }
  const realDest = path.join(real(dir), path.relative(dir, abs));
  try { return { toplevel: real(git("-C", dir, "rev-parse", "--show-toplevel")), commonDir: real(git("-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir")), realDest }; } catch { return null; }
};

const problems = publicProblems(src, undefined, id.hosts, id.names);
let sourceTree = value;
let snapshotTree = null;
let planned = null;
let skipPreflight = false;
let request = null;
const scope = [];
if (flag === "--snapshot") {
  try {
    request = JSON.parse(git("show", `${value}:${REQUEST_FILE}`));
    expectOses = request.expectOses;
    planned = planMatrix(request).include;
    scope.push(...scopeOf(request, planned));
    sourceTree = request.sourceTree;
    skipPreflight = request.skipPreflight === true;
    snapshotTree = git("rev-parse", `${value}^{tree}`);
    if (git("rev-parse", `${request.sourceTip}^{tree}`) !== sourceTree) problems.push("the request's sourceTree is not its sourceTip's tree");
    if (git("diff-tree", "-r", "--name-status", request.sourceTip, value) !== `A\t${REQUEST_FILE}`) problems.push(`the snapshot differs from its source tip by more than ${REQUEST_FILE}`);
  } catch (e) { problems.push(`cannot verify snapshot ${value} in this repository: ${String(e.stderr ?? e.message).trim()}`); }
}
else if (requestFile) {
  try {
    request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
    const refused = validateRequest(request);
    if (refused.length) throw new Error(`refused ${requestFile}: ${refused.join("; ")}`);
    if (request.sourceTree !== sourceTree) throw new Error("the request must carry the sourceTree and it must be the --tree value (a request without one is tied to nothing that ran)");
    if (request.expectOses !== undefined) throw new Error("expectOses is a collect-only choice here: pass --expect-os, never edit the request");
    expectOses = expectOsArg?.split(",");
    if (expectOses && (request.expectTests === undefined || expectOses.some((o) => !request.oses.includes(o)))) throw new Error("--expect-os needs expectTests and names only OSes of the request");
    planned = planMatrix(request).include;
    scope.push(...scopeOf(request, planned), "requestFile=given with --request: the plan and the cargo checks come from that file, the snapshot itself was not checked");
    skipPreflight = request.skipPreflight === true;
  } catch (e) { problems.push(`cannot use --request ${requestFile}: ${e.message}`); }
}
const prov = filesUnder(src).filter((f) => f.endsWith("-provenance.txt"));
if (!prov.length) problems.push("no *-provenance.txt file");
const parse = (f) => Object.fromEntries(fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const summary = [];
const seen = new Set();
const BUILT = /(^|[\\/])target[\\/]debug[\\/]loom(\.exe)?$/;
const incomplete = [];
const cargoUnchecked = [];
const daemonUnchecked = [];
for (const f of prov) {
  const p = parse(f);
  if (p.job !== path.basename(f).replace(/-provenance\.txt$/, "")) problems.push(`${path.basename(f)}: names job ${p.job}`);
  if (seen.has(p.job)) problems.push(`job ${p.job} appears twice`);
  seen.add(p.job);
  if (planned && !planned.some((j) => j.name === p.job)) problems.push(`job ${p.job} is not in the snapshot's plan`);
  const plannedJob = planned?.find((j) => j.name === p.job);
  if (plannedJob && p.jobJson !== canonicalJson(plannedJob)) problems.push(`job ${p.job}: the job the runner received is not the planned one (received ${p.jobJson}, planned ${canonicalJson(plannedJob)}), so its log is not a run of this request`);
  if (p.sourceTree !== sourceTree) problems.push(`${path.basename(f)}: source tree ${p.sourceTree} is not the expected ${sourceTree}`);
  if (snapshotTree && p.tree !== snapshotTree) problems.push(`${path.basename(f)}: checked-out tree ${p.tree} is not the snapshot's ${snapshotTree}`);
  const log = f.replace(/-provenance\.txt$/, ".txt");
  if (!fs.existsSync(log)) problems.push(`job ${p.job} has no log`);
  const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : null;
  const exit = text === null ? "no-log" : /^EXIT=(\d+)/m.exec(text)?.[1] ?? "missing";
  if (text !== null && exit === "missing") problems.push(`job ${p.job} never finished: its log has no EXIT= line`);
  if (text !== null && /^RUN-(INTERRUPTED|TIMEOUT)/m.test(text)) incomplete.push(p.job);
  const recorded = (() => { try { const j = JSON.parse(p.jobJson); return j && ["cargo", "scenarios"].includes(j.kind) && j.name === p.job ? j : undefined; } catch { return undefined; } })();
  const job = planned ? planned.find((j) => j.name === p.job) : recorded;
  const declaredKind = (() => { try { return JSON.parse(p.jobJson)?.kind; } catch { return undefined; } })();
  if (!planned && !recorded) { if (declaredKind === "cargo" || (declaredKind === undefined && /-cargo$/.test(p.job))) cargoUnchecked.push(p.job); else if (declaredKind === "scenarios" || (declaredKind === undefined && /-scenarios$/.test(p.job))) daemonUnchecked.push(p.job); }
  if (job?.kind === "chunk" && job.shard === 0 && !skipPreflight) {
    const pre = f.replace(/-provenance\.txt$/, "-preflight.txt");
    if (!fs.existsSync(pre)) problems.push(`job ${p.job} has no preflight log`);
    else if (!/^EXIT=\d+/m.test(fs.readFileSync(pre, "utf8"))) problems.push(`job ${p.job}: the preflight never finished (no EXIT= line)`);
  }
  let tests = "";
  if (job?.kind === "cargo" && text !== null) {
    // a job the hard cap killed is already flagged incomplete below and collected for its log; its missing test result line is not a second problem
    const expected = request && (expectOses === undefined || expectOses.includes(job.os)) ? request.expectTests : [];
    if (!incomplete.includes(p.job)) for (const m of cargoLogProblems(text, expected)) problems.push(`job ${p.job}: ${m}`);
    const totals = cargoTotals(text);
    if (totals) tests = `\ttests=${totals.passed} passed, ${totals.failed} failed, ${totals.ignored} ignored${exit !== "0" && !totals.failed && !incomplete.includes(p.job) ? `\tABORTED=EXIT!=0 with 0 FAILED: a test binary crashed or aborted` : ""}${totals.failed ? `\tfailedTests=${cargoFailedTests(text).join(",")}` : ""}\tfileSymlink=${p.fileSymlink ?? "unrecorded"}\tdirSymlink=${p.dirSymlink ?? "unrecorded"}\tjunction=${p.junction ?? "unrecorded"}`;
  }
  const namesDaemon = job?.kind === "scenarios" || (job?.kind === "chunk" && job.target !== undefined);
  if (namesDaemon && text !== null && !incomplete.includes(p.job)) {
    const named = /^judge: target=(\S+) elements=(\d+) daemon=(.*)$/m.exec(text);
    if (!named) problems.push(`job ${p.job}: its log never names the daemon it judged (no "judge: target=... elements=... daemon=..." line)`);
    else if (job.target === "rust" && !(named[1] === "rust" && named[2] === "1" && BUILT.test(named[3].trim()))) problems.push(`job ${p.job}: a target-rust job must judge the built target/debug/loom binary, its log names target=${named[1]} elements=${named[2]} daemon=${named[3]}`);
    else if (job.target === "ts" && (named[1] !== "unset" || named[3].split(" ").some((e) => BUILT.test(e)))) problems.push(`job ${p.job}: a target-ts job must judge the TS daemon, its log names target=${named[1]} elements=${named[2]} daemon=${named[3]}`);
  }
  if (namesDaemon && job.target === "rust") {
    const build = f.replace(/-provenance\.txt$/, "-build.txt");
    if (!fs.existsSync(build)) problems.push(`job ${p.job} has no cargo build log`);
    else if (!/^EXIT=\d+/m.test(fs.readFileSync(build, "utf8"))) problems.push(`job ${p.job}: the cargo build never finished (no EXIT= line)`);
  }
  summary.push(`${p.job}\tEXIT=${exit}${tests}\timage=${p.imageOs ?? p.distro}/${p.imageVersion}\t${p.git}\tnode ${p.node}\tpnpm ${p.pnpm}\tsourceTip=${p.sourceTip}\trun=${p.runId}.${p.runAttempt}`);
}
const files = filesUnder(src);
for (const j of planned ?? []) {
  if (!seen.has(j.name)) problems.push(`planned job ${j.name} has no provenance`);
}
if (planned) for (const f of files) if (!planned.some((j) => path.relative(src, f).split(path.sep)[0] === `judge-${j.name}`)) problems.push(`${path.relative(src, f)} is not under a planned job's judge-<name>/ folder`);
const targets = files.map((f) => path.join(dest, path.relative(src, f)));
for (const t of [...targets, path.join(dest, "SUMMARY.txt")]) if (fs.existsSync(t)) problems.push(`${t} already exists; refusing to overwrite`);
if (new Set(targets).size !== targets.length) problems.push("two files map to the same destination");
const inRepo = repoContaining(dest);
const cwdRepo = repoContaining(".");
// Only a destination inside the repository collect runs against (a linked worktree of it included: same common dir) is refused; another repo or none (a --tree run outside any checkout included) draws the warning.
const inThisRepo = inRepo && cwdRepo && inRepo.commonDir === cwdRepo.commonDir;
const relFiles = [...files.map((f) => path.relative(src, f)), "SUMMARY.txt"];
if (inThisRepo) {
  const long = overLimit(relFiles.map((r) => trackedForm(path.relative(inRepo.toplevel, inRepo.realDest), r)));
  if (long.length) problems.push(`${long.length} destination path(s) over ${MAX_PATH_CHARS} characters, which a GitHub Windows checkout cannot hold; collect outside the repository, then re-home the logs under a short folder (e.g. <run>/gh-win/m<num>/) with a mapping README:\n  ${long.join("\n  ")}`);
} else {
  const long = overLimit(relFiles.map((r) => trackedForm("judge/runs", path.basename(path.resolve(dest)), r)));
  if (long.length) console.error(`collect: WARNING ${long.length} file(s) would be over ${MAX_PATH_CHARS} characters under judge/runs/${path.basename(path.resolve(dest))}/; re-home them under short names before committing:\n  ${long.join("\n  ")}`);
}
if (problems.length) { for (const m of problems) console.error(`collect: ${m}`); process.exit(1); }
files.forEach((f, i) => { fs.mkdirSync(path.dirname(targets[i]), { recursive: true }); fs.copyFileSync(f, targets[i], fs.constants.COPYFILE_EXCL); });
const header = [`sourceTree=${sourceTree}`, ...(snapshotTree ? [`snapshotTree=${snapshotTree}`] : []), ...(planned ? [`jobsPlanned=${planned.length}`, ...scope, incomplete.length ? `complete=NO, interrupted or timed out: ${incomplete.sort().join(",")}; cite no judge verdict from this run` : "complete=yes"] : ["completeness=UNCHECKED, a --tree run has no request to plan from"]), cargoUnchecked.length ? `cargoChecks=NOT RUN for ${cargoUnchecked.sort().join(",")}: no recorded job and no --request, so the cargo logs were not read; cite no test result from them` : "cargoChecks=n/a", daemonUnchecked.length ? `daemonChecks=NOT RUN for ${daemonUnchecked.sort().join(",")}: no recorded job and no --request, so the judged daemon was not checked; cite no scenario result from them` : "daemonChecks=n/a", files.some((f) => f.endsWith("-preflight.txt")) ? "preflight=ran" : "preflight=NOT RUN, chunk 0 is not in this run (a chunk subset without chunk 0 skips it)"];
fs.writeFileSync(path.join(dest, "SUMMARY.txt"), `${[...header, ...summary.sort()].join("\n")}\n`);
console.log([`collected ${files.length} files into ${dest}`, ...summary].join("\n"));
if (incomplete.length) { console.error(`collect: INCOMPLETE run, interrupted or timed out: ${incomplete.join(",")}`); process.exit(1); }
