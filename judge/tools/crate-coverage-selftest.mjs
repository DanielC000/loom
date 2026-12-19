#!/usr/bin/env node
// Self-test of traceability/crate-coverage.mjs (loadCrateCoverage) against synthetic tables and a throwaway crates/ tree.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCrateCoverage } from "../traceability/crate-coverage.mjs";

let failures = 0;
const t = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` ${detail}`}`); if (!ok) failures++; };

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
const dir = path.join(repo, "tr");
fs.mkdirSync(dir);
fs.mkdirSync(path.join(repo, "crates", "x", "src"), { recursive: true });
fs.writeFileSync(path.join(repo, "crates", "x", "Cargo.toml"), "[package]\n");
fs.writeFileSync(path.join(repo, "crates", "x", "src", "lib.rs"), "mod a;\n");
fs.writeFileSync(path.join(repo, "crates", "x", "src", "a.rs"), "#[test]\nfn real() {}\n");
fs.writeFileSync(path.join(dir, "classification-v2.csv"), "file,bucket,protocol\nb2.mjs,B2,none\nb3.mjs,B3,none\none.mjs,B1,REST\n");
const A = "crates/x/src/a.rs";
const load = (rows) => {
  fs.writeFileSync(path.join(dir, "crate-coverage.tsv"), `test\tbucket\tstatus\trust\tnote\n${rows.join("\n")}\n`);
  return loadCrateCoverage({ dir, repoRoot: repo, b1Tests: new Set(["one.mjs"]) });
};
const refused = (rows, re) => { const r = load(rows); return r.errors.length >= 1 && re.test(r.errors.join("|")); };

const good = load([`b2.mjs\tB2\tcovered\t${A}::real\tn`, "b3.mjs\tB3\tnot covered\t-\tn"]);
t("a valid table loads clean (positive control)", good.errors.length === 0 && good.rows.length === 2, good.errors.join("|"));
t("a B1 test is refused", refused([`one.mjs\tB2\tcovered\t${A}::real\tn`], /is a B1 test/));
t("a bucket that disagrees with classification-v2.csv is refused", refused([`b2.mjs\tB3\tcovered\t${A}::real\tn`], /classification-v2.csv says B2/));
t("a test unknown to classification-v2.csv is refused", refused([`nope.mjs\tB2\tcovered\t${A}::real\tn`], /unknown test/));
t("a nonexistent Rust test is refused", refused([`b2.mjs\tB2\tcovered\t${A}::rea\tn`], /no `fn rea`/));
t("a covered row naming no Rust test is refused", refused(["b2.mjs\tB2\tcovered\t-\tn"], /names no Rust test/));
t("a not-covered row naming a Rust test is refused", refused([`b2.mjs\tB2\tnot covered\t${A}::real\tn`], /not covered but names/));
t("an unknown status is refused", refused([`b2.mjs\tB2\tmostly\t${A}::real\tn`], /has status mostly/));
t("a Rust path outside crates/ is refused", refused(["b2.mjs\tB2\tcovered\tother/a.rs::real\tn"], /not a crates/));
t("a ref with no ::fn is refused", refused([`b2.mjs\tB2\tcovered\t${A}\tn`], /no ::<fn>|not a crates/));
t("a duplicated test is refused", refused([`b2.mjs\tB2\tcovered\t${A}::real\tn`, "b2.mjs\tB2\tnot covered\t-\tn"], /appears twice/));

fs.rmSync(repo, { recursive: true, force: true });
console.log(failures ? `crate-coverage self-test FAILED (${failures})` : "crate-coverage self-test passed");
process.exit(failures ? 1 : 0);
