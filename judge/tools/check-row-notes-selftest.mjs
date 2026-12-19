#!/usr/bin/env node
// Self-test of check-row-notes.mjs: the extractor on synthetic shapes, and negative controls on real rows (the omissions the
// reviews of card 58719103 rounds 1 and 2 found) against the reference TS tests.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRowValues } from "../traceability/b1-rounds.mjs";
import { checkFiles, checkRow, extractAssertions, parseNote, roundOf, strictFromFor } from "./check-row-notes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ts = (name) => fs.readFileSync(path.join(root, "packages", "daemon", "test", name), "utf8");
let failures = 0;
const t = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` ${detail}`}`); if (!ok) failures++; };
const lines = (src) => extractAssertions(src).map((a) => a.line);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const synthetic = [
  "let failures = 0;",
  "const check = (label, cond) => { console.log(label); if (!cond) failures++; };",
  "const rejects = async (label, fn) => {",
  "  let threw = null;",
  "  check(`${label}`, threw);",
  "};",
  "// check(\"commented out\", 1);",
  "check(\"one\", 1);",
  "await rejects(\"two\", async () => {});",
  "check(`three ${x}`, 1,",
  "  2);",
  "if (bad) failures++;",
  "const total = failures;",
].join("\n");
t("synthetic: helper, wrapper and label-less sites; comment and helper bodies skipped", eq(lines(synthetic), [8, 9, 10, 12]), JSON.stringify(lines(synthetic)));
t("synthetic: labels are the leading literal", eq(extractAssertions(synthetic).map((a) => a.label), ["one", "two", "three ${x}", null]));
t("note grammar: asserted and not asserted ranges", eq(parseNote("x. TS lines: Asserted: L1-3, L7; Not asserted: L9 (why, more)."), { asserted: [[1, 3], [7, 7]], notAsserted: [[9, 9]], errors: [] }));
t("note grammar: a keyword that does not start a clause counts for nothing", eq(parseNote("Also not asserted: L9; the old wording asserted: L5"), { asserted: [], notAsserted: [], errors: [] }));
t("note grammar: unparseable range text is an error, not dropped", parseNote("Asserted: L101 and L105, L107").errors.length === 1 && eq(parseNote("Asserted: L101 and L105, L107").asserted, [[107, 107]]));
t("note grammar: a nested parenthesis is dropped whole", eq(parseNote("Asserted: L1-3 (a (b) c), L7; Not asserted: L9 ((x))."), { asserted: [[1, 3], [7, 7]], notAsserted: [[9, 9]], errors: [] }));
t("note grammar: a semicolon and a sentence stop inside a parenthesis do not split the clause", eq(parseNote("Asserted: L1, L4 (x; y. z, L99); Not asserted: L9 (e.g. a. b; c)."), { asserted: [[1, 1], [4, 4]], notAsserted: [[9, 9]], errors: [] }));
t("note grammar: a semicolon after the closing parenthesis still splits", eq(parseNote("Asserted: L1 (a; b); Not asserted: L2"), { asserted: [[1, 1]], notAsserted: [[2, 2]], errors: [] }));
t("note grammar: an unclosed parenthesis is a loud error", parseNote("Asserted: L1 (why; Not asserted: L2").errors.length > 0);
t("note grammar: a stray closing parenthesis is a loud error", parseNote("Asserted: L1, L2); Not asserted: L3").errors.length > 0);
t("note grammar: parentheses closed in the wrong order are a loud error", parseNote("Asserted: L1 )(; Not asserted: L2").errors.length > 0);
t("a fully pinned row that lists a not-asserted line is a contradiction", checkRow(synthetic, "pinned", "Asserted: L8-9; Not asserted: L10, L12").contradiction.length === 2);
t("a pinned in part row may list not-asserted lines", checkRow(synthetic, "pinned in part", "Asserted: L8-9, L12; Not asserted: L10").unaccounted.length === 0);

const real = (name, note) => checkRow(ts(name), "pinned in part", note).unaccounted.map((a) => a.line);
const accounted = "Asserted: L101, L107, L113; Not asserted: L105 (half), L116, L122.";
t("real worker-spawn-held-guard: its six sites are extracted", eq(lines(ts("worker-spawn-held-guard.mjs")), [101, 105, 107, 113, 116, 122]));
t("real worker-spawn-held-guard: a note with the TS (4) site omitted is flagged at exactly that line (round 1 finding)", eq(real("worker-spawn-held-guard.mjs", "Asserted: L101, L105, L107, L113; Not asserted: L122."), [116]));
t("real worker-spawn-held-guard: the accounted note is clean", eq(real("worker-spawn-held-guard.mjs", accounted), []));
t("real worker-spawn-held-guard: a prose-only note is flagged on every site", real("worker-spawn-held-guard.mjs", "Also not asserted: TS (4).").length === 6);
t("real worker-spawn-agent-name: the foreign-name (4') site left out is flagged (round 1 overclaim)", eq(real("worker-spawn-agent-name.mjs", "Asserted: L100, L101, L106, L111, L115; Not asserted: L126."), [119]));
const redact = lines(ts("connections-redact-variants.mjs"));
t("real connections-redact-variants: the probe lines round 2 named are all extracted sites", [105, 192, 193, 194, 196, 199, 200, 202, 204, 230].every((l) => redact.includes(l)));
t("real connections-redact-variants: a note naming only the first sites flags the later probes (round 2 finding)", real("connections-redact-variants.mjs", `Asserted: L${redact[0]}-L${redact[10]}.`).includes(230));
const home = lines(ts("operational-home-manager-profile-guard.mjs"));
t("real operational-home-manager-profile-guard: the ancestor (A1) and exact (A1-exact) sites are both extracted", home.includes(146) && home.includes(162));
t("real operational-home-manager-profile-guard: leaving the ancestor case out of the note is flagged", real("operational-home-manager-profile-guard.mjs", "Asserted: L162-L216.").includes(146));

const committed = checkFiles(["b1-mcp-round1.tsv"], 1).filter((r) => ["worker-spawn-held-guard.mjs", "worker-spawn-agent-name.mjs", "worker-spawn-task-gate.mjs"].includes(r.test));
t("committed round 1 rows that carry accounting are clean", committed.length === 3 && committed.every((r) => r.unaccounted.length === 0 && r.contradiction.length === 0), JSON.stringify(committed.map((r) => [r.test, r.unaccounted.length])));
const strictOf = (f) => roundOf(f) >= strictFromFor(f);
t("per-family strict-from: mcp and db round 1 are info only, round 2 is strict", !strictOf("b1-mcp-round1.tsv") && !strictOf("b1-db-round1.tsv") && strictOf("b1-mcp-round2.tsv") && strictOf("b1-db-round2.tsv"));
t("per-family strict-from: rest round 1 and any unknown family are strict from round 1", strictOf("b1-rest-round1.tsv") && strictOf("b1-cli-round1.tsv") && strictOf("b1-mcp2-round1.tsv"));
const defaults = checkFiles(["b1-mcp-round1.tsv", "b1-db-round1.tsv"]);
t("checkFiles defaults: the committed mcp and db round 1 rows are info only", defaults.length > 0 && defaults.every((r) => !r.strict));
t("--strict-from override applies to every file", checkFiles(["b1-mcp-round1.tsv"], 1).every((r) => r.strict) && checkFiles(["b1-mcp-round1.tsv"], 9).every((r) => !r.strict));

// Bounded ranges: a wide range cannot account for sites it does not name.
const held = "worker-spawn-held-guard.mjs";
const wide = (note) => checkRow(ts(held), "pinned in part", note);
t("over-wide Asserted range: endpoints that are not sites are errors", wide("Asserted: L1-L99999").errors.length === 2);
t("over-wide Not asserted range is an error too", wide("Asserted: L101, L107, L113; Not asserted: L1-L999 (rest)").errors.length === 2);
t("a range covers only the sites inside it (L101-L107 leaves L113, L116, L122)", eq(wide("Asserted: L101-L107").unaccounted.map((a) => a.line), [113, 116, 122]));
t("a listed line that is not a site is an error", wide("Asserted: L102, L101, L107, L113, L116, L122, L105").errors.length === 1);
t("a site on both lists is flagged", wide("Asserted: L101, L105, L107, L113, L116, L122; Not asserted: L116").both.length === 1);

// Zero sites: a row whose TS file yields no assertions fails rather than passing vacuously.
const zero = checkRow("const x = 1;\n", "pinned", "");
t("zero-site row fails", zero.errors.some((e) => /no assertions/.test(e)));
for (const name of ["workspace-trust-dialog-signature.mjs", "powershell-env.mjs"]) t(`the failed++ counter shape extracts sites from ${name}`, lines(ts(name)).length > 0);

// Wrappers: a function that passes one of its own parameters to a helper, with or without a label prefix.
const wrapped = ["let failed = 0;", "const check = (l, c) => { if (!c) failed++; };", "const expectSignal = (name, v) => {", "  check(`(2) ${name} fires`, v);", "};", "expectSignal(\"a\", 1);", "expectSignal(\"b\", 2);", "check(\"c\", 3);"].join("\n");
t("a wrapper with a prefixed label template is a helper: its calls are the sites", eq(lines(wrapped), [6, 7, 8]), JSON.stringify(lines(wrapped)));
t("real ws-fleet-questions-signal: the expectSignal calls are sites (L128-L142 included)", [128, 130, 139, 142].every((l) => lines(ts("ws-fleet-questions-signal.mjs")).includes(l)));
t("a named node:assert import is a helper", eq(lines("import { strictEqual } from \"node:assert\";\nstrictEqual(1, 1);\n"), [2]));

// Drift: a row file anchored to another reference sha is STALE; strict rows then fail.
const sandbox = fs.mkdtempSync(path.join(process.env.LOOM_SCRATCH_DIR ?? process.env.TEMP ?? ".", "rn-"));
const tool = path.join(root, "judge", "tools", "check-row-notes.mjs");
const tsv = (note) => `test\tdisposition\tscenarios\tmutants\tnote\n${held}\tpinned in part\tx\t-\t${note}\n`;
const cli = (...a) => spawnSync(process.execPath, [tool, "--dir", sandbox, ...a], { encoding: "utf8" });
const goodNote = "Asserted: L101, L107, L113; Not asserted: L105 (half), L116, L122.";
fs.writeFileSync(path.join(sandbox, "b1-rest-round1.tsv"), tsv(goodNote));
const noAnchor = cli();
t("end to end: a strict row with no anchor exits 1 naming the re-anchor step", noAnchor.status === 1 && /STALE/.test(noAnchor.stdout) && /--anchor b1-rest-round1.tsv/.test(noAnchor.stdout), noAnchor.stdout);
t("end to end: --anchor records the sha and the clean row then exits 0", cli("--anchor", "b1-rest-round1.tsv").status === 0 && cli().status === 0);
fs.writeFileSync(path.join(sandbox, "row-notes-anchor.json"), JSON.stringify({ "b1-rest-round1.tsv": "0".repeat(40) }));
const stale = cli();
t("end to end: an anchor at another reference sha is STALE and fails a strict row", stale.status === 1 && /anchored at reference 00000000/.test(stale.stdout), stale.stdout);
t("end to end: the same stale row is only information in a non-strict round", (fs.writeFileSync(path.join(sandbox, "b1-mcp-round1.tsv"), tsv(goodNote)), fs.rmSync(path.join(sandbox, "b1-rest-round1.tsv")), cli().status === 0));
cli("--anchor", "b1-mcp-round1.tsv");
fs.writeFileSync(path.join(sandbox, "b1-rest-round1.tsv"), tsv("Asserted: L101"));
cli("--anchor", "b1-rest-round1.tsv");
const incomplete = cli();
t("end to end: an incomplete strict row exits 1 and names its unaccounted sites", incomplete.status === 1 && /unaccounted L116/.test(incomplete.stdout), incomplete.stdout);
t("end to end: --strict-from NaN is a usage error", cli("--strict-from", "abc").status === 2);
fs.writeFileSync(path.join(sandbox, "b1-extra.tsv"), "a\tb\n");
t("end to end: a b1 tsv that is not a round file is named, not skipped silently", /not checked: b1-extra.tsv/.test(cli("--file", "b1-mcp-round1.tsv").stdout + cli().stdout));
fs.rmSync(sandbox, { recursive: true, force: true });

// Rust clauses (card 5ed7a04b): positive controls and the refusals, against a throwaway crates/ tree.
{
  const rustRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rn-rust-"));
  fs.mkdirSync(path.join(rustRoot, "crates", "x", "src"), { recursive: true });
  fs.writeFileSync(path.join(rustRoot, "crates", "x", "src", "a.rs"), [
    "/// doc", "#[test]", "fn foo_bar() {}", "#[tokio::test(flavor = \"multi_thread\")]", "#[allow(unused)]", "/// doc between", "async fn async_one() {}",
    "fn helper() {}", "#[test]", "#[ignore]", "fn ignored() {}", "#[test]", "fn foo() {}",
  ].join("\n"));
  const crateSrc = path.join(rustRoot, "crates", "x", "src");
  const putC = (rel, text) => { fs.mkdirSync(path.dirname(path.join(rustRoot, "crates", "x", rel)), { recursive: true }); fs.writeFileSync(path.join(rustRoot, "crates", "x", rel), text); };
  putC("Cargo.toml", "[package]\n");
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(crateSrc, rel)), { recursive: true }); fs.writeFileSync(path.join(crateSrc, rel), text); };
  put("lib.rs", "mod a;\n#[cfg(windows)]\nmod winonly;\n#[cfg(test)]\nmod b;\nmod nested;\n");
  put("winonly.rs", "#[test]\nfn w() {}\n");
  put("b.rs", "#[test]\nfn in_cfg_test_mod() {}\n");
  put("orphan.rs", "#[test]\nfn lonely() {}\n");
  put("nested/mod.rs", "mod inner;\n");
  put("nested/inner.rs", "#[test]\nfn deep() {}\n");
  put("gated.rs", "#[cfg(windows)]\n#[test]\nfn only_windows() {}\n#[cfg_attr(not(windows), ignore)]\n#[test]\nfn attr_gated() {}\n#[cfg(test)]\n#[test]\nfn test_gated() {}\n#[cfg(feature = \"x\")]\nmod m {\n    #[test]\n    fn in_gated_mod() {}\n}\n#[test]\nfn after_mod() {}\n");
  put("innergate.rs", "#![cfg(unix)]\n#[test]\nfn t() {}\n");
  put("innertest.rs", "#![cfg(test)]\n#[test]\nfn t() {}\n");
  put("anytest.rs", "#[cfg(any(test, feature = \"x\"))]\n#[test]\nfn t() {}\n#[cfg(all(test, windows))]\n#[test]\nfn all_gated() {}\n#[cfg(not(test))]\n#[test]\nfn not_test() {}\n");
  put("oneline.rs", "#[tokio::test(flavor = \"x\")] #[cfg(windows)]\nfn t() {}\n");
  put("comment.rs", "#[cfg(windows)]\n// why\n#[test]\nfn commented() {}\n#[cfg(windows)]\n\n#[test]\nfn blanked() {}\n");
  put("type.rs", "#[test]\nfn t() {}\n");
  put("rawinline.rs", "#[cfg(windows)]\nmod r#gated {\n    #[test]\n    fn t() {}\n}\n");
  put("nested_decl.rs", "#[test]\nfn t() {}\n");
  put("cmod.rs", "#[cfg(windows)]\n// why\nmod commented_mod;\n");
  put("cmod/commented_mod.rs", "#[test]\nfn t() {}\n");
  put("ok/tests/orphan.rs", "#[test]\nfn t() {}\n");
  put("ok.rs", "mod tests;\n");
  put("ok/tests.rs", "mod real;\n");
  put("ok/tests/real.rs", "#[test]\nfn t() {}\n");
  put("wt/tests/mod.rs", "#[test]\nfn t() {}\n");
  put("wt.rs", "mod tests;\n");
  put("bin/tool.rs", "#[test]\nfn t() {}\n");
  put("bin/multi/main.rs", "mod helper;\n#[test]\nfn t() {}\n");
  put("bin/multi/helper.rs", "#[test]\nfn t() {}\n");
  put("anc.rs", "#![cfg(windows)]\nmod anc_child;\n");
  put("anc/anc_child.rs", "#[test]\nfn t() {}\n");
  putC("tests/w.rs", "#![cfg(windows)]\nmod wcommon;\n");
  putC("tests/wcommon/mod.rs", "#[test]\nfn t() {}\n");
  putC("../y/Cargo.toml", "[package]\n");
  putC("../y/src/lib.rs", "#![cfg(windows)]\nmod a;\n");
  putC("../y/src/a.rs", "#[test]\nfn t() {}\n");
  put("attrs.rs", "#[cfg(windows)] // why\n#[test]\nfn p1() {}\n#[cfg(windows)]\n/* c */\n#[test]\nfn p3() {}\n#[cfg(\n    windows\n)]\n#[test]\nfn p4() {}\n#[cfg(\n    test\n)]\n#[test]\nfn multi_ok() {}\n#[cfg = \"x\"]\n#[test]\nfn weird() {}\n");
  put("mp.rs", "#[cfg(\n    windows\n)]\nmod mchild;\n");
  put("mp/mchild.rs", "#[test]\nfn t() {}\n");
  put("cm.rs", "/*\nmod o1;\n*/\nconst S: &str = \"\nmod o2;\n\";\nconst R: &str = r#\"x \" y\nmod o3;\n\"#;\nmod outer {\nmod o4;\n}\n");
  for (const o of ["o1", "o2", "o3", "o4"]) put(`cm/${o}.rs`, "#[test]\nfn t() {}\n");
  put("lintfile.rs", "#![cfg_attr(test, allow(dead_code))]\n#[test]\nfn t() {}\n");
  put("anyrev.rs", "#[cfg(any(feature = \"x\", test))]\n#[test]\nfn rev() {}\n");
  put("pathd.rs", "#[path = \"elsewhere.rs\"]\nmod pathchild;\n");
  put("pathd/pathchild.rs", "#[test]\nfn t() {}\n");
  put("outer.rs", "#[cfg(windows)]\nmod gout {\n    mod gin {\n        #[test]\n        fn t() {}\n    }\n}\n");
  putC("benches/b.rs", "#[test]\nfn t() {}\n");
  putC("examples/e.rs", "#[test]\nfn t() {}\n");
  putC("tests/fixtures/proj/Cargo.toml", "[package]\n");
  putC("tests/fixtures/proj/src/lib.rs", "#[test]\nfn t() {}\n");
  putC("tests/a.rs", "mod common;\n#[test]\nfn it() {}\n");
  putC("tests/common/mod.rs", "#[test]\nfn shared() {}\n");
  putC("tests/loose/mod.rs", "#[test]\nfn stray() {}\n");
  putC("tests/dir/main.rs", "#[test]\nfn main_t() {}\n");
  fs.writeFileSync(path.join(crateSrc, "lib.rs"), "mod a;\n#[cfg(windows)]\nmod winonly;\n#[cfg(test)]\nmod b;\nmod nested;\nmod gated;\nmod innergate;\nmod innertest;\nmod anytest;\nmod oneline;\nmod comment;\nmod r#type;\nmod rawinline;\nmod cmod;\nmod ok;\n#[cfg(windows)]\nmod wt;\nmod inl_holder {\n    mod nested_decl;\n}\nmod anc;\nmod attrs;\nmod mp;\nmod cm;\nmod lintfile;\nmod anyrev;\nmod pathd;\nmod outer;\n");
  const src = ["let failures = 0;", "const check = (l, c) => { if (!c) failures++; };", "check(\"a\", 1);", "check(\"b\", 1);", ""].join("\n");
  const row = (note, rowStatus = "") => checkRow(src, "pinned", note, { rustRoot, rowStatus });
  const A = "crates/x/src/a.rs";
  const clean = (r) => r.errors.length === 0 && r.unaccounted.length === 0;
  const why = (r) => r.errors.join(" | ") || `unaccounted ${r.unaccounted.length}`;
  t("rust: a valid clause naming a real test accounts for its lines (positive control)", clean(row(`Rust ${A}::foo: L3-L4.`)), why(row(`Rust ${A}::foo: L3-L4.`)));
  t("rust: async fn, #[tokio::test(args)] and attributes and doc comments between are accepted; two refs and Asserted: mix", clean(row(`Rust ${A}::async_one, ${A}::foo_bar: L3; Asserted: L4`)), why(row(`Rust ${A}::async_one, ${A}::foo_bar: L3; Asserted: L4`)));
  t("rust: a covered-by-crate row with a valid clause is accepted", clean(row(`Rust ${A}::foo: L3-L4`, "covered-by-crate")));
  t("rust: the prefix trap — naming `foo_ba` when only `foo_bar` exists is refused", row(`Rust ${A}::foo_ba: L3-L4`).errors.length === 1);
  t("rust: a nonexistent test fn is refused, and the error names the missing fn", row(`Rust ${A}::nope: L3-L4`).errors.length === 1 && /no `fn nope`/.test(row(`Rust ${A}::nope: L3-L4`).errors[0]));
  fs.writeFileSync(path.join(rustRoot, "other.rs"), "#[test]\nfn foo() {}\n");
  t("rust: a real test file outside crates/ is refused", row("Rust other.rs::foo: L3-L4").errors.length === 1);
  t("rust: a nonexistent file is refused", row("Rust crates/x/src/gone.rs::foo: L3-L4").errors.length === 1);
  t("rust: a path outside crates/ is refused", row("Rust ../a.rs::foo: L3-L4").errors.length === 1);
  t("rust: a fn with no #[test] above it is refused", row(`Rust ${A}::helper: L3-L4`).errors.length === 1);
  t("rust: an #[ignore]d test is refused", row(`Rust ${A}::ignored: L3-L4`).errors.length === 1);
  t("rust: a real test still leaves an unaccounted assertion refused", row(`Rust ${A}::foo: L3`).unaccounted.length === 1);
  t("rust: a covered-by-crate row with no Rust clause is refused", row("Asserted: L3-L4", "covered-by-crate").errors.length === 1);
  t("rust: a Rust clause with an unparseable range is an error", row(`Rust ${A}::foo: three`).errors.length >= 1);
  const X = (f, n) => row(`Rust crates/x/src/${f}::${n}: L3-L4`);
  t("rust: a #[cfg(windows)] test is refused", X("gated.rs", "only_windows").errors.length === 1);
  t("rust: a #[cfg_attr(..)] test is refused", X("gated.rs", "attr_gated").errors.length === 1);
  t("rust: #[cfg(test)] is accepted", clean(X("gated.rs", "test_gated")), why(X("gated.rs", "test_gated")));
  t("rust: a test inside an inline #[cfg(feature)] mod is refused, and the test after the mod is accepted", X("gated.rs", "in_gated_mod").errors.length === 1 && clean(X("gated.rs", "after_mod")));
  t("rust: a file-level #![cfg(unix)] is refused", X("innergate.rs", "t").errors.length === 1);
  t("rust: a file its parent declares under #[cfg(windows)] mod is refused", X("winonly.rs", "w").errors.length === 1);
  t("rust: a file declared under #[cfg(test)] mod is accepted", clean(X("b.rs", "in_cfg_test_mod")), why(X("b.rs", "in_cfg_test_mod")));
  t("rust: an orphan file no `mod` declares is refused", X("orphan.rs", "lonely").errors.length === 1);
  t("rust: a file reached through nested/mod.rs is accepted", clean(X("nested/inner.rs", "deep")), why(X("nested/inner.rs", "deep")));
  t("rust: a covered-by-crate row naming scenarios is refused", checkRowValues(new Map([["t.mjs", { file: "f", status: "covered-by-crate", scenarios: ["s"], disposition: "pinned" }]]), { tests: new Set(["t.mjs"]), scenarioIds: new Set(["s"]) }).length === 1);
  t("rust: a non-pinned covered-by-crate row is refused (checkRowValues)", checkRowValues(new Map([["t.mjs", { file: "f", status: "covered-by-crate", scenarios: [], disposition: "reasoned" }]]), { tests: new Set(["t.mjs"]), scenarioIds: new Set() }).length === 1);
  t("rust: a pinned covered-by-crate row is accepted (checkRowValues)", checkRowValues(new Map([["t.mjs", { file: "f", status: "covered-by-crate", scenarios: [], disposition: "pinned" }]]), { tests: new Set(["t.mjs"]), scenarioIds: new Set() }).length === 0);
  const C = (rel, n) => row(`Rust crates/x/${rel}::${n}: L3-L4`);
  t("rust: #![cfg(test)] file is accepted", clean(X("innertest.rs", "t")), why(X("innertest.rs", "t")));
  t("rust: cfg(any(test, ..)) is accepted; cfg(all(test, ..)) and cfg(not(test)) are refused", clean(X("anytest.rs", "t")) && X("anytest.rs", "all_gated").errors.length === 1 && X("anytest.rs", "not_test").errors.length === 1);
  t("rust: a one-line #[tokio::test(..)] #[cfg(windows)] is refused", X("oneline.rs", "t").errors.length === 1);
  t("rust: a cfg above a // comment line or a blank line is still seen", X("comment.rs", "commented").errors.length === 1 && X("comment.rs", "blanked").errors.length === 1);
  t("rust: a cfg above a // comment above `mod x;` in the parent is seen", C("src/cmod/commented_mod.rs", "t").errors.length === 1);
  t("rust: mod r#type; reaches type.rs (accepted)", clean(X("type.rs", "t")), why(X("type.rs", "t")));
  t("rust: a test inside #[cfg(windows)] mod r#gated {..} is refused", X("rawinline.rs", "t").errors.length === 1);
  t("rust: a `mod x;` indented inside an inline mod does not declare src/x.rs", X("nested_decl.rs", "t").errors.length === 1);
  t("rust: a tests/ directory under src/ is an ordinary module dir: an orphan there is refused", X("ok/tests/orphan.rs", "t").errors.length === 1);
  t("rust: a src/**/tests/<n>.rs declared through tests.rs is accepted", clean(X("ok/tests/real.rs", "t")), why(X("ok/tests/real.rs", "t")));
  t("rust: src/wt/tests/mod.rs under a #[cfg(windows)] mod wt; is refused", X("wt/tests/mod.rs", "t").errors.length === 1);
  t("rust: src/bin/<n>.rs and src/bin/<n>/main.rs are roots (accepted)", clean(X("bin/tool.rs", "t")) && clean(X("bin/multi/main.rs", "t")));
  t("rust: a top-level integration test crates/x/tests/a.rs is accepted", clean(C("tests/a.rs", "it")), why(C("tests/a.rs", "it")));
  t("rust: tests/common/mod.rs declared by `mod common;` in tests/a.rs is accepted; an undeclared tests/loose/mod.rs is refused", clean(C("tests/common/mod.rs", "shared")) && C("tests/loose/mod.rs", "stray").errors.length === 1);
  t("rust: tests/<n>/main.rs is a root", clean(C("tests/dir/main.rs", "main_t")));
  const refused1 = (r) => r.errors.length === 1;
  t("rust: a #![cfg(windows)] PARENT file refuses a test in its child", refused1(X("anc/anc_child.rs", "t")));
  t("rust: a #![cfg(windows)] tests/w.rs refuses tests/wcommon/mod.rs", refused1(C("tests/wcommon/mod.rs", "t")));
  t("rust: a #![cfg(windows)] crate lib.rs refuses everything below it", refused1(row("Rust crates/y/src/a.rs::t: L3-L4")));
  t("rust: a trailing comment after a cfg attribute does not hide the gate", refused1(X("attrs.rs", "p1")));
  t("rust: a /* */ line between a cfg attribute and the item does not hide the gate", refused1(X("attrs.rs", "p3")));
  t("rust: a multi-line #[cfg(\\n windows \\n)] is read as a gate", refused1(X("attrs.rs", "p4")));
  t("rust: a multi-line #[cfg(\\n test \\n)] is accepted", clean(X("attrs.rs", "multi_ok")), why(X("attrs.rs", "multi_ok")));
  t("rust: a cfg attribute the tool cannot parse is a gate", refused1(X("attrs.rs", "weird")));
  t("rust: a multi-line cfg on the `mod x;` line in the parent is a gate", refused1(X("mp/mchild.rs", "t")));
  t("rust: a column-0 `mod o;` inside a block comment is no declaration", refused1(X("cm/o1.rs", "t")));
  t("rust: a column-0 `mod o;` inside a multi-line string is no declaration", refused1(X("cm/o2.rs", "t")));
  t("rust: a column-0 `mod o;` inside a multi-line raw string is no declaration", refused1(X("cm/o3.rs", "t")));
  t("rust: an unindented `mod o;` inside an inline mod is no declaration", refused1(X("cm/o4.rs", "t")));
  t("rust: a lint-only #![cfg_attr(test, allow(..))] is no gate", clean(X("lintfile.rs", "t")), why(X("lintfile.rs", "t")));
  t("rust: cfg(any(feature, test)) with test last is accepted", clean(X("anyrev.rs", "rev")), why(X("anyrev.rs", "rev")));
  t("rust: a submodule of src/bin/<n>/main.rs is reached through main.rs", clean(X("bin/multi/helper.rs", "t")), why(X("bin/multi/helper.rs", "t")));
  t("rust: a #[path] module is refused", refused1(X("pathd/pathchild.rs", "t")));
  t("rust: benches/ and examples/ files are not roots", refused1(C("benches/b.rs", "t")) && refused1(C("examples/e.rs", "t")));
  t("rust: a fixture crate nested under tests/ is not a crate top", refused1(C("tests/fixtures/proj/src/lib.rs", "t")));
  t("rust: a gate on an OUTER inline mod around an ungated inner mod is refused", refused1(X("outer.rs", "t")));
  const rd = path.join(rustRoot, "rows");
  fs.mkdirSync(rd);
  const rows = (note) => { fs.writeFileSync(path.join(rd, "b1-rest-round1.tsv"), `test\tdisposition\tscenarios\tmutants\tnote\n${held}\treasoned\tx\t-\t${note}\n`); fs.writeFileSync(path.join(rd, "row-notes-anchor.json"), "{}"); return checkFiles(["b1-rest-round1.tsv"], null, { dir: rd, sha: "x", rustRoot }); };
  t("rust: a NON-pinned row with a bogus Rust clause is refused", rows(`Rust ${A}::nope: L3`).some((r) => r.errors.length && r.strict));
  t("rust: a NON-pinned row with a valid Rust clause or none is not reported", rows(`Rust ${A}::foo: L3`).length === 0 && rows("nothing").length === 0);
  const hardRun = (note, file) => { const d = path.join(rustRoot, "hard"); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d); fs.writeFileSync(path.join(d, file), `test\tdisposition\tscenarios\tmutants\tnote\trow_status\n${held}\tpinned\t-\t-\t${note}\tcovered-by-crate\n`); return spawnSync(process.execPath, [tool, "--dir", d], { encoding: "utf8" }); };
  const nonStrict = hardRun("Rust crates/loom-skills/src/nope.rs::x: L101", "b1-mcp-round1.tsv");
  t("rust: a bad Rust clause fails the run (exit 1) in a NON-strict round too", nonStrict.status === 1 && /nope\.rs does not exist/.test(nonStrict.stdout), `${nonStrict.status} ${nonStrict.stdout}`);
  const badEnd = hardRun("Rust crates/loom-skills/src/permission_widening/tests.rs::every_measured_loader_shape_still_fails_closed_with_the_reference_vectors: L9999", "b1-mcp-round1.tsv");
  t("rust: a Rust range endpoint that is no assertion site fails the run in a NON-strict round", badEnd.status === 1 && /Rust: L9999/.test(badEnd.stdout), `${badEnd.status} ${badEnd.stdout}`);
  const noClause = hardRun("Asserted: L101", "b1-mcp-round1.tsv");
  t("rust: a covered-by-crate row without a Rust clause fails the run in a NON-strict round", noClause.status === 1, `${noClause.status} ${noClause.stdout}`);
  t("rust: a bad Rust range endpoint is reported under the Rust label", /^Rust: L99 /.test(row(`Rust ${A}::foo: L99`).errors[0] ?? ""), JSON.stringify(row(`Rust ${A}::foo: L99`).errors));
  fs.rmSync(rustRoot, { recursive: true, force: true });
}

console.log(failures ? `check-row-notes self-test FAILED (${failures})` : "check-row-notes self-test passed");
process.exit(failures ? 1 : 0);
