// crate-coverage.tsv: TS tests outside the B1 pipeline (buckets B2 and B3 of classification-v2.csv) that Rust crate tests cover,
// partly cover or do not cover. Every cited Rust test must exist as a named test (judge/tools/rust-tests.mjs).
import fs from "node:fs";
import path from "node:path";
import { rustRefProblem } from "../tools/rust-tests.mjs";

export const CRATE_COVERAGE_STATUSES = ["covered", "partial", "not covered"];
export const CRATE_COVERAGE_BUCKETS = ["B2", "B3"];

// Returns { rows, errors }. `b1Tests` is the set of B1 test files: a B1 test belongs in a b1 round file, not here.
export function loadCrateCoverage({ dir, repoRoot, b1Tests }) {
  const lines = (f) => fs.readFileSync(path.join(dir, f), "utf8").replaceAll("\r\n", "\n").trim().split("\n").slice(1);
  // The first two CSV fields (file, bucket) are never quoted, so a plain split reads them; a quoted field's own lines are never keys.
  const bucketOf = new Map(lines("classification-v2.csv").map((l) => l.split(",")).map(([file, bucket]) => [file, bucket]));
  const rows = [];
  const errors = [];
  const seen = new Set();
  for (const [test, bucket, status, rust, note = ""] of lines("crate-coverage.tsv").map((l) => l.split("\t"))) {
    const where = `crate-coverage.tsv row ${test}`;
    if (seen.has(test)) errors.push(`${where} appears twice`);
    seen.add(test);
    if (b1Tests.has(test)) errors.push(`${where} is a B1 test: record it in a b1 round file`);
    if (!CRATE_COVERAGE_BUCKETS.includes(bucket)) errors.push(`${where} has bucket ${bucket}`);
    else if (bucketOf.get(test) !== bucket) errors.push(`${where} says ${bucket}, classification-v2.csv says ${bucketOf.get(test) ?? "nothing (unknown test)"}`);
    if (!CRATE_COVERAGE_STATUSES.includes(status)) errors.push(`${where} has status ${status}`);
    const refs = rust === "-" ? [] : rust.split(",").map((r) => r.trim().split("::"));
    if (status === "not covered" && refs.length) errors.push(`${where} is not covered but names Rust tests`);
    if (status !== "not covered" && !refs.length) errors.push(`${where} is ${status} but names no Rust test`);
    for (const [file, name] of refs) { const why = name ? rustRefProblem(repoRoot, file, name) : `${file} has no ::<fn>`; if (why) errors.push(`${where}: ${why}`); }
    rows.push({ test, bucket, status, refs: refs.map(([file, name]) => `${file}::${name}`), note });
  }
  return { rows, errors };
}
