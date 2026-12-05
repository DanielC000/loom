#!/usr/bin/env node
// Self-test of check-row-notes.mjs: the extractor on synthetic shapes, and negative controls on real rows (the omissions the
// reviews of card 58719103 rounds 1 and 2 found) against the reference TS tests.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

console.log(failures ? `check-row-notes self-test FAILED (${failures})` : "check-row-notes self-test passed");
process.exit(failures ? 1 : 0);
