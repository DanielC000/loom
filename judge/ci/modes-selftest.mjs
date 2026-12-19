// Usage: node judge/ci/modes-selftest.mjs
// Regression tests for the cargo and scenarios modes of a remote run (request.mjs, job-steps.mjs, cargo-log.mjs, collect.mjs, the workflow's conditionals): each refusal and each command line is asserted, so removing a check turns a line red.
// No network, no push; every repository and download folder is a throwaway directory under $LOOM_SCRATCH_DIR (else the OS temp dir), removed at the end.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSshRunArgs } from "./box-args.mjs";
import { cargoFailedTests, cargoLogProblems, cargoTotals } from "./cargo-log.mjs";
import { probeLinks } from "./links-probe.mjs";
import { canonicalJson } from "./job-json.mjs";
import { CARGO_TEST_S, RUN_S, SCENARIOS_JUDGE_S, WAIT_S, rustBinary, stepsFor } from "./job-steps.mjs";
import { MAX_SCENARIO_ID_CHARS, planMatrix, validateRequest } from "./request.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(process.env.LOOM_SCRATCH_DIR ?? os.tmpdir(), "judge-modes-selftest-"));
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`); };
const refuses = (req) => validateRequest(req).length > 0;
const git = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, encoding: "utf8" });
const node = (script, args, cwd) => spawnSync(process.execPath, [path.join(here, script), ...args], { cwd, encoding: "utf8" });
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const cargo = { mode: "cargo", oses: ["windows", "linux"], tag: "t", packages: ["loom-gateway", "loom-store"], testFilter: ["vault::reader"], expectTests: ["vault::reader::junction_is_refused"] };
const scenarios = { mode: "scenarios", oses: ["windows", "linux"], tag: "t", scenarios: ["a-one", "a-two"], target: "rust" };
const full = { mode: "full", oses: ["linux", "windows"], shards: 2, tag: "t" };
const ctx = { root: path.join(tmp, "root"), out: path.join(tmp, "out"), node: "NODE", platform: "linux", filterJobs: "1" };
const only = (req, os) => planMatrix(req).include.find((j) => j.os === os);

try {
  // request validation
  check("request: a valid cargo request is accepted", !refuses(cargo));
  check("request: a valid workspace cargo request is accepted", !refuses({ mode: "cargo", oses: ["windows"], tag: "t", workspace: true }));
  check("request: a valid scenarios request is accepted", !refuses(scenarios));
  check("request: cargo with neither packages nor workspace refused", refuses({ ...cargo, packages: undefined }));
  check("request: cargo with both packages and workspace refused", refuses({ ...cargo, workspace: true }));
  check("request: workspace false refused", refuses({ mode: "cargo", oses: ["windows"], tag: "t", workspace: false }));
  check("request: a crate name with a shell metacharacter refused", refuses({ ...cargo, packages: ["a;b"] }));
  check("request: an uppercase crate name refused", refuses({ ...cargo, packages: ["Loom"] }));
  check("request: a repeated crate refused", refuses({ ...cargo, packages: ["loom", "loom"] }));
  check("request: an empty package list refused", refuses({ ...cargo, packages: [] }));
  check("request: 17 packages refused", refuses({ ...cargo, packages: Array.from({ length: 17 }, (_, i) => `c${i}`) }));
  check("request: a test filter that is an option refused", refuses({ ...cargo, testFilter: ["--nocapture"] }));
  check("request: a test filter with a space refused", refuses({ ...cargo, testFilter: ["a b"] }));
  check("request: an expectTests name with a slash refused", refuses({ ...cargo, expectTests: ["a/b"] }));
  check("request: shards in cargo mode refused", refuses({ ...cargo, shards: 2 }));
  check("request: mutants in cargo mode refused", refuses({ ...cargo, mutants: ["m1"] }));
  check("request: scenarios in cargo mode refused", refuses({ ...cargo, scenarios: ["a-one"] }));
  check("request: a cargo-only key in scenarios mode refused (packages)", refuses({ ...scenarios, packages: ["loom"] }));
  check("request: a cargo-only key in scenarios mode refused (expectTests)", refuses({ ...scenarios, expectTests: ["a"] }));
  check("request: a cargo-only key in full mode refused", refuses({ mode: "full", oses: ["linux"], shards: 2, tag: "t", testFilter: ["a"] }));
  check("request: target in cargo mode refused", refuses({ ...cargo, target: "rust" }));
  check("request: scenarios without a target refused", refuses({ ...scenarios, target: undefined }));
  check("request: an unknown target refused", refuses({ ...scenarios, target: "go" }));
  check("request: full mode accepts target rust and target ts", !refuses({ ...full, target: "rust" }) && !refuses({ ...full, target: "ts" }));
  check("request: full mode without a target is still accepted", !refuses(full));
  check("request: an unknown or empty target in full mode refused", refuses({ ...full, target: "go" }) && refuses({ ...full, target: "" }) && refuses({ ...full, target: null }));
  check("request: target in mutants mode refused", refuses({ mode: "mutants", oses: ["linux"], tag: "t", mutants: ["m232-clear-by-id-drops-the-id"], target: "rust" }));
  check("request: scenarios mode without ids refused", refuses({ ...scenarios, scenarios: [] }));
  check("request: a scenario id that is an option refused", refuses({ ...scenarios, scenarios: ["--bail"] }));
  check("request: 49 scenario ids refused (48 fit a job's cap)", refuses({ ...scenarios, scenarios: Array.from({ length: 49 }, (_, i) => `s${i}`) }));
  check("request: shards in scenarios mode refused", refuses({ ...scenarios, shards: 2 }));
  check("jobs: 1 and 6 are accepted in scenarios mode", !refuses({ ...scenarios, jobs: 1 }) && !refuses({ ...scenarios, jobs: 6 }));
  check("jobs: 0, 7, 1.5, a string and null are refused", [0, 7, 1.5, "3", null].every((jobs) => refuses({ ...scenarios, jobs })));
  check("jobs: refused in full, cargo and mutants mode", refuses({ mode: "full", oses: ["linux"], shards: 2, tag: "t", jobs: 2 }) && refuses({ ...cargo, jobs: 2 }) && refuses({ mode: "mutants", oses: ["linux"], tag: "t", mutants: ["m1"], jobs: 2 }));
  check("jobs: the plan carries the value on every OS's job, and no jobs key when the request has none", planMatrix({ ...scenarios, jobs: 3 }).include.every((j) => j.jobs === 3) && planMatrix(scenarios).include.every((j) => !("jobs" in j)));
  {
    const mutant = path.join(here, `.request-mutant-${process.pid}.mjs`);
    try {
      fs.writeFileSync(mutant, fs.readFileSync(path.join(here, "request.mjs"), "utf8").replace(/^.*jobs must be an integer.*$/m, ""));
      const m = await import(pathToFileURL(mutant).href);
      check("jobs: control: with the range check removed a jobs of 7 is accepted, so the refusal above is that check's", m.validateRequest({ ...scenarios, jobs: 7 }).length === 0);
    } finally { fs.rmSync(mutant, { force: true }); }
  }
  // every id the judge's own loader (run.mjs) finds
  const scenarioDir = path.join(here, "..", "scenarios");
  const corpus = [];
  for (const f of fs.readdirSync(scenarioDir).filter((n) => n.endsWith(".mjs")).sort()) corpus.push(...(await import(pathToFileURL(path.join(scenarioDir, f)).href)).default.map((s) => s.id));
  const byLength = [...corpus].sort((a, b) => b.length - a.length);
  const MARGIN = 10;
  check("corpus: the loader found the judge's scenarios", corpus.length > 1000, `${corpus.length}`);
  check("corpus: every id is accepted as a scenarios request", corpus.every((id) => !refuses({ ...scenarios, scenarios: [id] })), corpus.filter((id) => refuses({ ...scenarios, scenarios: [id] })).map((id) => `${id.length}:${id}`).join(" "));
  check(`corpus: the longest id (${byLength[0].length}) leaves a margin of ${MARGIN} under the cap (${MAX_SCENARIO_ID_CHARS})`, MAX_SCENARIO_ID_CHARS - byLength[0].length >= MARGIN);
  check("request: an id one over the cap refused", refuses({ ...scenarios, scenarios: ["a".repeat(MAX_SCENARIO_ID_CHARS + 1)] }) && !refuses({ ...scenarios, scenarios: ["a".repeat(MAX_SCENARIO_ID_CHARS)] }));
  const longestRequest = { ...scenarios, scenarios: byLength.slice(0, 48) };
  check("corpus: a request of the 48 longest ids validates and plans one job per OS carrying them", !refuses(longestRequest) && planMatrix(longestRequest).include.every((j) => j.ids.length === 48 && /^(windows|linux)-scenarios$/.test(j.name)));
  check("corpus: ssh-run's --scenarios accepts the longest id and refuses one over the cap", parseSshRunArgs(["--host", "h", "--commit", "a".repeat(40), "--out", "o", "--scenarios", byLength[0]]).problems.length === 0 && parseSshRunArgs(["--host", "h", "--commit", "a".repeat(40), "--out", "o", "--scenarios", "a".repeat(MAX_SCENARIO_ID_CHARS + 1)]).problems.length > 0);
  check("request: wholeControl in scenarios mode refused", refuses({ ...scenarios, wholeControl: true }));
  check("request: an unknown mode names the modes", validateRequest({ ...cargo, mode: "bogus" }).some((m) => /cargo/.test(m) && /scenarios/.test(m)));
  check("request: the existing full and mutants requests are still accepted", !refuses({ mode: "full", oses: ["linux"], shards: 2, tag: "t" }) && !refuses({ mode: "mutants", oses: ["linux"], mutants: ["m232-clear-by-id-drops-the-id"], tag: "t" }));

  // the job matrix
  const cargoJobs = planMatrix(cargo).include;
  check("plan: cargo plans one job per os, named by os and mode only", cargoJobs.map((j) => j.name).join() === "windows-cargo,linux-cargo", cargoJobs.map((j) => j.name).join());
  check("plan: cargo jobs run on the pinned runners and carry a timeout", cargoJobs[0].runner === "windows-2025" && cargoJobs[1].runner === "ubuntu-24.04" && cargoJobs.every((j) => j.kind === "cargo" && j.timeoutMinutes > 0));
  check("plan: a workspace job carries workspace and no packages", planMatrix({ mode: "cargo", oses: ["windows"], tag: "t", workspace: true }).include[0].workspace === true && planMatrix({ mode: "cargo", oses: ["windows"], tag: "t", workspace: true }).include[0].packages === undefined);
  const scenarioJobs = planMatrix(scenarios).include;
  check("plan: scenarios plans one job per os, named by os and mode only", scenarioJobs.map((j) => j.name).join() === "windows-scenarios,linux-scenarios", scenarioJobs.map((j) => j.name).join());
  check("plan: scenarios jobs carry the target and the exact ids", scenarioJobs.every((j) => j.kind === "scenarios" && j.target === "rust" && j.ids.join() === "a-one,a-two"));
  check("plan: no job name carries a crate, a filter or a scenario id", [...cargoJobs, ...scenarioJobs].every((j) => !/gateway|store|vault|a-one|a-two/.test(j.name)));
  const fullRustJobs = planMatrix({ ...full, target: "rust" }).include;
  check("plan: a full rust request plans one chunk job per os and shard, each carrying target rust", fullRustJobs.length === 4 && fullRustJobs.every((j) => j.kind === "chunk" && j.target === "rust"), JSON.stringify(fullRustJobs));
  check("plan: a full request without a target plans jobs with no target key (byte-identical to before)", planMatrix(full).include.every((j) => j.kind === "chunk" && !("target" in j)) && canonicalJson(planMatrix(full).include[0]) === canonicalJson({ os: "linux", runner: "ubuntu-24.04", kind: "chunk", shard: 0, shards: 2, name: "linux-chunk-0-of-2" }));
  check("plan: a full ts request carries target ts", planMatrix({ ...full, target: "ts" }).include.every((j) => j.target === "ts"));
  check("plan: a single-os cargo request plans one job",planMatrix({ ...cargo, oses: ["windows"] }).include.length === 1);

  // the command lines
  const cargoStep = stepsFor(only(cargo, "windows"), ctx);
  const cargoArgs = cargoStep[0].args;
  check("steps: a cargo job is one step into <name>.txt", cargoStep.length === 1 && cargoStep[0].log === "windows-cargo.txt" && cargoStep[0].cmd === "cargo");
  check("steps: cargo test always carries --locked", cargoArgs[0] === "test" && cargoArgs.includes("--locked"), cargoArgs.join(" "));
  check("steps: the packages become -p flags in request order", cargoArgs.join(" ").includes("-p loom-gateway -p loom-store"), cargoArgs.join(" "));
  check("steps: a package job has no --workspace", !cargoArgs.includes("--workspace"));
  const wsArgs = stepsFor({ kind: "cargo", name: "windows-cargo", workspace: true }, ctx)[0].args;
  check("steps: a workspace job passes --workspace and no -p", wsArgs.includes("--workspace") && !wsArgs.includes("-p"), wsArgs.join(" "));
  check("steps: the test filter comes after a lone -- and every cargo flag before it", cargoArgs.indexOf("--") > cargoArgs.indexOf("loom-store") && cargoArgs.slice(cargoArgs.indexOf("--") + 1).join() === "vault::reader" && cargoArgs.indexOf("--locked") < cargoArgs.indexOf("--"), cargoArgs.join(" "));
  check("steps: a cargo job runs with LOOM_TEST_NO_SKIP=1", cargoStep[0].env.LOOM_TEST_NO_SKIP === "1", JSON.stringify(cargoStep[0].env));
  check("steps: no other job gets LOOM_TEST_NO_SKIP", [...stepsFor(only(scenarios, "windows"), ctx), ...stepsFor(only({ ...scenarios, target: "ts" }, "linux"), ctx), ...stepsFor({ kind: "chunk", name: "linux-chunk-0-of-2", shard: 0, shards: 2 }, ctx), ...stepsFor({ kind: "mutant", name: "linux-m1", mutant: "m1" }, ctx)].every((s) => s.env?.LOOM_TEST_NO_SKIP === undefined));
  check("steps: cargo test runs every test binary even after one fails (--no-fail-fast, before the --), so a red run still reports every crate", cargoArgs.includes("--no-fail-fast") && cargoArgs.indexOf("--no-fail-fast") < cargoArgs.indexOf("--"), cargoArgs.join(" "));
  check("steps: no filter, no --", !stepsFor({ kind: "cargo", name: "x-cargo", packages: ["loom"] }, ctx)[0].args.includes("--"));
  check("steps: cargo output is colourless and progress-free so no escape code hides a path from the scrubber", cargoArgs.join(" ").includes("--color never") && cargoStep[0].env.CARGO_TERM_PROGRESS_WHEN === "never");
  check("steps: the cargo test cap is under the job's timeout", CARGO_TEST_S < cargoJobs[0].timeoutMinutes * 60);

  const rust = stepsFor(only(scenarios, "windows"), ctx);
  check("steps: a target-rust scenarios job builds first, then judges", rust.length === 2 && rust[0].cmd === "cargo" && rust[0].args.join(" ") === "build --locked --color never -p loom" && rust[1].cmd === "NODE" && rust[0].log === "windows-scenarios-build.txt" && rust[1].log === "windows-scenarios.txt", JSON.stringify(rust.map((s) => s.args)));
  check("steps: a failed Rust build stops the job before the judge", rust[0].stopOnFail === true && !rust[1].stopOnFail);
  check("steps: the judge gets the exact ids and one shard process", rust[1].args.join(" ").endsWith("--jobs 1 --scenario-id a-one,a-two"), rust[1].args.join(" "));
  check("steps: a target-rust judge step sets JUDGE_TARGET=rust", rust[1].env?.JUDGE_TARGET === "rust", JSON.stringify(rust[1].env));
  check("steps: JUDGE_DAEMON_CMD is a JSON array naming the built binary", JSON.stringify([rustBinary(ctx.root, "linux")]) === rust[1].env?.JUDGE_DAEMON_CMD, JSON.stringify(rust[1].env));
  const rustChunk0 = stepsFor(fullRustJobs.find((j) => j.os === "linux" && j.shard === 0), ctx);
  const rustChunk1 = stepsFor(fullRustJobs.find((j) => j.os === "linux" && j.shard === 1), ctx);
  const binaryEnv = { JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD: JSON.stringify([rustBinary(ctx.root, "linux")]) };
  check("steps: a full rust chunk job builds the daemon once first, with the same step a rust scenarios job uses", rustChunk0[0].cmd === "cargo" && rustChunk0.filter((s) => s.cmd === "cargo").length === 1 && rustChunk0[0].log === "linux-chunk-0-of-2-build.txt" && rustChunk0[0].args.join(" ") === rust[0].args.join(" ") && rustChunk0[0].stopOnFail === true && JSON.stringify(rustChunk0[0].env) === JSON.stringify(rust[0].env), JSON.stringify(rustChunk0));
  check("steps: a full rust chunk step carries JUDGE_TARGET=rust and JUDGE_DAEMON_CMD naming the built binary (the TS daemon can never be judged by mistake)", JSON.stringify(rustChunk0.at(-1).env) === JSON.stringify(binaryEnv) && JSON.stringify(rustChunk1.at(-1).env) === JSON.stringify(binaryEnv) && /run-chunk\.mjs$/.test(rustChunk1.at(-1).args[0]), JSON.stringify([rustChunk0.at(-1), rustChunk1.at(-1)]));
  check("steps: chunk 0 of a full rust job keeps the preflight between the build and the chunk, with no judge env", rustChunk0.map((s) => s.log).join() === "linux-chunk-0-of-2-build.txt,linux-chunk-0-of-2-preflight.txt,linux-chunk-0-of-2.txt" && rustChunk0[1].env === undefined && rustChunk1.map((s) => s.log).join() === "linux-chunk-1-of-2-build.txt,linux-chunk-1-of-2.txt");
  const plainChunk = stepsFor(only(full, "linux"), ctx);
  const tsChunk = stepsFor(only({ ...full, target: "ts" }, "linux"), ctx);
  check("steps: a full job without a target is unchanged (preflight and chunk, no build, no env, the old cap)", plainChunk.map((s) => s.log).join() === "linux-chunk-0-of-2-preflight.txt,linux-chunk-0-of-2.txt" && plainChunk.every((s) => s.env === undefined) && plainChunk[1].runS === RUN_S);
  check("steps: a full ts job builds nothing and sets no judge env", tsChunk.every((s) => s.cmd !== "cargo" && s.env === undefined));
  check("steps: the binary is loom.exe on win32 and loom elsewhere",path.basename(rustBinary("r", "win32")) === "loom.exe" && path.basename(rustBinary("r", "linux")) === "loom");
  const ts = stepsFor(only({ ...scenarios, target: "ts" }, "linux"), ctx);
  check("steps: a target-ts scenarios job is one judge step with no Rust env and no cargo", ts.length === 1 && ts[0].cmd === "NODE" && !ts[0].env && !ts.some((s) => s.cmd === "cargo"), JSON.stringify(ts));
  check("steps: the box's target-less scenarios job is the same as target ts", stepsFor({ kind: "scenarios", name: "linux-scenarios", ids: ["a-one"] }, ctx).length === 1);

  // cargo log reading
  const logOf = (lines, result = "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s", exit = 0) => `RAM-GATE waited 0s\n${lines.map((l) => `test ${l}`).join("\n")}\n${result}\nEXIT=${exit}\n`;
  const good = logOf(["vault::reader::junction_is_refused ... ok", "vault::reader::other ... ok"]);
  check("cargo-log: a run with passing tests and no expectation is clean", cargoLogProblems(good).length === 0);
  check("cargo-log: totals are summed over every test result line", JSON.stringify(cargoTotals(`${good}test result: FAILED. 2 passed; 1 failed; 4 ignored; 0 measured; 0 filtered out\n`)) === JSON.stringify({ passed: 5, failed: 1, ignored: 4 }));
  check("cargo-log: a log with no test result line is refused", cargoLogProblems("EXIT=0\n").some((m) => /no `test result:`/.test(m)));
  const zero = logOf([], "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.00s");
  check("cargo-log: 0 tests run is refused", cargoLogProblems(zero).some((m) => /0 tests/.test(m)));
  check("cargo-log: an expected test that ran ok is accepted", cargoLogProblems(good, ["vault::reader::junction_is_refused"]).length === 0);
  check("cargo-log: an expected test that never ran is refused by name", cargoLogProblems(good, ["vault::reader::missing"]).some((m) => /vault::reader::missing never ran/.test(m)));
  const ignored = logOf(["vault::reader::junction_is_refused ... ignored", "vault::reader::other ... ok"]);
  check("cargo-log: an expected test that is ignored is refused and says ignored", cargoLogProblems(ignored, ["vault::reader::junction_is_refused"]).some((m) => /junction_is_refused is ignored, so it did not run/.test(m)), JSON.stringify(cargoLogProblems(ignored, ["vault::reader::junction_is_refused"])));
  const red = logOf(["vault::reader::junction_is_refused ... FAILED", "vault::reader::other ... ok"], "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out");
  check("cargo-log: a red run is not a problem: an expected test that FAILED is a verdict, not a refusal", cargoLogProblems(red, ["vault::reader::junction_is_refused"]).length === 0, JSON.stringify(cargoLogProblems(red, ["vault::reader::junction_is_refused"])));
  check("cargo-log: the failed test names are listed in full", JSON.stringify(cargoFailedTests(red)) === JSON.stringify(["vault::reader::junction_is_refused"]) && cargoFailedTests(good).length === 0);
  check("cargo-log: a log with CRLF line ends is read the same", cargoLogProblems(good.replace(/\n/g, "\r\n"), ["vault::reader::junction_is_refused"]).length === 0);
  const collide = logOf(["agents::tests::an_update_clears ... ok", "profiles::tests::an_update_clears_each_nullable_one ... ok", "projects::tests::concurrent_replaces ... ok", "platform_config::tests::concurrent_replaces ... ok", "a::foo_bar ... ok"]);
  check("cargo-log: a want that is only a prefix of a test name never ran", cargoLogProblems(collide, ["profiles::tests::an_update_clears"]).some((m) => /never ran/.test(m)) && cargoLogProblems(collide, ["a::foo"]).some((m) => /never ran/.test(m)));
  check("cargo-log: a want that is a suffix inside a name, not on a :: boundary, never ran", cargoLogProblems(collide, ["update_clears"]).some((m) => /never ran/.test(m)));
  check("cargo-log: a different module's test never satisfies a want naming a module that has no such test", cargoLogProblems(collide, ["profiles::tests::an_update_writes_only_the_named_fields_and_null_clears"]).some((m) => /never ran/.test(m)));
  const amb = cargoLogProblems(collide, ["concurrent_replaces"]);
  check("cargo-log: a leaf in two modules is refused as ambiguous, naming both tests", amb.length === 1 && /ambiguous/.test(amb[0]) && /projects::tests::concurrent_replaces/.test(amb[0]) && /platform_config::tests::concurrent_replaces/.test(amb[0]), JSON.stringify(amb));
  check("cargo-log: the exact full path of one of those tests is accepted", cargoLogProblems(collide, ["projects::tests::concurrent_replaces"]).length === 0);
  check("cargo-log: a module-qualified tail of the full path is accepted", cargoLogProblems(collide, ["tests::concurrent_replaces", "agents::tests::an_update_clears"]).some((m) => /ambiguous/.test(m)) && cargoLogProblems(collide, ["agents::tests::an_update_clears"]).length === 0);
  check("cargo-log: an unambiguous leaf is accepted", cargoLogProblems(collide, ["an_update_clears"]).length === 0 && cargoLogProblems(collide, ["an_update_clears_each_nullable_one"]).length === 0);
  const hdr = (crate, line) => `     Running unittests src/lib.rs (target/debug/deps/${crate}-0123abcd)\n${line}\n`;
  const twoCrates = `${hdr("loom_gateway", "test vault::t ... ok")}${hdr("loom_store", "test vault::t ... ok")}test result: ok. 2 passed; 0 failed; 0 ignored\nEXIT=0\n`;
  const crateAmb = cargoLogProblems(twoCrates, ["vault::t"]);
  check("cargo-log: a want whose path matches tests in two crate binaries is refused as ambiguous, naming both binaries", crateAmb.length === 1 && /ambiguous/.test(crateAmb[0]) && /loom_gateway: vault::t/.test(crateAmb[0]) && /loom_store: vault::t/.test(crateAmb[0]), JSON.stringify(crateAmb));
  check("cargo-log: a Windows .exe binary header is read the same", cargoLogProblems(twoCrates.replace(/\/deps\//g, "\\deps\\").replace(/-0123abcd/g, "-0123abcd.exe"), ["vault::t"]).some((m) => /ambiguous/.test(m)));
  check("cargo-log: the same path twice in ONE crate binary is not ambiguous", cargoLogProblems(`${hdr("loom_store", "test vault::t ... ok")}test vault::t ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored\n`, ["vault::t"]).length === 0);
  const panics = logOf(["a::needs_panic - should panic ... FAILED", "a::other - should panic ... ok"], "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out");
  check("cargo-log: a FAILED should_panic test is listed by name in the failed tests", JSON.stringify(cargoFailedTests(panics)) === JSON.stringify(["a::needs_panic"]), JSON.stringify(cargoFailedTests(panics)));
  check("cargo-log: a should_panic test is found by an expected name", cargoLogProblems(panics, ["a::other"]).length === 0 && cargoLogProblems(panics, ["a::missing"]).some((m) => /never ran/.test(m)));
  check("cargo-log: one test name printed by two test binaries is one test, not ambiguous", cargoLogProblems(logOf(["a::t ... ok", "a::t ... ok"]), ["t"]).length === 0);
  check("cargo-log: a test with ignored in its name that ran ok is not ignored", cargoLogProblems(logOf(["a::ignored_case ... ok"]), ["a::ignored_case"]).length === 0);

  // collect: a throwaway repository, snapshots of a cargo and a scenarios request, and downloads shaped like the workflow's artifacts
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  write(path.join(repo, "a.txt"), "tip\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "tip");
  const tip = git(repo, "rev-parse", "HEAD").stdout.trim();
  const snapshot = (name, req) => {
    const file = path.join(tmp, `${name}.json`);
    write(file, JSON.stringify(req));
    const made = node("make-snapshot.mjs", [tip, file, `judge-run/${name}`], repo);
    const field = (k) => new RegExp(`^${k}=(\\S+)`, "m").exec(made.stdout)?.[1];
    return { made, snap: field("snapshot"), snapTree: field("snapshotTree"), sourceTree: field("sourceTree") };
  };
  const cs = snapshot("cargo", cargo);
  const ss = snapshot("scen", scenarios);
  check("make-snapshot: a cargo and a scenarios request each make a snapshot", /^[0-9a-f]{40}$/.test(cs.snap ?? "") && /^[0-9a-f]{40}$/.test(ss.snap ?? ""), cs.made.stderr + ss.made.stderr);
  const daemonLine = (j) => (j.target === "rust" ? "judge: target=rust elements=1 daemon=/r/target/debug/loom\n" : "judge: target=unset elements=2 daemon=node /r/packages/daemon/dist/index.js\n");
  const download = (name, s, req, { logs = {}, build = {}, skipBuild = [], omitJobs = [], received = {} } = {}) => {
    const dl = path.join(tmp, name);
    for (const j of planMatrix(req).include.filter((x) => !omitJobs.includes(x.name))) {
      const prov = { job: j.name, jobJson: j.name in received ? received[j.name] : canonicalJson(j), sourceTree: s.sourceTree, tree: s.snapTree, git: "git version 2", node: "v22", pnpm: "10", sourceTip: tip, runId: "1", runAttempt: "1", imageOs: "x", imageVersion: "1", fileSymlink: "ok", dirSymlink: "failed (EPERM)", junction: "ok" };
      write(path.join(dl, `judge-${j.name}`, `${j.name}-provenance.txt`), `${Object.entries(prov).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
      write(path.join(dl, `judge-${j.name}`, `${j.name}.txt`), logs[j.name] ?? (j.kind === "cargo" ? good : j.kind === "scenarios" || j.target ? `${daemonLine(j)}EXIT=0\n` : "EXIT=0\n"));
      if (j.kind === "chunk" && j.shard === 0) write(path.join(dl, `judge-${j.name}`, `${j.name}-preflight.txt`), "EXIT=0\n");
      if ((j.kind === "scenarios" || j.kind === "chunk") && j.target === "rust" && !skipBuild.includes(j.name)) write(path.join(dl, `judge-${j.name}`, `${j.name}-build.txt`), build[j.name] ?? "EXIT=0\n");
    }
    return dl;
  };
  const collect = (dl, dest, s) => node("collect.mjs", [dl, path.join(tmp, dest), "--snapshot", s.snap], repo);
  const readSummary = (dest) => fs.readFileSync(path.join(tmp, dest, "SUMMARY.txt"), "utf8");

  const okC = collect(download("dl-c-ok", cs, cargo), "dest-c-ok", cs);
  check("collect: a complete cargo run is collected", okC.status === 0, okC.stderr);
  const sumC = okC.status === 0 ? readSummary("dest-c-ok") : "";
  check("collect: SUMMARY names the cargo scope", /^mode=cargo$/m.test(sumC) && /^packages=loom-gateway,loom-store$/m.test(sumC) && /^locked=true$/m.test(sumC) && /^testFilter=vault::reader$/m.test(sumC) && /^expectTests=vault::reader::junction_is_refused$/m.test(sumC) && /^coverage=PARTIAL/m.test(sumC), sumC);
  check("collect: SUMMARY gives each cargo job's test counts", /^windows-cargo\tEXIT=0\ttests=3 passed, 0 failed, 0 ignored\t/m.test(sumC), sumC);
  check("collect: SUMMARY gives each cargo job's recorded link capabilities", /^windows-cargo\t.*\tfileSymlink=ok\tdirSymlink=failed \(EPERM\)\tjunction=ok\t/m.test(sumC), sumC);
  const longest = Math.max(0, ...fs.readdirSync(path.join(tmp, "dest-c-ok"), { recursive: true }).map((p) => `judge/runs/0123456789abcdef-r1/${String(p).split(path.sep).join("/")}`.length));
  check("collect: every collected cargo path is far under the 200-character limit", longest > 0 && longest < 120, String(longest));
  const zeroC = collect(download("dl-c-zero", cs, cargo, { logs: { "windows-cargo": zero, "linux-cargo": good } }), "dest-c-zero", cs);
  check("collect: a cargo job that ran 0 tests is refused and writes nothing", zeroC.status === 1 && /windows-cargo: cargo ran 0 tests/.test(zeroC.stderr) && !fs.existsSync(path.join(tmp, "dest-c-zero")), zeroC.stderr);
  const missC = collect(download("dl-c-miss", cs, cargo, { logs: { "windows-cargo": logOf(["vault::other ... ok"]), "linux-cargo": good } }), "dest-c-miss", cs);
  check("collect: an expected test that never ran is refused", missC.status === 1 && /windows-cargo: expected test vault::reader::junction_is_refused never ran/.test(missC.stderr), missC.stderr);
  const ignC = collect(download("dl-c-ign", cs, cargo, { logs: { "windows-cargo": logOf(["vault::reader::junction_is_refused ... ignored", "a ... ok"]), "linux-cargo": good } }), "dest-c-ign", cs);
  check("collect: an expected test that is ignored is refused and says so", ignC.status === 1 && /windows-cargo: expected test vault::reader::junction_is_refused: vault::reader::junction_is_refused is ignored, so it did not run/.test(ignC.stderr), ignC.stderr);
  const redLog = logOf(["vault::reader::junction_is_refused ... FAILED", "vault::reader::other ... ok"], "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out", 101);
  const redC = collect(download("dl-c-red", cs, cargo, { logs: { "windows-cargo": redLog, "linux-cargo": good } }), "dest-c-red", cs);
  const redSummary = redC.status === 0 ? readSummary("dest-c-red") : "";
  check("collect: a red cargo job is collected, not refused, so a mutant's kill is citable", redC.status === 0, redC.stderr);
  check("collect: SUMMARY gives the red job's EXIT and the full names of its failed tests", /^windows-cargo\tEXIT=101\ttests=1 passed, 1 failed, 0 ignored\tfailedTests=vault::reader::junction_is_refused\t/m.test(redSummary), redSummary);
  const hangLog = "RAM-GATE waited 0s\nRUN-TIMEOUT after 5400000ms\nEXIT=124\n";
  const hangC = collect(download("dl-c-hang", cs, cargo, { logs: { "windows-cargo": hangLog, "linux-cargo": good } }), "dest-c-hang", cs);
  check("collect: a job the hard cap killed is collected for its log and flagged incomplete, never refused as a log with no test result", hangC.status === 1 && /INCOMPLETE/.test(hangC.stderr) && !/no `test result:`/.test(hangC.stderr) && fs.existsSync(path.join(tmp, "dest-c-hang", "judge-windows-cargo", "windows-cargo.txt")), hangC.stderr);
  const noneC = collect(download("dl-c-none", cs, cargo, { logs: { "windows-cargo": "RAM-GATE waited 0s\nEXIT=0\n", "linux-cargo": good } }), "dest-c-none", cs);
  check("collect: a cargo log with no test result line is refused", noneC.status === 1 && /no `test result:`/.test(noneC.stderr), noneC.stderr);

  const okS = collect(download("dl-s-ok", ss, scenarios), "dest-s-ok", ss);
  check("collect: a complete Rust scenarios run is collected", okS.status === 0, okS.stderr);
  const sumS = okS.status === 0 ? readSummary("dest-s-ok") : "";
  check("collect: SUMMARY names the scenarios scope", /^mode=scenarios$/m.test(sumS) && /^target=rust$/m.test(sumS) && /^scenarios=a-one,a-two$/m.test(sumS) && /^coverage=PARTIAL, the listed scenarios only$/m.test(sumS), sumS);
  const noBuild = collect(download("dl-s-nobuild", ss, scenarios, { skipBuild: ["windows-scenarios"] }), "dest-s-nobuild", ss);
  check("collect: a Rust scenarios job without its cargo build log is refused", noBuild.status === 1 && /windows-scenarios has no cargo build log/.test(noBuild.stderr), noBuild.stderr);
  const unfinished = collect(download("dl-s-unfin", ss, scenarios, { build: { "windows-scenarios": "RAM-GATE waited 0s\n" } }), "dest-s-unfin", ss);
  check("collect: a cargo build log with no EXIT= line is refused", unfinished.status === 1 && /cargo build never finished/.test(unfinished.stderr), unfinished.stderr);

  // --tree --request: the cargo checks and the plan without a snapshot object in the repository
  const reqFile = path.join(tmp, "cargo-request.json");
  write(reqFile, JSON.stringify({ ...cargo, sourceTip: tip, sourceTree: cs.sourceTree }));
  const treeCollect = (dl, dest, ...extra) => node("collect.mjs", [dl, path.join(tmp, dest), "--tree", cs.sourceTree, ...extra], repo);
  const treeOk = treeCollect(download("dl-t-ok", cs, cargo), "dest-t-ok", "--request", reqFile);
  check("collect --tree --request: a complete run is collected", treeOk.status === 0, treeOk.stderr);
  const treeSummary = treeOk.status === 0 ? readSummary("dest-t-ok") : "";
  check("collect --tree --request: SUMMARY names the scope, the plan and the tests, and says where the plan came from", /^mode=cargo$/m.test(treeSummary) && /^jobsPlanned=2$/m.test(treeSummary) && /^complete=yes$/m.test(treeSummary) && /^requestFile=given with --request/m.test(treeSummary) && /tests=3 passed/.test(treeSummary), treeSummary);
  const treeZero = treeCollect(download("dl-t-zero", cs, cargo, { logs: { "windows-cargo": zero, "linux-cargo": good } }), "dest-t-zero", "--request", reqFile);
  check("collect --tree --request: the cargo checks run (0 tests refused)", treeZero.status === 1 && /cargo ran 0 tests/.test(treeZero.stderr), treeZero.stderr);
  const treeMiss = treeCollect(download("dl-t-miss", cs, cargo, { logs: { "windows-cargo": logOf(["vault::other ... ok"]), "linux-cargo": good } }), "dest-t-miss", "--request", reqFile);
  check("collect --tree --request: the cargo checks run (a never-run expected test refused)", treeMiss.status === 1 && /expected test .* never ran/.test(treeMiss.stderr), treeMiss.stderr);
  const treeJobMissing = treeCollect(download("dl-t-nojob", cs, cargo, { omitJobs: ["linux-cargo"] }), "dest-t-nojob", "--request", reqFile);
  check("collect --tree --request: a planned job that is absent is refused", treeJobMissing.status === 1 && /planned job linux-cargo has no provenance/.test(treeJobMissing.stderr), treeJobMissing.stderr);
  const wrongTree = node("collect.mjs", [download("dl-t-wrong", cs, cargo), path.join(tmp, "dest-t-wrong"), "--tree", "1".repeat(40), "--request", reqFile], repo);
  write(path.join(tmp, "cargo-request-tree.json"), JSON.stringify({ ...cargo, sourceTip: tip, sourceTree: "2".repeat(40) }));
  const reqTreeMismatch = treeCollect(download("dl-t-rt", cs, cargo), "dest-t-rt", "--request", path.join(tmp, "cargo-request-tree.json"));
  check("collect --tree --request: a request naming another source tree is refused", reqTreeMismatch.status === 1 && /must be the --tree value/.test(reqTreeMismatch.stderr), reqTreeMismatch.stderr);
  check("collect --tree --request: provenance of another source tree is still refused", wrongTree.status === 1 && /is not the expected/.test(wrongTree.stderr), wrongTree.stderr);
  const withSnapshot = node("collect.mjs", [download("dl-t-snap", cs, cargo), path.join(tmp, "dest-t-snap"), "--snapshot", cs.snap, "--request", reqFile], repo);
  check("collect: --request is a usage error with --snapshot", withSnapshot.status === 2, withSnapshot.stderr);
  const noArg = node("collect.mjs", [download("dl-t-noarg", cs, cargo), path.join(tmp, "dest-t-noarg"), "--tree", cs.sourceTree, "--request"], repo);
  check("collect: --request with no file is a usage error", noArg.status === 2, noArg.stderr);

  // expectOses: a Windows-only expected test never runs on the Linux job, so only the named OSes must show it
  check("request: expectOses naming an os of the request is accepted", !refuses({ ...cargo, expectOses: ["windows"] }));
  check("request: expectOses naming an os the request does not run refused", refuses({ ...cargo, oses: ["windows"], expectOses: ["linux"] }));
  check("request: expectOses without expectTests refused", refuses({ ...cargo, expectTests: undefined, expectOses: ["windows"] }));
  check("request: an empty or repeated expectOses refused", refuses({ ...cargo, expectOses: [] }) && refuses({ ...cargo, expectOses: ["windows", "windows"] }));
  check("request: expectOses in scenarios mode refused", refuses({ ...scenarios, expectOses: ["windows"] }));
  const linuxLacks = logOf(["vault::other ... ok"]);
  const eoOk = treeCollect(download("dl-eo-ok", cs, cargo, { logs: { "windows-cargo": good, "linux-cargo": linuxLacks } }), "dest-eo-ok", "--request", reqFile, "--expect-os", "windows");
  check("collect --tree --request: with --expect-os windows, a Linux log without the Windows-only test is collected", eoOk.status === 0, eoOk.stderr);
  check("collect --tree --request: SUMMARY names expectOses and that it came from the flag", eoOk.status === 0 && /^expectOses=windows \(collect flag --expect-os\)$/m.test(readSummary("dest-eo-ok")));
  const eoNo = treeCollect(download("dl-eo-no", cs, cargo, { logs: { "windows-cargo": good, "linux-cargo": linuxLacks } }), "dest-eo-no", "--request", reqFile);
  check("collect --tree --request: without --expect-os, the same Linux log is refused", eoNo.status === 1 && /linux-cargo: expected test .* never ran/.test(eoNo.stderr), eoNo.stderr);
  const eoWin = treeCollect(download("dl-eo-win", cs, cargo, { logs: { "windows-cargo": linuxLacks, "linux-cargo": good } }), "dest-eo-win", "--request", reqFile, "--expect-os", "windows");
  check("collect --tree --request: --expect-os windows still refuses a Windows log that lacks the test", eoWin.status === 1 && /windows-cargo: expected test .* never ran/.test(eoWin.stderr), eoWin.stderr);

  // a real Rust test path can be long: expectTests and testFilter take names up to 200 characters
  const long90 = `${"a_module::".repeat(8)}an_eighty_six_or_longer_test_name_for_the_windows_short_name_case`;
  const long200 = "x".repeat(200);
  check("request: an expectTests name of more than 80 characters is accepted", long90.length > 80 && !refuses({ ...cargo, expectTests: [long90] }), String(long90.length));
  check("request: a testFilter name of more than 80 characters is accepted", !refuses({ ...cargo, testFilter: [long90] }));
  check("request: a 200-character name is accepted and a 201-character one refused", !refuses({ ...cargo, expectTests: [long200] }) && refuses({ ...cargo, expectTests: [`${long200}y`] }));
  check("cargo-log: a name of more than 80 characters is found in a log", cargoLogProblems(logOf([`${long90} ... ok`]), [long90]).length === 0 && cargoLogProblems(good, [long90]).some((m) => /never ran/.test(m)));

  // a collect-only choice is a flag, never an edited request
  const reqWithEo = path.join(tmp, "cargo-request-eo.json");
  write(reqWithEo, JSON.stringify({ ...cargo, sourceTip: tip, sourceTree: cs.sourceTree, expectOses: ["windows"] }));
  const eoEdited = treeCollect(download("dl-eo-ed", cs, cargo), "dest-eo-ed", "--request", reqWithEo);
  check("collect --tree --request: a request carrying expectOses is refused, the flag is the way", eoEdited.status === 1 && /pass --expect-os/.test(eoEdited.stderr), eoEdited.stderr);
  const eoNoReq = node("collect.mjs", [download("dl-eo-nr", cs, cargo), path.join(tmp, "dest-eo-nr"), "--tree", cs.sourceTree, "--expect-os", "windows"], repo);
  check("collect: --expect-os without --request is a usage error", eoNoReq.status === 2, eoNoReq.stderr);
  const eoOs = treeCollect(download("dl-eo-os", cs, cargo), "dest-eo-os", "--request", reqFile, "--expect-os", "macos");
  check("collect --tree --request: --expect-os naming an OS the request does not run is refused", eoOs.status === 1 && /names only OSes of the request/.test(eoOs.stderr), eoOs.stderr);

  // a request without a sourceTree is tied to nothing that ran
  const reqNoTree = path.join(tmp, "cargo-request-notree.json");
  write(reqNoTree, JSON.stringify(cargo));
  const noTree = treeCollect(download("dl-t-nt", cs, cargo), "dest-t-nt", "--request", reqNoTree);
  check("collect --tree --request: a request with no sourceTree is refused", noTree.status === 1 && /must carry the sourceTree/.test(noTree.stderr) && !fs.existsSync(path.join(tmp, "dest-t-nt")), noTree.stderr);

  // the job the runner received must be the planned one, in both collect modes
  const wsJob = canonicalJson({ ...only(cargo, "windows"), packages: undefined, workspace: true });
  const swapped = { "windows-cargo": wsJob };
  const swSnap = collect(download("dl-c-sw", cs, cargo, { received: swapped }), "dest-c-sw", cs);
  check("collect --snapshot: a job that received a workspace job where the plan names two packages is refused and writes nothing", swSnap.status === 1 && /windows-cargo: the job the runner received is not the planned one/.test(swSnap.stderr) && !fs.existsSync(path.join(tmp, "dest-c-sw")), swSnap.stderr);
  const swTree = treeCollect(download("dl-t-sw", cs, cargo, { received: swapped }), "dest-t-sw", "--request", reqFile);
  check("collect --tree --request: the same swap is refused", swTree.status === 1 && /received is not the planned one/.test(swTree.stderr), swTree.stderr);
  const unrec = treeCollect(download("dl-t-un", cs, cargo, { received: { "windows-cargo": undefined } }), "dest-t-un", "--request", reqFile);
  check("collect --tree --request: provenance with no recorded job is refused", unrec.status === 1 && /windows-cargo: the job the runner received is not the planned one/.test(unrec.stderr), unrec.stderr);
  const otherOs = treeCollect(download("dl-t-os", cs, cargo, { received: { "windows-cargo": canonicalJson({ ...only(cargo, "windows"), runner: "ubuntu-24.04" }) } }), "dest-t-os", "--request", reqFile);
  check("collect --tree --request: a job that ran on another runner than planned is refused", otherOs.status === 1 && /received is not the planned one/.test(otherOs.stderr), otherOs.stderr);
  check("job-json: key order does not matter, a value does", canonicalJson({ a: 1, b: { c: 2, d: 3 } }) === canonicalJson({ b: { d: 3, c: 2 }, a: 1 }) && canonicalJson({ a: 1 }) !== canonicalJson({ a: 2 }));
  const provJob = path.join(tmp, "prov-job.txt");
  spawnSync(process.execPath, [path.join(here, "provenance.mjs"), provJob, "windows-cargo"], { encoding: "utf8", env: { ...process.env, JOB: JSON.stringify({ name: "windows-cargo", kind: "cargo", os: "windows" }) } });
  check("provenance: records the JOB json the runner received, canonical", /^jobJson=\{"kind":"cargo","name":"windows-cargo","os":"windows"\}$/m.test(fs.readFileSync(provJob, "utf8")));

  // the cargo checks of a --tree run without --request: said loudly, never silent
  const noReq = node("collect.mjs", [download("dl-t-nr", cs, cargo, { received: { "windows-cargo": undefined, "linux-cargo": undefined } }), path.join(tmp, "dest-t-nr"), "--tree", cs.sourceTree], repo);
  check("collect --tree without --request on a cargo download whose provenance records no job: SUMMARY says the cargo checks were NOT run", noReq.status === 0 && /^cargoChecks=NOT RUN for linux-cargo,windows-cargo/m.test(readSummary("dest-t-nr")), noReq.stderr);
  const recCargo = node("collect.mjs", [download("dl-t-rc", cs, cargo, { logs: { "windows-cargo": zero, "linux-cargo": good } }), path.join(tmp, "dest-t-rc"), "--tree", cs.sourceTree], repo);
  check("collect --tree without --request: a cargo job's recorded job is enough to refuse a log of 0 tests", recCargo.status === 1 && /windows-cargo: cargo ran 0 tests/.test(recCargo.stderr), recCargo.stderr);
  const recOk = node("collect.mjs", [download("dl-t-ro", cs, cargo), path.join(tmp, "dest-t-ro"), "--tree", cs.sourceTree], repo);
  check("collect --tree without --request: a clean cargo download is collected and its cargo checks are said to have run", recOk.status === 0 && /^cargoChecks=n\/a$/m.test(readSummary("dest-t-ro")), recOk.stderr);
  const recScen = node("collect.mjs", [download("dl-t-rs", ss, scenarios, { logs: { "windows-scenarios": "EXIT=0\n", "linux-scenarios": daemonLine({ target: "rust" }) + "EXIT=0" + String.fromCharCode(10) } }), path.join(tmp, "dest-t-rs"), "--tree", ss.sourceTree], repo);
  check("collect --tree without --request: a scenarios job's recorded job is enough to demand the daemon line", recScen.status === 1 && /windows-scenarios: its log never names the daemon it judged/.test(recScen.stderr), recScen.stderr);
  const unrecScen = node("collect.mjs", [download("dl-t-us", ss, scenarios, { received: { "windows-scenarios": undefined, "linux-scenarios": undefined } }), path.join(tmp, "dest-t-us"), "--tree", ss.sourceTree], repo);
  check("collect --tree without --request on a scenarios download whose provenance records no job: SUMMARY says the daemon checks were NOT run", unrecScen.status === 0 && /^daemonChecks=NOT RUN for linux-scenarios,windows-scenarios/m.test(readSummary("dest-t-us")), unrecScen.stderr);

  const oneJobDownload = (name, job, jobJson) => {
    const dl = path.join(tmp, name);
    const prov = { job, jobJson, sourceTree: ss.sourceTree, tree: ss.snapTree, git: "git version 2", node: "v22", pnpm: "10", sourceTip: tip, runId: "1", runAttempt: "1", imageOs: "x", imageVersion: "1" };
    write(path.join(dl, `judge-${job}`, `${job}-provenance.txt`), `${Object.entries(prov).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
    write(path.join(dl, `judge-${job}`, `${job}.txt`), "EXIT=0\n");
    return dl;
  };
  const treeOne = (name, job, jobJson) => node("collect.mjs", [oneJobDownload(`dl-${name}`, job, jobJson), path.join(tmp, `dest-${name}`), "--tree", ss.sourceTree], repo);
  const mutName = "linux-m9999-fake-scenarios";
  const mutKind = treeOne("t-mk", mutName, canonicalJson({ kind: "mutant", name: mutName, os: "linux", mutant: "m9999-fake-scenarios" }));
  check("collect --tree without --request: a mutant job whose id ends in -scenarios does not get the daemonChecks NOT RUN header", mutKind.status === 0 && /^daemonChecks=n\/a$/m.test(readSummary("dest-t-mk")), mutKind.stderr);
  const scenKind = treeOne("t-sk", "linux-scenarios", canonicalJson({ kind: "scenarios", name: "other-name", os: "linux", target: "rust" }));
  check("collect --tree without --request: a scenarios-kind job whose recorded name does not match still gets the daemonChecks NOT RUN header", scenKind.status === 0 && /^daemonChecks=NOT RUN for linux-scenarios/m.test(readSummary("dest-t-sk")), scenKind.stderr);

  const mutCargo = treeOne("t-mc", "linux-m9998-fake-cargo", canonicalJson({ kind: "mutant", name: "linux-m9998-fake-cargo", os: "linux", mutant: "m9998-fake-cargo" }));
  check("collect --tree without --request: a mutant job whose id ends in -cargo does not get the cargoChecks NOT RUN header", mutCargo.status === 0 && /^cargoChecks=n\/a$/m.test(readSummary("dest-t-mc")), mutCargo.stderr);

  // an aborting test binary exits non-zero with nothing FAILED
  const abortLog = logOf(["vault::reader::junction_is_refused ... ok"], "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out", 101);
  const abortC = collect(download("dl-c-abort", cs, cargo, { logs: { "windows-cargo": abortLog, "linux-cargo": good } }), "dest-c-abort", cs);
  const abortSummary = abortC.status === 0 ? readSummary("dest-c-abort") : "";
  check("collect: a cargo job with EXIT != 0 and 0 FAILED is flagged ABORTED in SUMMARY", /^windows-cargo\tEXIT=101\t.*\tABORTED=EXIT!=0 with 0 FAILED/m.test(abortSummary) && !/^linux-cargo\t.*ABORTED/m.test(abortSummary), abortSummary + abortC.stderr);
  check("collect: a red job with a FAILED test is not flagged ABORTED", !/ABORTED/.test(redSummary));

  // which daemon a scenarios job judged
  const rustLog = (line) => `${line}EXIT=0\n`;
  const noLine = collect(download("dl-s-nl", ss, scenarios, { logs: { "windows-scenarios": "EXIT=0\n", "linux-scenarios": rustLog(daemonLine({ target: "rust" })) } }), "dest-s-nl", ss);
  check("collect: a scenarios log that never names its daemon is refused", noLine.status === 1 && /windows-scenarios: its log never names the daemon it judged/.test(noLine.stderr), noLine.stderr);
  const tsDaemon = collect(download("dl-s-tsd", ss, scenarios, { logs: { "windows-scenarios": rustLog(daemonLine({ target: "ts" })), "linux-scenarios": rustLog(daemonLine({ target: "rust" })) } }), "dest-s-tsd", ss);
  check("collect: a target-rust job whose log shows the TS daemon (the env never reached it) is refused", tsDaemon.status === 1 && /windows-scenarios: a target-rust job must judge the built target\/debug\/loom binary/.test(tsDaemon.stderr), tsDaemon.stderr);
  const wrongBin = collect(download("dl-s-wb", ss, scenarios, { logs: { "windows-scenarios": rustLog("judge: target=rust elements=1 daemon=/r/target/debug/loom-other\n"), "linux-scenarios": rustLog(daemonLine({ target: "rust" })) } }), "dest-s-wb", ss);
  check("collect: a target-rust job that names another binary is refused", wrongBin.status === 1 && /must judge the built target/.test(wrongBin.stderr), wrongBin.stderr);
  const winExe = collect(download("dl-s-we", ss, scenarios, { logs: { "windows-scenarios": rustLog("judge: target=rust elements=1 daemon=C:\\r\\target\\debug\\loom.exe\n"), "linux-scenarios": rustLog(daemonLine({ target: "rust" })) } }), "dest-s-we", ss);
  check("collect: a Windows backslash loom.exe path is accepted", winExe.status === 0, winExe.stderr);
  const twoElements = collect(download("dl-s-2e", ss, scenarios, { logs: { "windows-scenarios": rustLog("judge: target=rust elements=2 daemon=node /r/target/debug/loom\n"), "linux-scenarios": rustLog(daemonLine({ target: "rust" })) } }), "dest-s-2e", ss);
  check("collect: a target-rust job whose daemon is a command ending in the built binary (two elements) is refused", twoElements.status === 1 && /windows-scenarios: a target-rust job must judge the built/.test(twoElements.stderr), twoElements.stderr);
  const tsSnap = snapshot("scen-ts", { ...scenarios, target: "ts" });
  const tsRust = collect(download("dl-s-tsr", tsSnap, { ...scenarios, target: "ts" }, { logs: { "windows-scenarios": rustLog(daemonLine({ target: "rust" })), "linux-scenarios": rustLog(daemonLine({ target: "ts" })) } }), "dest-s-tsr", tsSnap);
  check("collect: a target-ts job whose log shows the Rust daemon is refused", tsRust.status === 1 && /windows-scenarios: a target-ts job must judge the TS daemon/.test(tsRust.stderr), tsRust.stderr);
  const tsWithBinary = collect(download("dl-s-tsb", tsSnap, { ...scenarios, target: "ts" }, { logs: { "windows-scenarios": rustLog("judge: target=unset elements=2 daemon=node /r/target/debug/loom\n"), "linux-scenarios": rustLog(daemonLine({ target: "ts" })) } }), "dest-s-tsb", tsSnap);
  check("collect: a target-ts job whose second daemon element is the built binary is refused", tsWithBinary.status === 1 && /windows-scenarios: a target-ts job must judge the TS daemon/.test(tsWithBinary.stderr), tsWithBinary.stderr);
  const tsOk = collect(download("dl-s-tso", tsSnap, { ...scenarios, target: "ts" }), "dest-s-tso", tsSnap);
  check("collect: a target-ts job showing the TS daemon is collected", tsOk.status === 0, tsOk.stderr);

  // which daemon a full chunk job judged
  const fullRust = { ...full, oses: ["linux"], shards: 1, target: "rust" };
  const fs0 = snapshot("full-rust", fullRust);
  const fullOk = collect(download("dl-f-ok", fs0, fullRust), "dest-f-ok", fs0);
  check("collect: a full rust run whose chunk log names the built binary is collected, and SUMMARY names the target", fullOk.status === 0 && /^target=rust$/m.test(fullOk.status === 0 ? readSummary("dest-f-ok") : ""), fullOk.stderr);
  const fullTsDaemon = collect(download("dl-f-tsd", fs0, fullRust, { logs: { "linux-chunk-0-of-1": rustLog(daemonLine({ target: "ts" })) } }), "dest-f-tsd", fs0);
  check("collect: a full rust chunk whose log shows the TS daemon (the env never reached it) is refused", fullTsDaemon.status === 1 && /linux-chunk-0-of-1: a target-rust job must judge the built target\/debug\/loom binary/.test(fullTsDaemon.stderr), fullTsDaemon.stderr);
  const fullNoLine = collect(download("dl-f-nl", fs0, fullRust, { logs: { "linux-chunk-0-of-1": "EXIT=0\n" } }), "dest-f-nl", fs0);
  check("collect: a full rust chunk whose log never names its daemon is refused", fullNoLine.status === 1 && /linux-chunk-0-of-1: its log never names the daemon it judged/.test(fullNoLine.stderr), fullNoLine.stderr);
  const fullNoBuild = collect(download("dl-f-nb", fs0, fullRust, { skipBuild: ["linux-chunk-0-of-1"] }), "dest-f-nb", fs0);
  check("collect: a full rust chunk with no cargo build log is refused", fullNoBuild.status === 1 && /linux-chunk-0-of-1 has no cargo build log/.test(fullNoBuild.stderr), fullNoBuild.stderr);
  const fullPlain = { ...full, oses: ["linux"], shards: 1 };
  const fpS = snapshot("full-plain", fullPlain);
  const fullPlainOk = collect(download("dl-f-plain", fpS, fullPlain), "dest-f-plain", fpS);
  check("collect: a full run without a target needs no daemon line (unchanged)", fullPlainOk.status === 0 && !/^target=/m.test(fullPlainOk.status === 0 ? readSummary("dest-f-plain") : ""), fullPlainOk.stderr);

  // run.mjs names the daemon it judges, the line collect reads to prove which one ran
  const judgeList = (env) => spawnSync(process.execPath, [path.join(here, "..", "run.mjs"), "--list"], { encoding: "utf8", env: { ...process.env, JUDGE_TARGET: "", JUDGE_DAEMON_CMD: "", ...env } });
  const forRust = judgeList({ JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD: JSON.stringify([rustBinary("/x", "linux")]) });
  const listLines = forRust.stdout.replace(/\r/g, "").split("\n").filter(Boolean);
  const judging = (env) => spawnSync(process.execPath, [path.join(here, "..", "run.mjs"), "--scenario-id", "rest-version", "--skip-notes-check"], { encoding: "utf8", timeout: 120000, env: { ...process.env, JUDGE_TARGET: "", JUDGE_DAEMON_CMD: "", ...env } }).stdout.replace(/\r/g, "");
  const judgingRust = judging({ JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD: JSON.stringify([rustBinary("/x", "linux")]) });
  check("run.mjs: a judging run names the target, the number of daemon elements and the daemon, the line collect reads", /^judge: target=rust elements=1 daemon=.x.target.debug.loom$/m.test(judgingRust), judgingRust.slice(0, 300));
  check("run.mjs --list prints only id<TAB>title lines, never the judge line (run-chunk.mjs and the selftests read those lines as ids)", listLines.length > 1 && listLines.every((l) => /^[^\t]+\t.+$/.test(l)) && !/^judge:/m.test(forRust.stdout), forRust.stdout.slice(0, 300) + forRust.stderr);
  const chunkRun = spawnSync(process.execPath, [path.join(here, "..", "tools", "run-chunk.mjs"), "999999/1"], { encoding: "utf8", timeout: 120000, env: { ...process.env, JUDGE_TARGET: "rust", JUDGE_DAEMON_CMD: JSON.stringify([rustBinary("/x", "linux")]) } }).stdout.replace(/\r/g, "");
  check("run-chunk.mjs: a chunk names the target and daemon it judges before its scenarios, the line collect reads for a full rust job", /^judge: target=rust elements=1 daemon=.x.target.debug.loom$/m.test(chunkRun) && chunkRun.indexOf("judge: target=") < chunkRun.indexOf("chunk 999999/1"), chunkRun.slice(0, 300));
  const judgingTs = judging({ JUDGE_TARGET: undefined, JUDGE_DAEMON_CMD: undefined });
  check("run.mjs: with neither variable set a judging run names target=unset and the two-element TS daemon", /^judge: target=unset elements=2 daemon=.*dist.index\.js$/m.test(judgingTs), judgingTs.slice(0, 300));

  // run-job.mjs delivers a step's env to its child: a scratch root whose judge steps are stubs that print their env, the env itself coming from the real stepsFor
  const jobRoot = path.join(tmp, "jobroot");
  for (const dir of ["ci", "lib", "tools", "mutants"]) fs.cpSync(path.join(here, "..", dir), path.join(jobRoot, "judge", dir), { recursive: true });
  const gatedCopy = path.join(jobRoot, "judge", "tools", "gated-run.mjs");
  fs.writeFileSync(gatedCopy, fs.readFileSync(gatedCopy, "utf8").replace("DEFAULT_MIN_KB = 2621440", "DEFAULT_MIN_KB = 1"));
  fs.renameSync(path.join(jobRoot, "judge", "ci", "job-steps.mjs"), path.join(jobRoot, "judge", "ci", "job-steps-real.mjs"));
  write(path.join(jobRoot, "judge", "ci", "job-steps.mjs"), 'import path from "node:path";\nimport { fileURLToPath } from "node:url";\nimport { stepsFor as real } from "./job-steps-real.mjs";\nexport * from "./job-steps-real.mjs";\nconst stub = path.join(path.dirname(fileURLToPath(import.meta.url)), "stub-step.mjs");\nexport const stepsFor = (job, ctx) => real(job, ctx).map((s) => ({ ...s, runS: 60, args: [stub, s.cmd === "cargo" ? "cargo" : "judge"], cmd: process.execPath }));\n');
  write(path.join(jobRoot, "judge", "ci", "stub-step.mjs"), 'const v = (k) => process.env[k] ?? "unset";\nconsole.log("stub=" + process.argv[2] + " JUDGE_TARGET=" + v("JUDGE_TARGET") + " JUDGE_DAEMON_CMD=" + v("JUDGE_DAEMON_CMD") + " LOOM_TEST_NO_SKIP=" + v("LOOM_TEST_NO_SKIP") + " CARGO_TERM_COLOR=" + v("CARGO_TERM_COLOR"));\n');
  const runJob = (job, outName) => {
    const env = { ...process.env, JOB: JSON.stringify(job) };
    for (const k of ["JUDGE_TARGET", "JUDGE_DAEMON_CMD", "LOOM_TEST_NO_SKIP", "CARGO_TERM_COLOR"]) delete env[k];
    const out = path.join(tmp, outName);
    const run = spawnSync(process.execPath, [path.join(jobRoot, "judge", "ci", "run-job.mjs"), out], { encoding: "utf8", env });
    const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), "utf8") : "");
    return { run, read };
  };
  const rustJob = runJob(only(scenarios, "linux"), "rj-rust");
  check("run-job: a target-rust scenarios job's cargo build step gets cargo's env and no judge env", rustJob.run.status === 0 && /stub=cargo JUDGE_TARGET=unset JUDGE_DAEMON_CMD=unset LOOM_TEST_NO_SKIP=unset CARGO_TERM_COLOR=never/.test(rustJob.read("linux-scenarios-build.txt")), rustJob.run.stderr + rustJob.read("linux-scenarios-build.txt"));
  check("run-job: a target-rust scenarios job's judge child receives JUDGE_TARGET=rust and JUDGE_DAEMON_CMD naming the built binary", /stub=judge JUDGE_TARGET=rust JUDGE_DAEMON_CMD=\[.*target.*debug.*loom.*\] LOOM_TEST_NO_SKIP=unset/.test(rustJob.read("linux-scenarios.txt")), rustJob.read("linux-scenarios.txt"));
  const tsJob = runJob(only({ ...scenarios, target: "ts" }, "linux"), "rj-ts");
  check("run-job: a target-ts scenarios job's judge child receives no JUDGE_TARGET and no JUDGE_DAEMON_CMD", tsJob.run.status === 0 && /stub=judge JUDGE_TARGET=unset JUDGE_DAEMON_CMD=unset/.test(tsJob.read("linux-scenarios.txt")), tsJob.read("linux-scenarios.txt"));
  const cargoJob = runJob(only(cargo, "linux"), "rj-cargo");
  check("run-job: a cargo job's child receives LOOM_TEST_NO_SKIP=1", /stub=cargo .*LOOM_TEST_NO_SKIP=1/.test(cargoJob.read("linux-cargo.txt")), cargoJob.read("linux-cargo.txt"));

  // every step's cap, plus the gate wait, fits its job's timeout with room for checkout, install and build
  const wfDefault = 350;
  const ctxFor = { root: "R", out: "O", node: "N", platform: "linux", filterJobs: "1" };
  const jobsOfKinds = [
    ...planMatrix(cargo).include, ...planMatrix(scenarios).include, ...planMatrix({ ...scenarios, target: "ts" }).include,
    { kind: "chunk", name: "linux-chunk-0-of-2", shard: 0, shards: 2 }, { kind: "chunk", name: "linux-chunk-1-of-2", shard: 1, shards: 2 },
    ...planMatrix({ ...full, target: "rust" }).include,
    { kind: "mutant", name: "linux-m1", mutant: "m1" }, { kind: "only", name: "linux-only", filter: "x" },
  ];
  for (const j of jobsOfKinds) {
    const worst = stepsFor(j, ctxFor).reduce((sum, st) => sum + st.runS + WAIT_S, 0);
    const limit = (j.timeoutMinutes ?? wfDefault) * 60;
    check(`timeouts: ${j.name} (${j.kind}${j.target ? ` ${j.target}` : ""}) steps need at most ${worst} s, its job allows ${limit} s with 600 s kept for setup and sealing`, worst + 600 <= limit, `${worst} + 600 > ${limit}`);
  }
  check("timeouts: the 48 scenarios a request may name fit one minute each in the judge cap", SCENARIOS_JUDGE_S >= 48 * 60 && RUN_S > SCENARIOS_JUDGE_S);

  // the link probe can be made to refuse one link kind, so a probe that stops recording one is caught
  const refuseDirLinks = (target, link, type) => { if (type === "dir") { const e = new Error("refused"); e.code = "EPERM"; throw e; } return fs.symlinkSync(target, link, type); };
  const refused = probeLinks(tmp, refuseDirLinks);
  check("links: a refused directory symlink is recorded as failed (EPERM) and the file symlink is unaffected", refused.dirSymlink === "failed (EPERM)" && refused.fileSymlink === probeLinks(tmp).fileSymlink && refused.junction === probeLinks(tmp).junction, JSON.stringify(refused));

  // privacy: cargo prints absolute paths under the runner's home; gated-run must scrub them and its user name
  const home = os.homedir();
  const user = os.userInfo().username;
  const printed = (name, lines) => {
    const script = path.join(tmp, `${name}.mjs`);
    write(script, `${lines.map((l) => `console.log(${JSON.stringify(l)});`).join("\n")}\n`);
    const log = path.join(tmp, `${name}.txt`);
    const run = spawnSync(process.execPath, [path.join(here, "..", "tools", "gated-run.mjs"), "--min-kb", "1", "--wait-s", "5", log, "--", process.execPath, script], { encoding: "utf8", env: { ...process.env, JUDGE_WSL_EXE: "none" } });
    return { status: run.status, text: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  };
  const hasUser = (text) => text.toLowerCase().split(/[^a-z0-9]+/).includes(user.toLowerCase());
  const registry = printed("scrub-ok", [`   Compiling serde v1.0.0 (${home}${path.sep}.cargo${path.sep}registry${path.sep}src${path.sep}x)`]);
  check("privacy: a cargo-shaped line under the runner's home keeps its path tail, loses the home and the user name", registry.status === 0 && registry.text.includes(".cargo") && !registry.text.toLowerCase().includes(home.toLowerCase()) && !hasUser(registry.text), `status ${registry.status} ${registry.text}`);
  const bare = printed("scrub-bare", [`owner: ${user}`]);
  check("privacy: a bare user name that survives scrubbing refuses the leg (exit 211) and leaves it out of the log", bare.status === 211 && /SCRUB-REFUSED/.test(bare.text) && !hasUser(bare.text), `status ${bare.status} ${bare.text}`);

  // the hard cap: a hung test (a read of CON) must be killed and its log still written
  const hung = path.join(tmp, "hang.mjs");
  write(hung, 'import { spawn } from "node:child_process";\nconst c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\nconsole.log("grandchild=" + c.pid);\nsetInterval(() => {}, 1000);\n');
  const hungLog = path.join(tmp, "hung.txt");
  const started = Date.now();
  const hungRun = spawnSync(process.execPath, [path.join(here, "..", "tools", "gated-run.mjs"), "--min-kb", "1", "--wait-s", "5", "--run-s", "3", hungLog, "--", process.execPath, hung], { encoding: "utf8", env: { ...process.env, JUDGE_WSL_EXE: "none" } });
  const hungText = fs.existsSync(hungLog) ? fs.readFileSync(hungLog, "utf8") : "";
  check("hard cap: gated-run --run-s kills a hung command and still writes its log with RUN-TIMEOUT and EXIT=124", hungRun.status === 124 && /^RUN-TIMEOUT/m.test(hungText) && /^EXIT=124/m.test(hungText) && /grandchild=\d+/.test(hungText) && Date.now() - started < 60000, `status ${hungRun.status} ${hungText}`);
  const grandchild = Number(/grandchild=(\d+)/.exec(hungText)?.[1]);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (process.platform === "win32") check("hard cap: on Windows the whole process tree is killed, a grandchild included", grandchild > 0 && !alive(grandchild), String(grandchild));
  else { check("hard cap: (POSIX) only the direct child is signalled, a grandchild may outlive it: noted, not asserted", true); if (grandchild > 0 && alive(grandchild)) process.kill(grandchild, "SIGKILL"); }

  // the link probe
  const before = fs.readdirSync(tmp).sort().join();
  const links = probeLinks(tmp);
  check("links: the probe answers ok or failed for each link kind", /^(ok|failed \(.+\))$/.test(links.fileSymlink) && /^(ok|failed \(.+\))$/.test(links.dirSymlink) &&/^(ok|failed \(.+\))$/.test(links.junction), JSON.stringify(links));
  check("links: the probe leaves nothing behind", fs.readdirSync(tmp).sort().join() === before);
  const nowhere = probeLinks(path.join(tmp, "no", "such", "dir"));
  check("links: an unusable scratch base is reported unavailable, never thrown", /^unavailable/.test(nowhere.fileSymlink) && /^unavailable/.test(nowhere.dirSymlink) &&/^unavailable/.test(nowhere.junction), JSON.stringify(nowhere));
  const provFile = path.join(tmp, "prov.txt");
  const provRun = spawnSync(process.execPath, [path.join(here, "provenance.mjs"), provFile, "windows-cargo"], { encoding: "utf8" });
  const provText = fs.existsSync(provFile) ? fs.readFileSync(provFile, "utf8") : "";
  check("links: provenance records the file symlink and junction outcome and the Rust toolchain versions", provRun.status === 0 && /^fileSymlink=(ok|failed)/m.test(provText) && /^dirSymlink=(ok|failed)/m.test(provText) &&/^junction=(ok|failed)/m.test(provText) && /^rustc=/m.test(provText) && /^cargo=/m.test(provText), provRun.stderr + provText);

  // the workflow
  const wf = fs.readFileSync(path.join(here, "..", "..", ".github", "workflows", "judge-remote.yml"), "utf8").replace(/\r\n/g, "\n");
  check("workflow: the Judge job step hands the matrix's jobs to the runner as JUDGE_FILTER_JOBS (empty when the request sets none, which run-job reads as 1)", /run: node judge\/ci\/run-job\.mjs out\n\s+env:\n(\s+\w+: .*\n)*?\s+JUDGE_FILTER_JOBS: \$\{\{ matrix\.jobs \}\}/.test(wf));
  check("workflow: the job timeout comes from the matrix with the old 350 as the default", /timeout-minutes: \$\{\{ matrix\.timeoutMinutes \|\| 350 \}\}/.test(wf));
  check("workflow: the Rust toolchain is pinned once and installed for cargo, Rust-scenarios and Rust-chunk jobs only", /RUST_TOOLCHAIN: 1\.99\.0/.test(wf) && /- if: matrix\.kind == 'cargo' \|\| \(\(matrix\.kind == 'scenarios' \|\| matrix\.kind == 'chunk'\) && matrix\.target == 'rust'\)\n\s+run: rustup toolchain install "\$RUST_TOOLCHAIN"/.test(wf));
  check("workflow: a cargo job skips the pnpm install and build, every other job runs them", /- if: matrix\.kind != 'cargo'\n\s+run: pnpm install --frozen-lockfile/.test(wf) && /- if: matrix\.kind != 'cargo'\n\s+run: pnpm build/.test(wf));
  check("workflow: a cargo job does not ask setup-node for a pnpm cache it never fills (run 47529483355: the post step failed both cargo jobs)", /cache: \$\{\{ matrix\.kind != 'cargo' && 'pnpm' \|\| '' \}\}/.test(wf) && !/^\s+cache: pnpm$/m.test(wf));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `modes-selftest: ${failed} FAILED` : "modes-selftest: all passed");
process.exit(failed ? 1 : 0);
