// Usage: node judge/ci/selftest.mjs
// Regression tests for the publishing gate (request.mjs, check-public.mjs, collect.mjs, make-snapshot.mjs): each refusal is asserted, so removing a check turns a line red.
// No network, no push; every repository and download folder is a throwaway directory under $LOOM_SCRATCH_DIR (else the OS temp dir), removed at the end.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAllowances, publicProblems, treeProblems } from "./check-public.mjs";
import { filterJobs, lanesFor, parseSshRunArgs, runLanesFor, runPlan, shapeJobs } from "./box-args.mjs";
import { MAX_PATH_CHARS } from "./path-limit.mjs";
import { canonicalJson } from "./job-json.mjs";
import { planMatrix, validateRequest } from "./request.mjs";
import mutantsList from "../mutants/mutants.mjs";
import { finalExit, parseArgs, scenarioFilterOf, summarizeRows } from "../mutants/cli.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(process.env.LOOM_SCRATCH_DIR ?? os.tmpdir(), "judge-ci-selftest-"));
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`); };
const refuses = (req) => validateRequest(req).length > 0;
const plans = (req) => { try { planMatrix(req); return true; } catch { return false; } };
const git = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, encoding: "utf8" });
const node = (script, args, cwd, env = {}) => spawnSync(process.execPath, [path.join(here, script), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const HOST = "192.0.2.7";
// a made-up user name stands for the box's; the real one is never written here
const BOX_USER = "quentin";

try {
  // request validation
  const full = { mode: "full", oses: ["linux", "windows"], shards: 4, tag: "t" };
  check("request: a valid full request is accepted", !refuses(full));
  check("request: unknown key refused", refuses({ ...full, extra: 1 }));
  check("request: prototype key as an os refused (toString)", refuses({ ...full, oses: ["toString"] }));
  check("request: prototype key as an os refused (__proto__)", refuses({ ...full, oses: ["__proto__"] }));
  check("request: chunks without 0 refused", refuses({ ...full, chunks: [1, 2] }));
  check("request: chunks without 0 accepted with skipPreflight", !refuses({ ...full, chunks: [1, 2], skipPreflight: true }));
  check("request: skipPreflight with chunks containing 0 refused", refuses({ ...full, chunks: [0, 1], skipPreflight: true }));
  check("request: skipPreflight false refused", refuses({ ...full, chunks: [0], skipPreflight: false }));
  check("request: skipPreflight without chunks refused", refuses({ ...full, skipPreflight: true }));
  check("request: shards in mutants mode refused", refuses({ mode: "mutants", oses: ["linux"], mutants: ["m232-clear-by-id-drops-the-id"], shards: 2, tag: "t" }));
  check("request: bad tag refused", refuses({ ...full, tag: "a/b" }));
  check("request: repeated os refused", refuses({ ...full, oses: ["linux", "linux"] }));
  const one = { mode: "mutants", oses: ["linux"], mutants: ["m232-clear-by-id-drops-the-id"], tag: "t" };
  check("plan: an exact mutant id plans (control + 1)", plans(one) && planMatrix(one).include.length === 2);
  check("plan: a bare prefix without * matches nothing", !plans({ ...one, mutants: ["m232"] }));
  check("plan: prefix* expands to the whole family, not a substring match", planMatrix({ ...one, mutants: ["m232*"] }).include.length === 12);
  check("plan: a mutants request with no mutant runnable on a requested OS refused", !plans({ ...one, oses: ["windows", "linux"], mutants: ["m766-daemon-env-token-not-scrubbed"] }));

  // the control runs the union of the requested mutants' scenarios, never more
  const listed = (filter) => new Set(node("../run.mjs", ["--list", ...(filter ? ["--filter", filter] : [])], here).stdout.split(/\r?\n/).filter(Boolean).map((l) => l.split("\t")[0]));
  const ctl = (req) => planMatrix(req).include.find((j) => j.mutant === "m00-control-identity");
  const two = { ...one, mutants: ["m10-hook-token-is-mcp-token", "m11-done-allowed-with-queued-direction"] };
  const own = (id) => mutantsList.find((m) => m.id === id).filter;
  const union = new Set([...listed(own(two.mutants[0])), ...listed(own(two.mutants[1]))]);
  const control = listed(ctl(two).controlFilter);
  check("control: two filtered mutants plan a control over exactly the union of their own scenario filters", union.size > 1 && control.size === union.size && [...control].every((id) => union.has(id)), `${control.size} vs ${union.size}`);
  check("control: far fewer scenarios than the whole judge", control.size < listed(null).size / 4);
  check("control: a mutant that runs unfiltered keeps the whole-judge control", ctl({ ...one, mutants: [...two.mutants, "m01-loopback-guard-off"] }).controlFilter === undefined);
  check("control: wholeControl true keeps the whole-judge control", ctl({ ...two, wholeControl: true }).controlFilter === undefined);
  check("control: wholeControl must be a boolean, and is for mutants mode only", refuses({ ...two, wholeControl: "yes" }) && refuses({ ...full, wholeControl: true }) && !refuses({ ...two, wholeControl: false }));
  check("control: run-job hands the control's filter to run-mutants, which parses it", /--control-filter/.test(fs.readFileSync(path.join(here, "job-steps.mjs"), "utf8")) && parseArgs(["--control-filter", "a,b"]).controlFilter === "a,b");
  const fam = { ...one, mutants: ["m247-quarantine-family-control", "m229-quarantined-refusal-is-cached"] };
  const famJobs = planMatrix(fam).include;
  const filterOfJob = (j) => scenarioFilterOf(mutantsList.find((m) => m.id === j.mutant), j.controlFilter);
  const famOf = (id) => famJobs.find((j) => j.mutant === id);
  check("control: the identity control takes the union of the non-control mutants' filters, not repeating a family control's", filterOfJob(famOf("m00-control-identity")) === "merge-quarantine-raise-refuse-and-clear", filterOfJob(famOf("m00-control-identity")));
  const onlyFam = planMatrix({ ...one, mutants: ["m247-quarantine-family-control"] }).include.find((j) => j.mutant === "m00-control-identity");
  check("control: with only a family control requested, the identity control takes its filter and never the whole judge", onlyFam.controlFilter === "merge-quarantine-");
  const runMutantsSrc = fs.readFileSync(path.join(here, "..", "mutants", "run-mutants.mjs"), "utf8");
  check("control: run-mutants picks each mutant's judge filter through scenarioFilterOf with the control filter, and uses nothing else", /const scenarioFilter = \(m\) => scenarioFilterOf\(m, parsed\.controlFilter\);/.test(runMutantsSrc) && /"--mutant-run", \.\.\.\(scenarioFilter\(m\) \? \["--filter", scenarioFilter\(m\)\]/.test(runMutantsSrc) && !/\bm\.filter\b/.test(runMutantsSrc));
  check("control: a family control keeps its own filter, and gets no control filter", filterOfJob(famOf("m247-quarantine-family-control")) === "merge-quarantine-" && famOf("m247-quarantine-family-control").controlFilter === undefined);
  check("control: an ordinary mutant keeps its own filter", filterOfJob(famOf("m229-quarantined-refusal-is-cached")) === "merge-quarantine-raise-refuse-and-clear");
  const a6Ids = mutantsList.filter((m) => /^m41(7[1-9]|8\d|9[0-2])-/.test(m.id)).map((m) => m.id);
  const a6 = planMatrix({ ...one, mutants: [...a6Ids.map((id) => id.slice(0, 5) + "*"), "m4199*"] }).include;
  const a6Own = (id) => mutantsList.find((m) => m.id === id).filter;
  const a6Union = new Set(a6Ids.flatMap((id) => a6Own(id).split(",")));
  const a6Control = a6.find((j) => j.mutant === "m00-control-identity");
  const a6Family = a6.find((j) => j.mutant.startsWith("m4199-"));
  check("control: an a6-shaped request (22 filtered mutants of five families plus their family control) plans 24 jobs", a6Ids.length === 22 && a6.length === 24, `${a6Ids.length} mutants, ${a6.length} jobs`);
  check("control: its identity control runs exactly the union of the five a6 scenario filters, never the whole judge", a6Union.size === 5 && new Set(a6Control.controlFilter?.split(",")).size === 5 && a6Control.controlFilter.split(",").every((f) => a6Union.has(f)), String(a6Control.controlFilter));
  check("control: no job of the a6-shaped request runs unfiltered, and only the identity control gets a control filter", a6.every((j) => (j.mutant === "m00-control-identity") === (j.controlFilter !== undefined) && (j.controlFilter !== undefined || a6Own(j.mutant))));
  check("control: the a6 family control keeps its own filter, the same five scenarios, and gets no control filter", a6Family.controlFilter === undefined && a6Own(a6Family.mutant).split(",").length === 5 && a6Own(a6Family.mutant).split(",").every((f) => a6Union.has(f)));
  check("verdict (existing code, not this card's): an identity control that is not green makes the exit 1", finalExit({ ran: 3, allOk: summarizeRows([{ id: "m00", control: true, ok: false }, { id: "m10", ok: true }]).controlText === "green" }) === 1);

  // check-public
  const pub = path.join(tmp, "pub");
  write(path.join(pub, "a.txt"), "clean\n");
  check("check-public: a clean directory passes", publicProblems(pub, "secret-word").length === 0);
  const utf8 = path.join(tmp, "pub8"); write(path.join(utf8, "a.txt"), "xx SECRET-Word xx\n");
  check("check-public: a UTF-8 hit refused", publicProblems(utf8, "secret-word").length > 0);
  const u16 = path.join(tmp, "pub16"); write(path.join(u16, "a.txt"), Buffer.from("xx CAFÉ-Word xx\n", "utf16le"));
  check("check-public: a UTF-16LE hit refused", publicProblems(u16, "café-word").length > 0);
  const nul = path.join(tmp, "pubnul"); write(path.join(nul, "a.txt"), Buffer.from("xx s\0e\0c\0r\0e\0t\0-word xx"));
  const odd = path.join(tmp, "pubodd"); write(path.join(odd, "a.txt"), Buffer.concat([Buffer.from("x"), Buffer.from("xx CAFÉ-Word xx\n", "utf16le")]));
  check("check-public: an odd-offset UTF-16LE hit refused", publicProblems(odd, "café-word").length > 0);
  check("check-public: a NUL-interleaved hit refused", publicProblems(nul, "secret-word").length > 0);
  const bin = path.join(tmp, "pubbin"); write(path.join(bin, "a.bin"), "x");
  check("check-public: a non .txt/.json file refused", publicProblems(bin, "").length > 0);
  const marker = path.join(tmp, "pubmark"); write(path.join(marker, "a.txt"), "ok\nSCRUB-REFUSED something\n");
  check("check-public: a scrub refusal line refused", publicProblems(marker, "").length > 0);
  check("check-public: an empty directory refused", publicProblems(fs.mkdirSync(path.join(tmp, "empty")) ?? path.join(tmp, "empty"), "").length > 0);
  // an RFC 5737 documentation address stands for the laptop's; the warning's words are joined so this file never carries them whole
  const khWord = ["Permanently", "added"].join(" ");
  const kh = (h) => `Warning: ${khWord} '${h}' (ED25519) to the list of known hosts.\n`;
  const pubDir = (name, content) => { const d = path.join(tmp, name); write(path.join(d, "a.txt"), content); return d; };
  check("check-public: ssh's known-hosts warning is refused whatever address it names", [HOST, "198.51.100.4", "box.example.test"].every((h) => publicProblems(pubDir("pub-kh", kh(h)), "", []).some((p) => /known-hosts warning/.test(p))));
  check("check-public: a configured host address is refused in UTF-8 and UTF-16LE, and never echoed", publicProblems(pubDir("pub-host", `connect ${HOST} ok\n`), "", [HOST]).some((p) => /JUDGE_SCRUB_EXTRA_HOSTS/.test(p) && !p.includes(HOST)) && publicProblems((() => { const d = path.join(tmp, "pub-host16"); write(path.join(d, "a.txt"), Buffer.from(`connect ${HOST} ok\n`, "utf16le")); return d; })(), "", [HOST]).length > 0);
  const cliPub = (env) => node("check-public.mjs", [pubDir("pub-cli", "clean\n")], tmp, env);
  check("check-public CLI: a malformed JUDGE_SCRUB_EXTRA_HOSTS is refused with exit 2 and not echoed, a good one passes", cliPub({ JUDGE_SCRUB_EXTRA_HOSTS: `${HOST} 192.0.2.8` }).status === 2 && !cliPub({ JUDGE_SCRUB_EXTRA_HOSTS: `${HOST} 192.0.2.8` }).stderr.includes(HOST) && cliPub({ JUDGE_SCRUB_EXTRA_HOSTS: HOST }).status === 0);
  check("check-public: controls: no host configured, a longer address, and an unrelated 'added' line are all clean", publicProblems(pubDir("pub-nohost", `connect ${HOST} ok\n`), "", []).length === 0 && publicProblems(pubDir("pub-longer", `connect ${HOST}0 ok\n`), "", [HOST]).length === 0 && publicProblems(pubDir("pub-added", "3 files added\n"), "", [HOST]).length === 0);

  // a throwaway repository: a tip commit, and snapshots made from it
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  write(path.join(repo, "a.txt"), "tip\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "tip");
  const tip = git(repo, "rev-parse", "HEAD").stdout.trim();
  const requestFile = path.join(tmp, "request.json");
  write(requestFile, JSON.stringify({ mode: "full", oses: ["linux", "windows"], shards: 2, tag: "selftest" }));
  const signing = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "commit.gpgsign", GIT_CONFIG_VALUE_0: "true", GIT_CONFIG_KEY_1: "gpg.program", GIT_CONFIG_VALUE_1: "false", TZ: "UTC-1" };
  const made = node("make-snapshot.mjs", [tip, requestFile, "judge-run/selftest"], repo, signing);
  const field = (k) => new RegExp(`^${k}=(\\S+)`, "m").exec(made.stdout)?.[1];
  const snap = field("snapshot");
  const snapTree = field("snapshotTree");
  const sourceTree = field("sourceTree");
  check("make-snapshot: builds the snapshot", made.status === 0 && /^[0-9a-f]{40}$/.test(snap ?? ""), made.stderr);
  check("make-snapshot: the commit is parentless", git(repo, "rev-list", "--parents", "-n1", snap).stdout.trim() === snap);
  check("make-snapshot: differs from the tip by the request file only", git(repo, "diff-tree", "-r", "--name-status", tip, snap).stdout.trim() === "A\tjudge/ci/run-request.json");
  check("make-snapshot: author and committer dates are +0000", /\+0000$/.test(git(repo, "log", "-1", "--format=%ad", "--date=raw", snap).stdout.trim()) && /\+0000$/.test(git(repo, "log", "-1", "--format=%cd", "--date=raw", snap).stdout.trim()));
  check("make-snapshot: not signed", !/gpgsig/.test(git(repo, "cat-file", "-p", snap).stdout));
  check("make-snapshot: an existing branch refused", node("make-snapshot.mjs", [tip, requestFile, "judge-run/selftest"], repo).status === 2);
  const carries = path.join(tmp, "carries.json");
  write(carries, JSON.stringify({ mode: "full", oses: ["linux"], shards: 2, tag: "x", sourceTip: tip, sourceTree }));
  check("make-snapshot: a request carrying sourceTip refused", node("make-snapshot.mjs", [tip, carries, "judge-run/other"], repo).status === 2);
  write(path.join(repo, "judge/ci/run-request.json"), "{}");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "has request file");
  const tip2 = git(repo, "rev-parse", "HEAD").stdout.trim();
  check("make-snapshot: a tip that already holds the request file refused (no second file name may change)", node("make-snapshot.mjs", [tip2, requestFile, "judge-run/other"], repo).status === 2);
  check("make-snapshot: a refusal leaves no branch behind", git(repo, "branch", "--list", "judge-run/other").stdout.trim() === "");

  // collect
  const planned = planMatrix({ mode: "full", oses: ["linux", "windows"], shards: 2 }).include;
  const jobs = planned.map((j) => j.name);
  const download = (name, { omit = [], extra = [], tree = snapTree, srcTree = sourceTree, noLog = [], shared = true, logs = {}, preflight = {}, stray = false } = {}) => {
    const dl = path.join(tmp, name);
    for (const j of [...jobs.filter((x) => !omit.includes(x)), ...extra]) {
      const prov = { job: j, jobJson: canonicalJson(planned.find((x) => x.name === j)), sourceTree: srcTree, tree, git: "git version 2", node: "v22", pnpm: "10", sourceTip: tip, runId: "1", runAttempt: "1", imageOs: "x", imageVersion: "1" };
      write(path.join(dl, `judge-${j}`, `${j}-provenance.txt`), `${Object.entries(prov).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
      if (!noLog.includes(j)) write(path.join(dl, `judge-${j}`, `${j}.txt`), logs[j] ?? "EXIT=0\n");
      if (/-chunk-0-of-/.test(j) && preflight[j] !== null) write(path.join(dl, `judge-${j}`, `${j}-preflight.txt`), preflight[j] ?? "EXIT=0\n");
      if (shared) write(path.join(dl, `judge-${j}`, "shared.txt"), `from ${j}\n`);
    }
    if (stray) write(path.join(dl, "stray.txt"), "no provenance\n");
    return dl;
  };
  const collect = (dl, dest, ...args) => node("collect.mjs", [dl, path.join(tmp, dest), ...(args.length ? args : ["--snapshot", snap])], repo);
  const ok = collect(download("dl-ok"), "dest-ok");
  const files = fs.existsSync(path.join(tmp, "dest-ok")) ? fs.readdirSync(path.join(tmp, "dest-ok"), { recursive: true, withFileTypes: true }).filter((d) => d.isFile()) : [];
  check("collect: a complete run is collected", ok.status === 0, ok.stderr);
  const reapedDl = download("dl-reaped");
  write(path.join(reapedDl, "RAM-REAPED.txt"), "aborted\n");
  const reaped = collect(reapedDl, "dest-reaped");
  check("collect: a run the box's RAM backstop aborted is refused, never collected as a pass", reaped.status === 1 && /ABORTED this run/.test(reaped.stderr) && !fs.existsSync(path.join(tmp, "dest-reaped")), reaped.stderr);
  check("collect: same-named files of different jobs both survive", files.filter((d) => d.name === "shared.txt").length === jobs.length, `${files.length} files`);
  const summary = fs.existsSync(path.join(tmp, "dest-ok", "SUMMARY.txt")) ? fs.readFileSync(path.join(tmp, "dest-ok", "SUMMARY.txt"), "utf8") : "";
  check("collect: SUMMARY says the run is complete", /complete=yes/.test(summary), summary);
  check("collect: SUMMARY says whether the preflight ran", /^preflight=ran$/m.test(summary), summary);
  check("collect: SUMMARY names what was run", /chunksRun=0,1/.test(summary) && /mode=full/.test(summary) && /jobsPlanned=4/.test(summary), summary);
  const again = collect(download("dl-ok"), "dest-ok");
  check("collect: an existing destination is refused, not overwritten", again.status === 1 && /already exists/.test(again.stderr), again.stderr);
  const missing = collect(download("dl-missing", { omit: [jobs[0]] }), "dest-missing");
  check("collect: a missing planned job refused", missing.status === 1 && /planned job .* has no provenance/.test(missing.stderr), missing.stderr);
  check("collect: a refusal writes nothing", !fs.existsSync(path.join(tmp, "dest-missing")));
  const extra = collect(download("dl-extra", { extra: ["linux-chunk-9-of-2"] }), "dest-extra");
  check("collect: an extra job refused", extra.status === 1 && /not in the snapshot's plan/.test(extra.stderr), extra.stderr);
  const nolog = collect(download("dl-nolog", { noLog: [jobs[1]] }), "dest-nolog");
  check("collect: a planned job without a log refused", nolog.status === 1 && /has no log/.test(nolog.stderr), nolog.stderr);
  const badTree = collect(download("dl-badtree", { tree: "0".repeat(40) }), "dest-badtree");
  check("collect: a wrong checked-out tree refused", badTree.status === 1 && /checked-out tree/.test(badTree.stderr), badTree.stderr);
  const badSource = collect(download("dl-badsource", { srcTree: "1".repeat(40) }), "dest-badsource");
  check("collect: a wrong source tree refused", badSource.status === 1 && /source tree/.test(badSource.stderr), badSource.stderr);
  const wrongSnap = collect(download("dl-wrongsnap"), "dest-wrongsnap", "--snapshot", tip);
  check("collect: a commit that is not a snapshot refused", wrongSnap.status === 1, wrongSnap.stderr);
  git(repo, "checkout", "-q", "-b", "extra-change", snap);
  write(path.join(repo, "b.txt"), "one more change\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "snapshot plus one change");
  const fat = git(repo, "rev-parse", "HEAD").stdout.trim();
  git(repo, "checkout", "-q", "-");
  const fatRun = collect(download("dl-fat"), "dest-fat", "--snapshot", fat);
  check("collect: a snapshot carrying a change beyond the request file refused", fatRun.status === 1 && /differs from its source tip/.test(fatRun.stderr), fatRun.stderr);
  const raml = collect(download("dl-ramgate", { logs: { [jobs[1]]: "RAM-GATE waited 0s\n" } }), "dest-ramgate");
  check("collect: a log with no EXIT= line (RAM-GATE only) refused", raml.status === 1 && /never finished/.test(raml.stderr) && !fs.existsSync(path.join(tmp, "dest-ramgate")), raml.stderr);
  const nopre = collect(download("dl-nopre", { preflight: { [jobs[0]]: null } }), "dest-nopre");
  check("collect: a missing chunk-0 preflight refused", nopre.status === 1 && /no preflight log/.test(nopre.stderr), nopre.stderr);
  const prenoexit = collect(download("dl-prenoexit", { preflight: { [jobs[0]]: "RAM-GATE waited 0s\n" } }), "dest-prenoexit");
  check("collect: a chunk-0 preflight with no EXIT= line refused", prenoexit.status === 1 && /preflight never finished/.test(prenoexit.stderr), prenoexit.stderr);
  const intr = collect(download("dl-intr", { logs: { [jobs[1]]: "RAM-GATE waited 0s\nRUN-INTERRUPTED by SIGTERM\nEXIT=143 SIGNAL=SIGTERM\n" } }), "dest-intr");
  const intrSummary = fs.existsSync(path.join(tmp, "dest-intr", "SUMMARY.txt")) ? fs.readFileSync(path.join(tmp, "dest-intr", "SUMMARY.txt"), "utf8") : "";
  check("collect: an interrupted job is collected but the run is flagged incomplete and exits non-zero", intr.status === 1 && intrSummary.includes(`complete=NO, interrupted or timed out: ${jobs[1]}`) && /INCOMPLETE/.test(intr.stderr), intrSummary + intr.stderr);
  const stray = collect(download("dl-stray", { stray: true }), "dest-stray");
  check("collect: a file outside every planned job's folder refused", stray.status === 1 && /not under a planned job/.test(stray.stderr), stray.stderr);
  const treeOk = collect(download("dl-tree"), "dest-tree", "--tree", sourceTree);
  const treeSummary = fs.existsSync(path.join(tmp, "dest-tree", "SUMMARY.txt")) ? fs.readFileSync(path.join(tmp, "dest-tree", "SUMMARY.txt"), "utf8") : "";
  check("collect: --tree with the right tree is collected and says completeness is unchecked", treeOk.status === 0 && /completeness=UNCHECKED/.test(treeSummary), treeOk.stderr);
  const treeBad = collect(download("dl-treebad"), "dest-treebad", "--tree", "2".repeat(40));
  check("collect: --tree with a wrong tree refused", treeBad.status === 1, treeBad.stderr);

  // collect --remote: the address comes from `ssh -G` (a stand-in), never from a file of this repository
  const gStub = path.join(tmp, "ssh-g-stub.mjs");
  write(gStub, `if (process.env.STUB_G === "fail") process.exit(255); if (!process.argv.includes("-G")) { if (process.env.STUB_ID === "fail") process.exit(255); console.log(process.env.STUB_ID === "banner" ? "welcome" : "/home/stubbox"); console.log(${JSON.stringify(BOX_USER)}); process.exit(0); } console.log("hostname " + (process.env.STUB_G === "echo" ? process.argv.at(-1) : ${JSON.stringify(HOST)})); console.log("user wanda");\n`);
  const remoteCollect = (name, g, logs = {}, env = {}) => node("collect.mjs", [download(`dl-${name}`, { logs }), path.join(tmp, `dest-${name}`), "--tree", sourceTree, "--remote", "judgebox-stub"], repo, { LOOM_SSH_RUN_STUB: gStub, STUB_G: g, JUDGE_SCRUB_EXTRA_HOSTS: "", JUDGE_SCRUB_BARE_NAMES: "", ...env });
  const hostLog = { [jobs[1]]: `connected to ${HOST}\nEXIT=0\n` };
  const rClean = remoteCollect("r-clean", "ok");
  check("collect --remote: a clean run is collected", rClean.status === 0, rClean.stderr);
  const rLeak = remoteCollect("r-leak", "ok", hostLog);
  check("collect --remote: a log naming the host's address (from ssh -G) is refused, writes nothing and does not echo the address", rLeak.status === 1 && /names a JUDGE_SCRUB_EXTRA_HOSTS host/.test(rLeak.stderr) && !rLeak.stderr.includes(HOST) && !fs.existsSync(path.join(tmp, "dest-r-leak")), rLeak.stderr);
  const rEcho = remoteCollect("r-echo", "echo", hostLog);
  check("collect --remote: with an unconfigured alias there is no address to refuse", rEcho.status === 0, rEcho.stderr);
  const rFail = remoteCollect("r-fail", "fail");
  check("collect --remote: when ssh -G cannot name the host the collect is refused with exit 2", rFail.status === 2 && !fs.existsSync(path.join(tmp, "dest-r-fail")), rFail.stderr);
  const rNoHost = node("collect.mjs", [download("dl-r-env", { logs: hostLog }), path.join(tmp, "dest-r-env"), "--tree", sourceTree], repo, { JUDGE_SCRUB_EXTRA_HOSTS: HOST });
  check("collect: JUDGE_SCRUB_EXTRA_HOSTS alone also refuses a log naming that address", rNoHost.status === 1 && /names a JUDGE_SCRUB_EXTRA_HOSTS host/.test(rNoHost.stderr), rNoHost.stderr);
  const rBadFlag = node("collect.mjs", [download("dl-r-bad"), path.join(tmp, "dest-r-bad"), "--tree", sourceTree, "--remote"], repo);
  check("collect: --remote without a host is a usage error", rBadFlag.status === 2);
  const rAddr = node("collect.mjs", [download("dl-r-addr", { logs: hostLog }), path.join(tmp, "dest-r-addr"), "--tree", sourceTree, "--remote", HOST], repo, { LOOM_SSH_RUN_STUB: gStub, STUB_G: "echo", JUDGE_SCRUB_EXTRA_HOSTS: "" });
  check("collect --remote <address>: a destination that is itself an address (ssh -G echoes it back) is still refused in a log", rAddr.status === 1 && /names a JUDGE_SCRUB_EXTRA_HOSTS host/.test(rAddr.stderr) && !fs.existsSync(path.join(tmp, "dest-r-addr")), rAddr.stderr);
  const rMangled = node("collect.mjs", [download("dl-r-mangled"), path.join(tmp, "dest-r-mangled"), "--tree", sourceTree], repo, { JUDGE_SCRUB_EXTRA_HOSTS: `${HOST} 192.0.2.8` });
  check("collect: a malformed JUDGE_SCRUB_EXTRA_HOSTS is refused with exit 2, writing nothing and not echoing the value", rMangled.status === 2 && /JUDGE_SCRUB_EXTRA_HOSTS/.test(rMangled.stderr) && !rMangled.stderr.includes(HOST) && !fs.existsSync(path.join(tmp, "dest-r-mangled")), rMangled.stderr);

  // the box's login user: from `id -un` over ssh (the authority) and `ssh -G`'s user line (a safety net), refused as a word and never echoed
  const nameLog = (text) => ({ [jobs[1]]: `${text}\nEXIT=0\n` });
  const rId = remoteCollect("r-id", "ok", nameLog(`owner ${BOX_USER} ok`));
  check("collect --remote: a log naming the login user (id -un over ssh) is refused, writes nothing and does not echo the name", rId.status === 1 && /names a JUDGE_SCRUB_BARE_NAMES user/.test(rId.stderr) && !rId.stderr.toLowerCase().includes(BOX_USER) && !fs.existsSync(path.join(tmp, "dest-r-id")), rId.stderr);
  const rG = remoteCollect("r-g", "ok", nameLog("owner wanda ok"));
  check("collect --remote: the user line of ssh -G is refused too", rG.status === 1 && /names a JUDGE_SCRUB_BARE_NAMES user/.test(rG.stderr) && !rG.stderr.includes("wanda"), rG.stderr);
  check("collect --remote: controls: a longer word, and a log naming no user, are collected", remoteCollect("r-id-longer", "ok", nameLog(`owner ${BOX_USER}s ok`)).status === 0 && remoteCollect("r-id-none", "ok", nameLog("owner nobody ok")).status === 0);
  const rIdFail = remoteCollect("r-id-fail", "ok", {}, { STUB_ID: "fail" });
  const rIdBanner = remoteCollect("r-id-banner", "ok", {}, { STUB_ID: "banner" });
  check("collect --remote: when the login user cannot be read (ssh failed, a banner for the home) the collect is refused with exit 2, writing nothing", [rIdFail, rIdBanner].every((r, i) => r.status === 2 && !fs.existsSync(path.join(tmp, i ? "dest-r-id-banner" : "dest-r-id-fail"))), rIdFail.stderr + rIdBanner.stderr);
  const rEnvName = node("collect.mjs", [download("dl-r-envname", { logs: nameLog(`owner ${BOX_USER} ok`) }), path.join(tmp, "dest-r-envname"), "--tree", sourceTree], repo, { JUDGE_SCRUB_BARE_NAMES: BOX_USER });
  const rNoAlias = node("collect.mjs", [download("dl-r-noalias", { logs: nameLog(`owner ${BOX_USER} ok`) }), path.join(tmp, "dest-r-noalias"), "--tree", sourceTree], repo, { JUDGE_SCRUB_BARE_NAMES: "" });
  check("collect: JUDGE_SCRUB_BARE_NAMES alone refuses a log naming it; with none configured (a hosted runner) nothing is derived and the log is collected", rEnvName.status === 1 && /names a JUDGE_SCRUB_BARE_NAMES user/.test(rEnvName.stderr) && rNoAlias.status === 0, rEnvName.stderr + rNoAlias.stderr);
  const rBadNames = node("collect.mjs", [download("dl-r-badnames"), path.join(tmp, "dest-r-badnames"), "--tree", sourceTree], repo, { JUDGE_SCRUB_BARE_NAMES: `${BOX_USER} wanda` });
  check("collect: a malformed JUDGE_SCRUB_BARE_NAMES is refused with exit 2, writing nothing and not echoing the value", rBadNames.status === 2 && /JUDGE_SCRUB_BARE_NAMES/.test(rBadNames.stderr) && !rBadNames.stderr.includes(BOX_USER) && !fs.existsSync(path.join(tmp, "dest-r-badnames")), rBadNames.stderr);

  // check-public: the user name as a word, and the committed-tree mode with its allowances
  const u16Dir = path.join(tmp, "pub-name16"); write(path.join(u16Dir, "a.txt"), Buffer.from(`owner ${BOX_USER} ok\n`, "utf16le"));
  check("check-public: a configured user name is refused as a word, in UTF-8 and UTF-16LE, and never echoed", [pubDir("pub-name", `owner ${BOX_USER.toUpperCase()} ok\n`), u16Dir].every((d) => { const ps = publicProblems(d, "", [], [BOX_USER]); return ps.some((p) => /JUDGE_SCRUB_BARE_NAMES/.test(p)) && ps.every((p) => !p.toLowerCase().includes(BOX_USER)); }));
  check("check-public: controls: a longer word and no configured name are clean; a name glued to digits is refused", publicProblems(pubDir("pub-name-long", `owner ${BOX_USER}s xx${BOX_USER}\n`), "", [], [BOX_USER]).length === 0 && publicProblems(pubDir("pub-name-none", `owner ${BOX_USER}\n`), "", [], []).length === 0 && publicProblems(pubDir("pub-name-digit", `1${BOX_USER}22\n`), "", [], [BOX_USER]).length > 0);
  const cliNames = (names) => node("check-public.mjs", [pubDir("pub-cli-name", "clean\n")], tmp, { JUDGE_SCRUB_BARE_NAMES: names });
  check("check-public CLI: a malformed JUDGE_SCRUB_BARE_NAMES is refused with exit 2 and not echoed, a good one passes", cliNames(`${BOX_USER} wanda`).status === 2 && !cliNames(`${BOX_USER} wanda`).stderr.includes(BOX_USER) && cliNames(BOX_USER).status === 0);
  const treeRoot = path.join(tmp, "tree-root");
  write(path.join(treeRoot, "judge/runs/a/log.txt"), `owner ${BOX_USER}\n`);
  write(path.join(treeRoot, "judge/runs/a/README.md"), `I am ${BOX_USER}\n`);
  write(path.join(treeRoot, "judge/runs/b/ok.txt"), "nothing\n");
  const root16 = path.join(tmp, "tree-root16");
  write(path.join(root16, "judge/runs/a/log.txt"), Buffer.from(`owner ${BOX_USER}\n`, "utf16le"));
  write(path.join(root16, "judge/runs/b/ok.txt"), "nothing\n");
  check("check-public --tree: a UTF-16LE file naming the user is refused too, and a clean sibling is not", JSON.stringify(treeProblems(root16, "judge/runs", [BOX_USER], [])) === JSON.stringify(["judge/runs/a/log.txt: names a JUDGE_SCRUB_BARE_NAMES user"]));
  const allow = (...paths) => paths.map((p) => ({ path: p, rule: "bare-name", reason: "recorded before the rename" }));
  const tp = (allowances, dir = "judge/runs") => treeProblems(treeRoot, dir, [BOX_USER], allowances);
  check("check-public --tree: every committed file of any extension is checked, and the name is never echoed", tp([]).length === 2 && tp([]).every((p) => /^judge\/runs\/a\/(log\.txt|README\.md): names a JUDGE_SCRUB_BARE_NAMES user$/.test(p)));
  check("check-public --tree: an allowance covers exactly its own path, nothing else", JSON.stringify(tp(allow("judge/runs/a/log.txt"))) === JSON.stringify(["judge/runs/a/README.md: names a JUDGE_SCRUB_BARE_NAMES user"]) && tp(allow("judge/runs/a/log.txt", "judge/runs/a/README.md")).length === 0);
  check("check-public --tree: a directory prefix or a base name is no allowance (and the unused entry is stale)", tp(allow("judge/runs/a")).filter((p) => p.endsWith(": names a JUDGE_SCRUB_BARE_NAMES user")).length === 2 && tp(allow("log.txt")).filter((p) => p.endsWith(": names a JUDGE_SCRUB_BARE_NAMES user")).length === 2);
  check("check-public --tree: a stale allowance (a file that no longer names the user, or is gone) is itself a problem; one outside the scanned folder is not", tp(allow("judge/runs/a/log.txt", "judge/runs/a/README.md", "judge/runs/b/ok.txt", "judge/runs/b/gone.txt")).length === 2 && tp(allow("judge/runs/a/log.txt", "judge/runs/a/README.md", "judge/runs/b/ok.txt"), "judge/runs/a").length === 0);
  const allowFile = (entries) => { const f = path.join(tmp, `allow-${Math.random().toString(36).slice(2)}.json`); write(f, JSON.stringify(entries)); return f; };
  const loads = (entries) => { try { loadAllowances(allowFile(entries)); return true; } catch { return false; } };
  const good = { path: "judge/runs/a/log.txt", rule: "bare-name", reason: "why" };
  check("loadAllowances: an exact path with the bare-name rule and a reason loads; any other rule, a missing reason, a glob, an absolute or parent path, a non-list is refused", loads([good]) && [{ ...good, rule: "home" }, { ...good, reason: " " }, { path: good.path, rule: good.rule }, { ...good, path: "judge/runs/*/log.txt" }, { ...good, path: "/judge/runs/a/log.txt" }, { ...good, path: "judge/../log.txt" }, { ...good, path: "" }].every((e) => !loads([e])) && !loads({ good }));
  const committed = loadAllowances();
  check("the committed allowances: every entry names a file that exists in the repository, and no entry holds anything but a path, the rule and a reason", committed.length > 0 && committed.every((a) => fs.existsSync(path.join(here, "..", "..", a.path)) && JSON.stringify(Object.keys(a).sort()) === '["path","reason","rule"]'));
  const cliTree = (dir, names) => node("check-public.mjs", ["--tree", dir, "--root", treeRoot], tmp, { JUDGE_SCRUB_BARE_NAMES: names });
  check("check-public --tree CLI: exit 1 for a file naming the user, 0 for a clean folder, 2 with no name configured; the name is never echoed", cliTree("judge/runs/a", BOX_USER).status === 1 && cliTree("judge/runs/b", BOX_USER).status === 0 && cliTree("judge/runs/b", "").status === 2 && !cliTree("judge/runs/a", BOX_USER).stderr.toLowerCase().includes(BOX_USER));

  // collect: the 200-character path limit. A destination inside the repository collect runs against is refused, any other (another repo, or none) only warned about.
  // These runs use a short throwaway repo as cwd (--tree needs no snapshot) so a 200-character destination stays under the 260-character Windows limit.
  check("collect: the path limit equals xtask's MAX_PATH_CHARS", Number(/const MAX_PATH_CHARS: usize = (\d+);/.exec(fs.readFileSync(path.join(here, "..", "..", "xtask", "src", "paths.rs"), "utf8"))?.[1]) === MAX_PATH_CHARS, `js ${MAX_PATH_CHARS}`);
  const shortRepo = fs.mkdtempSync(path.join(os.tmpdir(), "jc-"));
  const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), "jr-"));
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), "jo-"));
  const linked = path.join(os.tmpdir(), `jw-${path.basename(outRoot)}`);
  try {
    git(shortRepo, "init", "-q");
    git(otherRepo, "init", "-q");
    const longestRel = Math.max(...fs.readdirSync(download("dl-len"), { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.relative(path.join(tmp, "dl-len"), path.join(d.parentPath, d.name)).length));
    const longName = (total) => "d".repeat(total - longestRel - 1 - "judge/runs/".length);
    const fromShort = (dl, destAbs) => node("collect.mjs", [dl, destAbs, "--tree", sourceTree], shortRepo, { GIT_CEILING_DIRECTORIES: path.dirname(outRoot) });
    const inRepo = (name, total) => { const rel = `judge/runs/${longName(total)}`; return { rel, res: fromShort(download(name), path.join(shortRepo, rel)) }; };
    const atLimit = inRepo("dl-at200", MAX_PATH_CHARS);
    check("collect: a destination inside the repository collect runs against, longest path exactly 200 characters, is collected", atLimit.res.status === 0 && fs.existsSync(path.join(shortRepo, atLimit.rel, "SUMMARY.txt")), atLimit.res.stderr);
    const over = inRepo("dl-at201", MAX_PATH_CHARS + 1);
    check("collect: a destination inside that repository with a 201-character path is refused, names the path and its length, and copies nothing", over.res.status === 1 && /(201 characters)/.test(over.res.stderr) && over.res.stderr.includes(`${over.rel}/`) && !fs.existsSync(path.join(shortRepo, over.rel)), over.res.stderr);
    const other = fromShort(download("dl-other"), path.join(otherRepo, longName(MAX_PATH_CHARS + 1)));
    check("collect: a destination inside a DIFFERENT git repository is collected with a WARNING and exits 0", other.status === 0 && /WARNING \d+ file\(s\) would be over 200 characters/.test(other.stderr) && fs.existsSync(path.join(otherRepo, longName(MAX_PATH_CHARS + 1), "SUMMARY.txt")), other.stderr);
    const outside = fromShort(download("dl-outside"), path.join(outRoot, longName(MAX_PATH_CHARS + 1)));
    check("collect: a destination outside any git work tree is collected with a WARNING naming the over-limit files", outside.status === 0 && /WARNING \d+ file\(s\) would be over 200 characters/.test(outside.stderr), outside.stderr);
    const outsideShort = fromShort(download("dl-outshort"), path.join(outRoot, "dest-os"));
    check("collect: a destination outside any git work tree with short paths draws no warning", outsideShort.status === 0 && !/WARNING/.test(outsideShort.stderr), outsideShort.stderr);
    // a linked worktree of the same repository is the same repository (same common dir), whichever side is cwd
    git(shortRepo, "commit", "-q", "--allow-empty", "-m", "base");
    git(shortRepo, "worktree", "add", "-q", "-b", "wt", linked);
    const fromLinked = node("collect.mjs", [download("dl-linked"), path.join(shortRepo, "judge", "runs", longName(MAX_PATH_CHARS + 1)), "--tree", sourceTree], linked, { GIT_CEILING_DIRECTORIES: path.dirname(outRoot) });
    check("collect: cwd a linked worktree, destination inside the main checkout with a 201-character path, is refused and copies nothing", fromLinked.status === 1 && /\(201 characters\)/.test(fromLinked.stderr) && !fs.existsSync(path.join(shortRepo, "judge", "runs", longName(MAX_PATH_CHARS + 1))), fromLinked.stderr);
    // no existing ancestor (an unused drive letter) must end the walk, not loop
    if (process.platform === "win32") {
      const drive = [..."QRSTUVWXYZ"].find((l) => !fs.existsSync(`${l}:\\`));
      const gone = spawnSync(process.execPath, [path.join(here, "collect.mjs"), download("dl-nodrive"), `${drive}:\\nope\\dest`, "--tree", sourceTree], { cwd: shortRepo, encoding: "utf8", timeout: 30000 });
      check("collect: a destination with no existing ancestor ends the ancestor walk (no hang)", !gone.error && gone.status !== null, `${gone.error} ${gone.stderr}`);
    } else console.log("SKIP collect: no-existing-ancestor walk: a POSIX root always exists, so the walk cannot run out");
    // an 8.3 short-name spelling of the destination's parent must still be measured by its canonical long name
    if (process.platform === "win32") {
      const longDir = path.join(shortRepo, "judge", "runs", "averylongfoldername");
      fs.mkdirSync(longDir, { recursive: true });
      const shortDir = spawnSync("cmd", ["/d", "/c", `for %I in ("${longDir}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim().split(/\r?\n/).pop();
      if (!shortDir || shortDir.toLowerCase() === longDir.toLowerCase()) console.log("SKIP collect: 8.3 short-name destination: 8.3 names are disabled on this volume");
      else {
        const pad = "d".repeat(MAX_PATH_CHARS + 1 - "judge/runs/averylongfoldername/".length - 1 - longestRel);
        const viaShort = fromShort(download("dl-83"), path.join(shortRepo, "judge", "runs", path.basename(shortDir), pad));
        check("collect: a destination spelled with an 8.3 short name is measured by its long name and refused at 201 characters", viaShort.status === 1 && /\(201 characters\)/.test(viaShort.stderr) && !fs.existsSync(path.join(longDir, pad)), `${shortDir} ${viaShort.stderr}`);
      }
    } else console.log("SKIP collect: 8.3 short-name destination: Windows only");
  } finally { for (const d of [shortRepo, otherRepo, outRoot, linked]) fs.rmSync(d, { recursive: true, force: true }); }

  // the hosted-Windows scrub warning: an inbox wsl.exe with no distro reads as a failed query, a nonexistent one as no WSL. The workflow must pick the second.
  const homeLog = path.join(tmp, "home-log"); write(path.join(homeLog, "a.txt"), "cwd /home/someone/work\n");
  const warns = (wslExe) => /SCRUB-WARNING/.test(spawnSync(process.execPath, [path.join(here, "..", "tools", "scrub-log.mjs"), path.join(homeLog, "a.txt")], { encoding: "utf8", env: { ...process.env, JUDGE_WSL_EXE: wslExe, JUDGE_SCRUB_EXTRA_HOMES: "" } }).stderr);
  check("scrub-log: a wsl.exe that exits non-zero (the distro-less stub; node with wsl's args fails the same way) draws a SCRUB-WARNING", warns(process.execPath));
  check("scrub-log: a wsl.exe that does not exist is no WSL and draws no warning", !warns("none"));
  const workflow = fs.readFileSync(path.join(here, "..", "..", ".github", "workflows", "judge-remote.yml"), "utf8");
  check("workflow: the run job sets JUDGE_WSL_EXE to a name that does not exist", /^ {6}JUDGE_WSL_EXE: none\s*$/m.test(workflow) && /^ {4}env:\s*$/m.test(workflow));
  const seal = (dir, wslExe) => node("seal.mjs", [dir], repo, { JUDGE_WSL_EXE: wslExe, JUDGE_SCRUB_EXTRA_HOMES: "" });
  write(path.join(tmp, "sealed", "log.txt"), "cwd /home/someone/work\nEXIT=0\n");
  check("seal: a log naming /home passes with no WSL", seal(path.join(tmp, "sealed"), "none").status === 0);

  // ssh-run.mjs's own handling of a reaped box run, with a stand-in ssh: the upload drains stdin, the job prints the chosen story, the fetch fails (no out/) or serves a tar, rm -rf is logged
  const stub = path.join(tmp, "ssh-stub.mjs");
  write(stub, `import fs from "node:fs";
import { spawn } from "node:child_process";
const cmd = process.argv[process.argv.length - 1];
if (process.env.STUB_ARGV) fs.appendFileSync(process.env.STUB_ARGV, process.argv.slice(2, -1).join(" ") + "\\n");
if (cmd.includes("tar -x -m -C")) { process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); }
else if (cmd.includes("box-job.sh") && process.env.STUB_CAPTURE) {
  fs.writeFileSync(process.env.STUB_CAPTURE, cmd);
  console.log("RUN-START exclusive\\nRUN-END exclusive exit=0\\nRUN-START shared\\nRUN-END shared exit=0");
  process.exit(0);
} else if (cmd.includes("box-job.sh")) {
  console.log((process.env.STUB_MODE === "build-reap" ? ["RUN-START exclusive", "RAM-REAP 100 4194304"] : ["RUN-START exclusive", "RUN-END exclusive exit=0", "RUN-START shared", "RAM-REAP 100 4194304"]).join("\\n"));
  process.exit(144);
} else if (cmd.includes("tar -c")) {
  if (process.env.STUB_MODE === "build-reap") process.exit(1);
  spawn("tar", ["-c", "-C", process.env.STUB_OUT, "."], { stdio: ["ignore", "inherit", "inherit"] }).on("exit", (c) => process.exit(c ?? 1));
} else { if (cmd.includes("rm -rf")) fs.appendFileSync(process.env.STUB_LOG, cmd + "\\n"); process.exit(0); }
`);
  write(path.join(tmp, "stub-out", "linux-x.txt"), "EXIT=0\n");
  for (const mode of ["build-reap", "judge-reap"]) {
    const out = path.join(tmp, `ssh-out-${mode}`);
    const logFile = path.join(tmp, `ssh-log-${mode}.txt`);
    const argvFile = path.join(tmp, `ssh-argv-${mode}.txt`);
    const r = node("ssh-run.mjs", ["--host", "stub", "--commit", tip, "--out", out], repo, { LOOM_SSH_RUN_STUB: stub, STUB_MODE: mode, STUB_LOG: logFile, STUB_OUT: path.join(tmp, "stub-out"), STUB_ARGV: argvFile });
    const sshCalls = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, "utf8").trim().split("\n") : [];
    check(`ssh-run: every ssh call of a ${mode} (upload, job, fetch, rm) carries -o LogLevel=ERROR and BatchMode`, sshCalls.length >= 3 && sshCalls.every((l) => l.includes("-o LogLevel=ERROR") && l.includes("-o BatchMode=yes")), sshCalls.join(" | "));
    check(`ssh-run: a ${mode} exits 144, writes RAM-REAPED.txt and removes the box run dir`,
      r.status === 144 && fs.existsSync(path.join(out, "RAM-REAPED.txt")) && /rm -rf -- "\$HOME\/loom-judge\/r-/.test(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""), `${r.status} ${r.stderr} ${r.stdout}`);
    const collected = collect(out, `dest-ssh-${mode}`, "--tree", sourceTree);
    check(`ssh-run: collect refuses the output of a ${mode}`, collected.status === 1 && /ABORTED this run/.test(collected.stderr), collected.stderr);
  }

  // ssh-run / box-run argument validation (box-args.mjs)
  const sha = "a".repeat(40);
  const base = ["--host", "judgebox", "--commit", sha, "--out", "o"];
  const bad = (...extra) => parseSshRunArgs([...base, ...extra]).problems.length > 0;
  const shapeOf = (...extra) => parseSshRunArgs([...base, ...extra]).shape;
  check("ssh-args: a plain full run is accepted with 8 shards", parseSshRunArgs(base).problems.length === 0 && shapeOf().kind === "full" && shapeOf().shards === 8);
  check("ssh-args: --scenarios is accepted", shapeOf("--scenarios", "a-b,c.d")?.ids.join() === "a-b,c.d");
  check("ssh-args: --only is accepted", shapeOf("--only", "board")?.filter === "board");
  check("ssh-args: --shards with --chunks is accepted", shapeOf("--shards", "40", "--chunks", "3,5")?.chunks.join() === "3,5");
  check("ssh-args: a short commit refused", parseSshRunArgs(["--host", "h", "--commit", "abc123", "--out", "o"]).problems.length > 0);
  check("ssh-args: an uppercase commit refused", parseSshRunArgs(["--host", "h", "--commit", sha.toUpperCase(), "--out", "o"]).problems.length > 0);
  check("ssh-args: a ref name instead of a sha refused", parseSshRunArgs(["--host", "h", "--commit", "HEAD", "--out", "o"]).problems.length > 0);
  check("ssh-args: an option-shaped host refused", parseSshRunArgs(["--host", "-oProxyCommand=x", "--commit", sha, "--out", "o"]).problems.length > 0);
  check("ssh-args: a missing --out refused", parseSshRunArgs(["--host", "h", "--commit", sha]).problems.length > 0);
  check("ssh-args: an unknown flag refused", bad("--lanes", "2"));
  check("ssh-args: a prototype key as a flag refused", bad("toString", "x"));
  check("ssh-args: a repeated flag refused", bad("--only", "a", "--only", "b"));
  check("ssh-args: a flag without a value refused", bad("--only"));
  check("ssh-args: --scenarios with a shell metacharacter refused", bad("--scenarios", "a;rm"));
  check("ssh-args: --only with a space refused", bad("--only", "a b"));
  check("ssh-args: --mutants with a shell metacharacter refused", bad("--mutants", "m1;rm") && bad("--mutants", "m1$(x)") && bad("--mutants", "m1 m2") && !bad("--mutants", "m232,m766*"));
  check("ssh-args: --max-wait takes a positive integer only", parseSshRunArgs([...base, "--max-wait", "90"]).maxWait === 90 && bad("--max-wait", "0") && bad("--max-wait", "1.5") && bad("--max-wait", "1;x") && bad("--max-wait"));
  check("ssh-args: --scenarios and --only together refused", bad("--scenarios", "a", "--only", "b"));
  check("ssh-args: --scenarios and --mutants together refused", bad("--scenarios", "a", "--mutants", "m232"));
  check("ssh-args: --chunks without --shards refused", bad("--chunks", "1"));
  check("ssh-args: --shards with --scenarios refused", bad("--scenarios", "a", "--shards", "4"));
  check("ssh-args: an empty list item refused", bad("--chunks", "1,,2", "--shards", "4") && bad("--scenarios", "a,"));
  check("ssh-args: --gc needs only a host", parseSshRunArgs(["--host", "judgebox", "--gc"]).problems.length === 0 && parseSshRunArgs(["--host", "judgebox", "--gc"]).gc);
  check("ssh-args: --gc with --commit refused", parseSshRunArgs(["--host", "judgebox", "--gc", "--commit", sha]).problems.length > 0);
  check("ssh-args: --gc without a host refused", parseSshRunArgs(["--gc"]).problems.length > 0);
  const jobsOf = (shape) => { try { return shapeJobs(shape); } catch { return null; } };
  check("shape: --chunks out of range refused", jobsOf({ kind: "full", shards: 4, chunks: [4] }) === null);
  check("shape: duplicate chunks refused", jobsOf({ kind: "full", shards: 4, chunks: [1, 1] }) === null);
  check("shape: chunks 3,5 plan two jobs and need no preflight", jobsOf({ kind: "full", shards: 8, chunks: [3, 5] })?.map((j) => j.name).join() === "linux-chunk-3-of-8,linux-chunk-5-of-8");
  check("shape: an unmatched mutant refused", jobsOf({ kind: "mutants", mutants: ["no-such-mutant"] }) === null);
  check("shape: --scenarios plans one scenarios job", jobsOf({ kind: "scenarios", ids: ["x", "y"] })?.[0].kind === "scenarios");
  check("lanes: a box-lane.sh with the admissions record gets all 6 lanes, any older one only 2, an empty or missing one too", lanesFor(fs.readFileSync(path.join(here, "box-lane.sh"), "utf8")) === 6 && lanesFor("flock -n 9") === 2 && lanesFor("") === 2);
  const plan = (shape, jobs, max) => runPlan(shape, jobs, max);
  check("run lanes: a mutants run gets one per job up to 3 and the requested maximum, any other shape one", plan({ kind: "mutants" }, 9).lanes === 3 && plan({ kind: "mutants" }, 9, 2).lanes === 2 && plan({ kind: "mutants" }, 2).lanes === 2 && plan({ kind: "mutants" }, 1).lanes === 1 && plan({ kind: "full" }, 9, 3).lanes === 1 && plan({ kind: "only" }, 1, 3).lanes === 1);
  check("run lanes: a run's need and the reserve others hold for it grow by 1 GiB per extra lane", plan({ kind: "mutants" }, 9).needKb === 4194304 + 2621440 + 2 * 1048576 && plan({ kind: "mutants" }, 9).reserveKb === 2621440 + 2 * 1048576 && plan({ kind: "mutants" }, 1).needKb === 4194304 + 2621440);
  check("ssh-args: --run-lanes takes 1 to 3 only, and only with --mutants", parseSshRunArgs([...base, "--mutants", "m232", "--run-lanes", "2"]).runLanes === 2 && bad("--mutants", "m232", "--run-lanes", "0") && bad("--mutants", "m232", "--run-lanes", "4") && bad("--mutants", "m232", "--run-lanes", "x") && bad("--only", "board", "--run-lanes", "2") && bad("--run-lanes", "2"));
  check("ssh-args: --whole-control is a mutants-only flag that reaches the shape", shapeOf("--mutants", "m232", "--whole-control")?.wholeControl === true && shapeOf("--mutants", "m232")?.wholeControl === undefined && bad("--only", "x", "--whole-control") && bad("--whole-control"));
  check("shape: --whole-control plans a whole-judge control", shapeJobs({ kind: "mutants", mutants: ["m10-hook-token-is-mcp-token"], wholeControl: true }).find((j) => j.mutant === "m00-control-identity").controlFilter === undefined && shapeJobs({ kind: "mutants", mutants: ["m10-hook-token-is-mcp-token"] }).find((j) => j.mutant === "m00-control-identity").controlFilter === "hook-token-bound");
  const printPlan = (...a) => node("box-run.mjs", [...a, "--print-plan", "--out", "x"], here).stdout.trim();
  const four = "m10-hook-token-is-mcp-token,m11-done-allowed-with-queued-direction,m12-redirect-keeps-queue,m13-harness-key-agent-settable";
  check("box-run --print-plan: the planned lanes, need and reserve of a mutants run, from the tree it runs", printPlan("--mutants", four, "--max-lanes", "3") === `3 ${4194304 + 2621440 + 2 * 1048576} ${2621440 + 2 * 1048576}` && printPlan("--mutants", four, "--max-lanes", "1") === `1 ${4194304 + 2621440} 2621440` && printPlan("--mutants", four) === printPlan("--mutants", four, "--max-lanes", "1") && printPlan("--only", "board", "--max-lanes", "3").startsWith("1 "), printPlan("--mutants", four, "--max-lanes", "3"));
  const phases = fs.readFileSync(path.join(here, "box-phases.sh"), "utf8");
  check("box-phases: the judge phase takes box-run's planned lanes and need, the build phase one lane's", /--print-plan/.test(phases) && /--lanes "\$lanes"/.test(phases) && /--shared "\$locks" "\$need_run"/.test(phases) && /--exclusive "\$locks" "\$need"/.test(phases));
  const boxRun = fs.readFileSync(path.join(here, "box-run.mjs"), "utf8");
  const tryBody = boxRun.slice(boxRun.indexOf("let exitCode"), boxRun.indexOf("} finally"));
  check("box-run: the lane copies are removed in a finally, with no process.exit inside the try before it", tryBody.length > 20 && !/process\.exit/.test(tryBody) && /\} finally \{\s*for \(const c of copies\) fs\.rmSync/.test(boxRun));
  // box-phases.sh run from a copy with stand-ins for box-lane.sh and box-run.mjs that log their argv: the judge phase gets box-run's planned need and reserve, the build phase the one-lane need, and the plan is read before anything is installed
  {
    const tree = path.join(tmp, "phases-tree");
    const calls = path.join(tmp, "phases-calls.txt");
    write(path.join(tree, "judge", "ci", "box-phases.sh"), fs.readFileSync(path.join(here, "box-phases.sh"), "utf8"));
    write(path.join(tree, "judge", "ci", "box-lane.sh"), '#!/bin/bash\necho "LANE $* RES=${BOX_RUN_RESERVE_KB:-unset}" >>"$CALLS"\n');
    write(path.join(tree, "judge", "ci", "box-run.mjs"), 'import fs from "node:fs";\nfs.appendFileSync(process.env.CALLS, "RUN " + process.argv.slice(2).join(" ") + "\\n");\nif (process.env.STUB_PLAN_FAIL) process.exit(2);\nconsole.log("3 9999 7777");\n');
    const phases = (env) => { fs.rmSync(calls, { force: true }); const r = spawnSync("bash", ["judge/ci/box-phases.sh", "/locks", "6815744", "--mutants", "m1"], { cwd: tree, encoding: "utf8", env: { ...process.env, CALLS: calls, BOX_MAX_LANES: "3", ...env } }); return { status: r.status, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [] }; };
    const ok = phases({});
    check("box-phases: the plan is read first, then the build is admitted at the one-lane need and the judge at box-run's planned need and reserve", ok.status === 0 && ok.calls.length === 3 && /^RUN --mutants m1 --max-lanes 3 --print-plan --out out$/.test(ok.calls[0]) && /^LANE --exclusive \/locks 6815744 -- sh -c .*RES=unset$/.test(ok.calls[1]) && /^LANE --shared \/locks 9999 -- node judge\/ci\/box-run.mjs --mutants m1 --lanes 3 --out out RES=7777$/.test(ok.calls[2]), ok.calls.join(" | "));
    const bad = phases({ STUB_PLAN_FAIL: "1" });
    check("box-phases: an unplannable shape fails before any phase is admitted", bad.status === 2 && bad.calls.length === 1 && /^RUN /.test(bad.calls[0]), `${bad.status} ${bad.calls.join(" | ")}`);
  }
  let capN = 0;
  const captured = (...extra) => {
    const f = path.join(tmp, `cap-${capN++}.txt`);
    node("ssh-run.mjs", ["--host", "stub", "--commit", tip, "--out", path.join(tmp, `cap-out-${capN}`), ...extra], repo, { LOOM_SSH_RUN_STUB: stub, STUB_CAPTURE: f, STUB_LOG: path.join(tmp, "cap-log.txt"), STUB_OUT: path.join(tmp, "stub-out") });
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  };
  const mutantCmd = captured("--mutants", "m232");
  check("ssh-run: a mutants leg hands the box its lane cap and the unscaled one-lane need", /BOX_MAX_LANES=3 /.test(mutantCmd) && /BOX_RUN_RESERVE_KB=2621440 /.test(mutantCmd) && / 6815744 -- /.test(mutantCmd) && !/--lanes/.test(mutantCmd), mutantCmd);
  check("ssh-run: --run-lanes lowers the cap, --whole-control reaches the box's argv", /BOX_MAX_LANES=2 /.test(captured("--mutants", "m232", "--run-lanes", "2")) && /--whole-control "true"/.test(captured("--mutants", "m232", "--whole-control")) && !/--whole-control/.test(mutantCmd));
  check("filterJobs: an unset, empty, zero, negative, fractional or non-numeric JUDGE_FILTER_JOBS means 1; 1..99 is kept", [{}, { JUDGE_FILTER_JOBS: "" }, { JUDGE_FILTER_JOBS: "0" }, { JUDGE_FILTER_JOBS: "-2" }, { JUDGE_FILTER_JOBS: "2.5" }, { JUDGE_FILTER_JOBS: "x" }, { JUDGE_FILTER_JOBS: "100" }].every((e) => filterJobs(e) === "1") && filterJobs({ JUDGE_FILTER_JOBS: "3" }) === "3" && filterJobs({ JUDGE_FILTER_JOBS: "99" }) === "99");

  // box-lane.sh's RAM admission with a stand-in flock and meminfo: each admission records its own reserve, and a later one waits for the sum of the recorded ones
  {
    const bin = path.join(tmp, "flock-shim");
    write(path.join(bin, "flock"), "#!/bin/sh\nexit 0\n");
    write(path.join(tmp, "meminfo"), "MemAvailable:    9000000 kB\n");
    const locks = path.join(tmp, "locks-admit");
    const shimEnv = (reserve, id) => ({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BOX_MEMINFO: path.join(tmp, "meminfo"), BOX_RUN_RESERVE_KB: String(reserve), BOX_RUN_ID: id, BOX_RAMP_S: "300" });
    const admitShared = (reserve, id, timeout) => spawnSync("bash", [path.join(here, "box-lane.sh"), "--shared", locks, "0", "--", "echo", "ran"], { encoding: "utf8", env: shimEnv(reserve, id), timeout });
    const chmod = spawnSync("chmod", ["+x", path.join(bin, "flock")]);
    const first = chmod.status === 0 ? admitShared(9500000, "three-lane", 20000) : { status: -1, stdout: "" };
    if (first.status !== 0) console.log("SKIP box-lane admissions: no bash or chmod to stand in for flock");
    else {
      const rec = fs.readFileSync(path.join(locks, "admissions"), "utf8").trim().split("\n");
      check("box-lane: an admission records its own reserve beside its epoch and run id", rec.length === 1 && /^\d+ three-lane 9500000$/.test(rec[0]), rec.join("|"));
      const second = admitShared(0, "one-lane", 3000);
      check("box-lane: a later admission waits for the reserve the earlier run recorded, not for its own", /RAM-WAIT MemAvailable 9000000 kB < 9500000 kB \(1 admitted/.test(second.stdout ?? "") && !/ran/.test(second.stdout ?? ""), second.stdout);
      write(path.join(locks, "admissions"), `${Math.floor(Date.now() / 1000)} old-script-run\n`);
      const old = admitShared(2000000, "later", 20000);
      check("box-lane: an admission line of an older script (no recorded reserve) counts as the current admission's own reserve", old.status === 0 && /RAM-OK MemAvailable 9000000 kB >= 2000000 kB \(1 admitted/.test(old.stdout ?? ""), old.stdout);
    }
  }

  // box-lane.sh: flock lanes, RAM gate, nice (needs bash and flock; a Windows host has no flock)
  const lane = path.join(here, "box-lane.sh");
  const locks = path.join(tmp, "locks");
  const hasFlock = spawnSync("flock", ["--version"]).status === 0 && spawnSync("bash", ["--version"]).status === 0;
  const laneRun = (lanes, kb, ...cmd) => spawnSync("bash", [lane, locks, String(lanes), String(kb), "--", ...cmd], { encoding: "utf8" });
  const laneSpawn = (dir, lanes, kb, ...cmd) => spawn("bash", [lane, dir, String(lanes), String(kb), "--", ...cmd], { stdio: ["ignore", "pipe", "ignore"] });
  if (!hasFlock) console.log("SKIP box-lane: needs bash and flock");
  else {
    process.env.BOX_RUN_RESERVE_KB = "0";
    const first = laneRun(1, 0, "sh", "-c", "echo ran; ps -o ni= -p $$");
    check("box-lane: runs the command 10 nicer than its caller and reports the lane", first.status === 0 && /LANE-HELD lane 0 after 0s/.test(first.stdout) && /^ran$/m.test(first.stdout) && new RegExp(`^\\s*${Math.min(19, Number(spawnSync("nice", { encoding: "utf8" }).stdout) + 10)}$`, "m").test(first.stdout), first.stdout + first.stderr);
    check("box-lane: the command's exit code is passed through", laneRun(1, 0, "sh", "-c", "exit 7").status === 7);
    check("box-lane: a bad lane count refused", laneRun(0, 0, "true").status === 2 && laneRun(100, 0, "true").status === 2);
    check("box-lane: a non-numeric RAM need refused", spawnSync("bash", [lane, tmp, "1", "x", "--", "true"]).status === 2);
    check("box-lane: a missing -- refused", spawnSync("bash", [lane, tmp, "1", "0", "true", "true"]).status === 2);
    const holder = laneSpawn(locks, 1, 0, "sh", "-c", "echo held; sleep 4");
    await new Promise((r) => holder.stdout.on("data", (d) => /held/.test(String(d)) && r()));
    const waiter = laneRun(1, 0, "echo", "second");
    check("box-lane: a second run waits for the busy lane, logs it, then runs", waiter.status === 0 && /LANE-WAIT all 1 lanes busy/.test(waiter.stdout) && /^second$/m.test(waiter.stdout) && /LANE-HELD lane 0 after [1-9]/.test(waiter.stdout), waiter.stdout);
    holder.kill();
    const two = laneSpawn(locks, 2, 0, "sh", "-c", "echo held; sleep 4");
    await new Promise((r) => two.stdout.on("data", (d) => /held/.test(String(d)) && r()));
    const other = laneRun(2, 0, "echo", "lane1");
    check("box-lane: with 2 lanes a second run takes the free lane without waiting", other.status === 0 && /LANE-HELD lane 0 after 0s/.test(other.stdout), other.stdout);
    two.kill();
    // an older box-lane.sh (2 lanes) holds lane-0 and lane-1 by flock on those same files and never opens any other lock file: the new one must work around them
    const oldLocks = path.join(tmp, "locks-old");
    fs.mkdirSync(oldLocks, { recursive: true });
    const oldHolder = (k) => spawn("bash", ["-c", `exec 9>"$1"; flock -n 9 && echo held && sleep 6`, "_", path.join(oldLocks, `lane-${k}.lock`)], { stdio: ["ignore", "pipe", "ignore"] });
    const olds = [oldHolder(0), oldHolder(1)];
    await Promise.all(olds.map((o) => new Promise((r) => o.stdout.on("data", (d) => /held/.test(String(d)) && r()))));
    const beside = spawnSync("bash", [lane, oldLocks, "6", "0", "--", "echo", "beside-old"], { encoding: "utf8" });
    check("box-lane: beside two older-script runs holding lane-0 and lane-1, a 6-lane run takes a lane above them without waiting", beside.status === 0 && /LANE-HELD lane [2-5] after 0s/.test(beside.stdout) && !/LANE-WAIT/.test(beside.stdout), beside.stdout);
    const boxed = spawnSync("bash", [lane, oldLocks, "2", "0", "--", "echo", "never"], { encoding: "utf8", timeout: 1500 });
    check("box-lane: with only lanes 0 and 1 allowed and both held by older runs it waits and never double-books", /LANE-WAIT all 2 lanes busy/.test(boxed.stdout ?? "") && !/never|LANE-HELD/.test(boxed.stdout ?? ""), boxed.stdout);
    olds.forEach((o) => o.kill());
    check("box-lane: lanes are taken from the highest down, leaving lane-0 and lane-1 to older runs", /LANE-HELD lane 5 after 0s/.test(spawnSync("bash", [lane, path.join(tmp, "locks-order"), "6", "0", "--", "true"], { encoding: "utf8" }).stdout));
    const ramp = path.join(tmp, "locks-ramp");
    const rampEnv = { ...process.env, BOX_RUN_RESERVE_KB: String(2 ** 40), BOX_RAMP_S: "3" };
    const admit = () => spawnSync("bash", [lane, "--shared", ramp, "0", "--", "true"], { encoding: "utf8", env: rampEnv });
    const firstAdmit = admit();
    const rampStart = Date.now();
    const secondAdmit = admit();
    check("box-lane: an admission right after another needs a reserve for it too, logs the count, and passes once the ramp window is over",
      /RAM-OK[^\n]*\(0 admitted/.test(firstAdmit.stdout) && /RAM-WAIT[^\n]*\(1 admitted in the last 3s\)/.test(secondAdmit.stdout) && /RAM-OK[^\n]*\(0 admitted/.test(secondAdmit.stdout) && Date.now() - rampStart >= 3000, firstAdmit.stdout + secondAdmit.stdout);
    check("box-lane: the admissions record keeps only the window's own entries", fs.readFileSync(path.join(ramp, "admissions"), "utf8").trim().split("\n").length === 1);
    const ownRamp = path.join(tmp, "locks-own");
    const admitAs = (id) => spawnSync("bash", [lane, "--shared", ownRamp, "0", "--", "true"], { encoding: "utf8", env: { ...rampEnv, BOX_RUN_ID: id }, timeout: 10000 });
    admitAs("r-a");
    const own = admitAs("r-a");
    const another = admitAs("r-b");
    check("box-lane: a run's own earlier admission is not counted, another run's recent one is", /RAM-OK[^\n]*\(0 admitted/.test(own.stdout) && !/RAM-WAIT/.test(own.stdout) && /RAM-WAIT[^\n]*\([12] admitted in the last 3s\)/.test(another.stdout), own.stdout + another.stdout);
    const laneOnly = path.join(tmp, "locks-laneonly");
    const noRam = spawnSync("bash", [lane, laneOnly, "1", String(2 ** 40), "--", "echo", "lane-ran"], { encoding: "utf8", timeout: 5000 });
    check("box-lane: lane mode starts nothing heavy, so it waits for no RAM and records no admission", noRam.status === 0 && /^lane-ran$/m.test(noRam.stdout) && !/RAM-WAIT/.test(noRam.stdout) && !fs.existsSync(path.join(laneOnly, "admissions")), noRam.stdout);
    const longRun = spawn("bash", [lane, "--shared", locks, "0", "--", "sh", "-c", "echo holding; sleep 6"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => longRun.stdout.on("data", (d) => /holding/.test(String(d)) && r()));
    const parallelStart = Date.now();
    const parallel = spawnSync("bash", [lane, "--shared", locks, "0", "--", "echo", "second-admission"], { encoding: "utf8", timeout: 5000 });
    check("box-lane: a second admission is not held up by a command still running under an earlier one (admit.lock does not leak into it)", parallel.status === 0 && Date.now() - parallelStart < 3000 && /^second-admission$/m.test(parallel.stdout), `${Date.now() - parallelStart} ms ${parallel.stdout}`);
    longRun.kill();
    const phase = (mode, kb, ...cmd) => spawnSync("bash", [lane, "--" + mode, locks, String(kb), "--", ...cmd], { encoding: "utf8" });
    const shared = phase("shared", 0, "echo", "judge-phase");
    check("box-lane: a shared phase re-checks RAM then runs the command", shared.status === 0 && /RAM-OK/.test(shared.stdout) && /RUN-START shared/.test(shared.stdout) && /^judge-phase$/m.test(shared.stdout), shared.stdout);
    check("box-lane: a shared phase with an unmet RAM need never runs", (() => { const r = spawnSync("bash", [lane, "--shared", locks, String(2 ** 40), "--", "echo", "never-run"], { encoding: "utf8", timeout: 1500 }); return !/never-run/.test(r.stdout ?? "") && /RAM-WAIT/.test(r.stdout ?? ""); })());
    const builder = spawn("bash", [lane, "--exclusive", locks, "0", "--", "sh", "-c", "echo building; sleep 4"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => builder.stdout.on("data", (d) => /building/.test(String(d)) && r()));
    const second = phase("exclusive", 0, "echo", "second-build");
    check("box-lane: a second build waits for the first, logs it, then runs", second.status === 0 && /BUILD-WAIT/.test(second.stdout) && /BUILD-LOCK held after [1-9]/.test(second.stdout) && /^second-build$/m.test(second.stdout), second.stdout);
    builder.kill();
    const job = path.join(here, "box-job.sh");
    check("box-job: a run dir outside ~/loom-judge/r-<tree> refused before anything runs", ["/tmp/x", "/root/loom-judge/r-ab", `${process.env.HOME}/loom-judge/r-ab/../../x`, `${process.env.HOME}/loom-judge/r-ab;x`].every((d) => spawnSync("bash", [job, d, locks, "1", "0", "--"], { encoding: "utf8" }).status === 2));
    const failing = spawnSync("bash", [lane, "--shared", locks, "0", "--", "sh", "-c", "exit 7"], { encoding: "utf8" });
    check("box-lane: a phase's exit code is passed through and logged as RUN-END", failing.status === 7 && /^RUN-END shared exit=7$/m.test(failing.stdout), failing.stdout);

    // box-job.sh with a stand-in phase script (its BOX_JOB_PHASES seam): the env it exports, and the owner backstop
    const jobRoot = path.join(os.homedir(), "loom-judge");
    const standIn = path.join(tmp, "phases.sh");
    write(standIn, `#!/usr/bin/env bash\nlocks=$1\nexec bash "${lane}" --shared "$locks" 0 -- sh -c "$PHASE_BODY"\n`);
    const jobRun = async (body, env = {}) => {
      const dir = path.join(jobRoot, `r-${process.pid.toString(16)}${Date.now().toString(16)}`);
      fs.mkdirSync(dir, { recursive: true });
      const child = spawn("bash", [job, dir, locks, "1", "0", "--"], { cwd: dir, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, BOX_JOB_PHASES: standIn, PHASE_BODY: body, ...env } });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      const code = await new Promise((r) => child.on("exit", (c) => r(c)));
      child.stdin.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      return { code, out, dir };
    };
    const envRun = await jobRun("echo ENV TMPDIR=$TMPDIR TMP=$TMP TEMP=$TEMP JOBS=$JUDGE_FILTER_JOBS");
    const tdir = `${envRun.dir}/t`;
    check("box-job: the judge's temp variables point into the run dir and its shards default to 3", envRun.code === 0 && envRun.out.includes(`ENV TMPDIR=${tdir} TMP=${tdir} TEMP=${tdir} JOBS=3`), envRun.out);
    const bystander = spawn("sleep", ["40"], { stdio: "ignore" });
    const reaped = await jobRun("echo pid=$$; exec sleep 41", { BOX_REAP_BELOW_KB: "999999999999" });
    const victim = Number(/pid=(\d+)/.exec(reaped.out)?.[1]);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    check("box-job: the owner backstop ends its own run when MemAvailable is under the reserve, says RAM-REAP and exits 144", reaped.code === 144 && /^RAM-REAP \d+ 999999999999$/m.test(reaped.out) && victim > 1 && !alive(victim), reaped.out);
    check("box-job: the backstop signals nothing but its own group", alive(bystander.pid));
    bystander.kill();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `selftest: ${failed} FAILED` : "selftest: all passed");
process.exit(failed ? 1 : 0);
