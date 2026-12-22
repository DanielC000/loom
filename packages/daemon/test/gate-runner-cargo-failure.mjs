import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// The failure tracker recognises cargo/libtest failures (it used to read "failing test: unknown" for them) and
// a real step keeps a BOUNDED window around the FIRST failure line, not only the trailing tail.
// Specimen: a real `cargo test` failure copied from the rust-port repo's committed judge evidence, with the
// box-home line dropped (no host path remains). The Windows-path panic line is a constructed shape.
// REAL spawn of a `node` child printing the specimen; no daemon/DB.
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

const { createFailingTestTracker, createFirstFailureWindowTracker, runGateStep } = await import("../dist/orchestration/gate-runner.js");

let failures = 0;
const check = (label, cond, diagnostic) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) { failures++; if (diagnostic) console.log(`  actual: ${diagnostic()}`); }
};

const NAME = "config_routes::tests::two_platform_patches_of_different_keys_both_survive";
const SPECIMEN = [
  "    Finished `test` profile [unoptimized + debuginfo] target(s) in 21.88s",
  "",
  "running 2 tests",
  `test ${NAME} ... FAILED`,
  "test config_routes::tests::two_project_patches_of_different_keys_both_survive ... ok",
  "",
  "failures:",
  "",
  `---- ${NAME} stdout ----`,
  "",
  `thread '${NAME}' (545297) panicked at crates/loom-gateway/src/config_routes.rs:559:9:`,
  'a lost update: {"coalesceAgentMessages":true}',
  "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
  "",
  "",
  "failures:",
  `    ${NAME}`,
  "",
  "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 124 filtered out; finished in 0.06s",
  "",
  "error: test failed, to rerun pass `-p loom-gateway --lib`",
].join("\n");

const track = (text) => { const t = createFailingTestTracker(); t.feed(Buffer.from(text)); return { r: t.result(), n: t.matchCount(), t }; };

