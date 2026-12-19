// The round dispositions of b1-tests.tsv: every `b1-<family>-round<N>.tsv` carrying the row_status, row_scenarios and
// row_note columns overrides that test's generated row. Round numbers are per family, so only a later round of the SAME
// family supersedes an earlier one; a test whose latest rows in two different families disagree is an error. The legacy
// b1-round4.tsv has no row columns and only names tests.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const B1_STATUSES = ["scenario", "covered-by", "covered-by-crate", "candidate", "not yet", "dropped"];
// `candidate` is map-b1's unreviewed guess, never a verdict: a matrix may not carry one.
export const B1_VERDICT_STATUSES = B1_STATUSES.filter((s) => s !== "candidate");
const ROW_COLUMNS = ["row_status", "row_scenarios", "row_note"];

export const roundFileNames = (dir = here) => fs.readdirSync(dir).filter((f) => /^b1-.+-round\d+\.tsv$/.test(f) || f === "b1-round4.tsv").sort();
const roundNumber = (file) => +(/round(\d+)\.tsv$/.exec(file)[1]);
const roundFamily = (file) => /^b1-(.+)-round\d+\.tsv$/.exec(file)?.[1] ?? "legacy";
const lf = (text) => text.replaceAll("\r\n", "\n");
const sameRow = (a, b) => a.status === b.status && a.disposition === b.disposition && a.scenarios.join() === b.scenarios.join() && a.note === b.note;

// Returns rows (Map<test, { status, scenarios, note, file, round, family }>), superseded (a later round of the same family
// replacing a differing earlier row: { test, from, to }, information only), named (every test any round file names) and errors.
export const loadRoundRows = (dir = here, files = roundFileNames(dir)) => {
  const errors = [];
  const named = new Set();
  const superseded = [];
  const latest = new Map();
  const ordered = files.map((file) => ({ file, round: roundNumber(file), family: roundFamily(file) })).sort((a, b) => a.round - b.round || a.file.localeCompare(b.file));
  for (const { file, round, family } of ordered) {
    const [head, ...body] = lf(fs.readFileSync(path.join(dir, file), "utf8")).trim().split("\n").map((l) => l.split("\t"));
    const col = Object.fromEntries(head.map((h, i) => [h, i]));
    const hasRows = ROW_COLUMNS.every((c) => c in col);
    if (!hasRows && ROW_COLUMNS.some((c) => c in col)) errors.push(`${file}: has only some of ${ROW_COLUMNS.join(", ")}`);
    const seen = new Set();
    for (const r of body) {
      const test = r[0];
      if (seen.has(test)) errors.push(`${file}: ${test} appears twice`);
      seen.add(test);
      named.add(test);
      if (!hasRows) continue;
      const next = { status: r[col.row_status], scenarios: r[col.row_scenarios] === "-" ? [] : r[col.row_scenarios].split(","), note: r[col.row_note], disposition: r[col.disposition] ?? "", file, round, family };
      const perFamily = latest.get(test) ?? new Map();
      latest.set(test, perFamily);
      const prev = perFamily.get(family);
      if (prev && !sameRow(prev, next)) superseded.push({ test, from: prev, to: next });
      perFamily.set(family, next);
    }
  }
  const rows = new Map();
  for (const [test, perFamily] of latest) {
    const [first, ...others] = [...perFamily.values()];
    for (const o of others) if (!sameRow(first, o)) errors.push(`${test}: ${first.file} and ${o.file} (different families) disagree`);
    rows.set(test, first);
  }
  return { rows, superseded, errors, named };
};

export const describeSuperseded = ({ test, from, to }) => `${test}: ${from.status} (${from.file}, round ${from.round}) -> ${to.status} (${to.file}, round ${to.round})`;

// A b1-review.tsv row for a test a round file owns is dead: the round row always wins, so editing it would do nothing.
export const shadowedReviewRows = (reviewTests, rows) => [...reviewTests].filter((t) => rows.has(t)).map((t) => `b1-review.tsv row ${t} is shadowed by ${rows.get(t).file}: delete it`);

export const checkRowValues = (rows, { tests, scenarioIds }) => {
  const errors = [];
  for (const [test, r] of rows) {
    if (!tests.has(test)) errors.push(`${r.file}: ${test} is not a B1 test`);
    if (!B1_STATUSES.includes(r.status)) errors.push(`${r.file}: ${test} has status ${r.status}`);
    for (const s of r.scenarios) if (!scenarioIds.has(s)) errors.push(`${r.file}: ${test} names unknown scenario ${s}`);
    if (r.status === "covered-by-crate") {
      if (!/^pinned/.test(r.disposition ?? "")) errors.push(`${r.file}: ${test} is covered-by-crate but its disposition is not pinned, so no note check reads its Rust clauses`);
      if (r.scenarios.length) errors.push(`${r.file}: ${test} is covered-by-crate but names scenarios: a row a scenario partly covers keeps status scenario and carries Rust clauses`);
    }
  }
  return errors;
};

// The committed b1-tests.tsv must already carry every round row exactly; returns the tests where it does not.
export const roundRowDrift = (committedLines, rows) => {
  const committed = new Map(committedLines.slice(1).map((l) => { const c = l.split("\t"); return [c[0], c]; }));
  const drift = [];
  for (const [test, r] of rows) {
    const c = committed.get(test);
    const want = [r.status, r.scenarios.join(",") || "-", "reviewed", r.note.replaceAll("\t", " ")];
    if (!c || c.slice(3).join("\t") !== want.join("\t")) drift.push(test);
  }
  return drift;
};