{
  const { r, n, t } = track(SPECIMEN);
  check("(A) specimen: failingTest is the `---- <name> stdout ----` header naming the test", r === `---- ${NAME} stdout ----`, () => String(r));
  check("(A) specimen: exactly one line matched that tier", n === 1);
  check("(A) specimen: the retry-eligibility accessors are untouched (no harness wrapper line seen)", t.failTierResult() === undefined && t.failTierMatchCount() === 0);
}
{
  check("(B) a lone `panicked at` line (POSIX path) is recognised", track("thread 'x' panicked at src/lib.rs:10:5:\nboom").r === "thread 'x' panicked at src/lib.rs:10:5:");
  check("(B) a lone `panicked at` line with a WINDOWS path is recognised", track("thread 'x' panicked at C:\\work\\proj\\src\\lib.rs:10:5:\nboom").r === "thread 'x' panicked at C:\\work\\proj\\src\\lib.rs:10:5:");
  check("(B) the older quoted-message panic format is recognised", track("thread 'main' panicked at 'boom', src\\main.rs:3:9").r === "thread 'main' panicked at 'boom', src\\main.rs:3:9");
  check("(B) a lone `test result: FAILED.` summary is recognised", track("test result: FAILED. 0 passed; 1 failed; 0 ignored").r === "test result: FAILED. 0 passed; 1 failed; 0 ignored");
  check("(B) a lone `test x ... FAILED` line is recognised", track("test a::b ... FAILED").r === "test a::b ... FAILED");
  check("(B) ANSI-coloured cargo output is still recognised (colour stripped)", track("\x1b[31mtest a::b ... FAILED\x1b[0m").r === "test a::b ... FAILED");
}
{
  // NEGATIVE CONTROLS — must NOT match.
  check("(C) `test result: ok.` is not a failure", track("test result: ok. 3 passed; 0 failed").r === undefined);
  check("(C) a passing `test x ... ok` is not a failure", track("test a::b ... ok").r === undefined);
  check("(C) a PASS line whose label mentions panicked at is excluded (PASS wins)", track("PASS  handles a thing that panicked at the boundary").r === undefined);
  check("(C) `0 failed` summary alone is not a failure", track("test result: ok. 1 passed; 0 failed; 0 ignored").r === undefined);
}
{
  // The node/TS specimens report exactly what they did before: older tiers keep priority over any cargo tier.
  check("(D) FAIL-tier line unchanged", track("FAIL widget.spec.js > renders correctly\nAssertionError: expected 2 to equal 3").r === "FAIL widget.spec.js > renders correctly");
  check("(D) AssertionError-tier unchanged", track("AssertionError: expected 2 to equal 3").r === "AssertionError: expected 2 to equal 3");
  check("(D) TS-error tier unchanged", track("src/a.ts(1,1): error TS2322: Type 'a' is not assignable to type 'b'.").r === "src/a.ts(1,1): error TS2322: Type 'a' is not assignable to type 'b'.");
  check("(D) UNCAUGHT tier unchanged", track("UNCAUGHT boom\nFAIL a.mjs").r === "UNCAUGHT boom");
  check("(D) a cargo line never outranks an older tier in mixed output", track(`${SPECIMEN}\nFAIL widget.spec.js (exit 1)`).r === "FAIL widget.spec.js (exit 1)");
  const mixed = track(`${SPECIMEN}\nFAIL a.mjs`);
  check("(D) failingTestCount of the older tier is unaffected by cargo lines", mixed.n === 1);
  check("(D) output with no marker still reports nothing (pnpm epilogue)", track(" ELIFECYCLE  Command failed with exit code 1.\nnpm ERR! code 1").r === undefined);
}
{
  // Window tracker: bounded, anchored on the FIRST failure.
  const w = createFirstFailureWindowTracker();
  w.feed(Buffer.from(SPECIMEN));
  const out = w.result() ?? "";
  const lines = out.split("\n");
  check("(E) window starts with at most 3 lines of context before the first failure line", lines.indexOf(`test ${NAME} ... FAILED`) === 3, () => JSON.stringify(lines.slice(0, 5)));
  check("(E) window holds the FIRST failure line (`test ... FAILED`) and the panic line", out.includes(`test ${NAME} ... FAILED`) && out.includes("panicked at crates/loom-gateway/src/config_routes.rs:559:9:"));
  const noise = createFirstFailureWindowTracker();
  noise.feed(Buffer.from("x\n".repeat(50_000)));
  noise.feed(Buffer.from("test q ... FAILED\n" + "after line padding padding\n".repeat(10_000)));
  const big = noise.result() ?? "";
  check("(E) window is bounded (<= 3072 chars) however much output follows", big.length > 0 && big.length <= 3072, () => String(big.length));
  check("(E) window is front-anchored: it begins near the first failure, not the end of the stream", big.includes("test q ... FAILED"));
  const none = createFirstFailureWindowTracker(); none.feed(Buffer.from("FAIL a.mjs\nAssertionError: x\n"));
  check("(E) NEGATIVE CONTROL: node-shaped output produces no window (outputTail behaviour unchanged for it)", none.result() === undefined);
}
{
  const dir = mkdtempManaged("loom-gr-cargo-");
  const script = [
    `const specimen = ${JSON.stringify(SPECIMEN)};`,
    "console.error(specimen);",
    "for (let i = 0; i < 2000; i++) console.log('epilogue noise line ' + i + ' padding padding padding');",
    "process.exitCode = 101;",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "cargo-fail.mjs"), script);
  const res = await runGateStep("node cargo-fail.mjs", dir, 20_000);
  check("(F) real step: exit 101 reported", res.status === 101);
  check("(F) real step: failingTest names the failing test (no longer unknown)", res.failingTest === `---- ${NAME} stdout ----`, () => String(res.failingTest));
  check("(F) real step: outputTail is the first-failure window, not the noise epilogue", (res.outputTail ?? "").includes(`panicked at crates/loom-gateway/src/config_routes.rs:559:9:`) && !(res.outputTail ?? "").includes("epilogue noise line 1999"), () => (res.outputTail ?? "").slice(0, 200));
  check("(F) real step: outputTail stays within the 4096 tail budget", (res.outputTail ?? "").length <= 4096, () => String((res.outputTail ?? "").length));
}

console.log(failures === 0 ? "\n✅ ALL PASS — cargo/libtest failures are recognised and a bounded first-failure window is retained; node/TS tiers unchanged." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
