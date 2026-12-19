#!/usr/bin/env node
// Requires every assertion of a B1 row's TS test (the reference copy under packages/daemon/test) to be accounted for in the
// row's note, as TS line numbers of that file, in clauses that START with a keyword:
//   Asserted: L12-L30, L41; Not asserted: L55-L60, L70 (why).
// A third clause form accounts for lines as Asserted does and names the Rust tests that assert them (card 5ed7a04b):
//   Rust crates/x/src/a.rs::test_fn[, crates/y/src/b.rs::other]: L12-L30.
// Each named test must exist as an ungated #[test] in the crate's module tree (judge/tools/rust-tests.mjs). The Rust refs of
// EVERY round row are checked, whatever its disposition; a covered-by-crate row must be `pinned` and carry a Rust clause.
// Every listed line and every range endpoint must be an extracted assertion site, and a range covers only the sites inside it.
//   node judge/tools/check-row-notes.mjs [--strict-from <N>] [--list] [--file <tsv>] [--anchor <tsv>] [--dir <tsv dir>]
// A row of `b1-<family>-round<N>.tsv` fails when N >= the family's strict-from (STRICT_FROM, else NEW_FAMILY_STRICT_FROM);
// earlier rounds are only reported. --strict-from overrides that for every file. Exit 1 on a strict failure, and on a Rust-clause
// or covered-by-crate error in ANY round (strictness governs only the assertion-accounting rule).
// Each round file records the judge/reference.json sha its line numbers were taken against in row-notes-anchor.json; another
// sha makes its rows STALE until the lines are re-checked and `--anchor <tsv>` re-records the sha.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";
import { rustRefProblem } from "./rust-tests.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const traceDir = path.join(root, "judge", "traceability");
const testDir = path.join(root, "packages", "daemon", "test");
const referenceFile = path.join(root, "judge", "reference.json");
const ANCHOR_FILE = "row-notes-anchor.json";

export const STRICT_FROM = { mcp: 2, db: 2 };
export const NEW_FAMILY_STRICT_FROM = 1;
// Files with the disposition in column 2 and the note in column 5 (round files), or the legacy layout (status, mutants, note).
const LEGACY_FILES = { "b1-round4.tsv": { statusCol: 1, noteCol: 3 } };

const FAIL_COUNTER = /\b(?:failures|failed|failCount|fails?|bad|errors?|nfail)\s*(?:\+\+|\+=)|process\.exitCode/;
const HELPER_DEF = /^\s*(?:export\s+)?(?:const|let|var|async function|function)\s+([A-Za-z_$][\w$]*)\b/;
const STRINGS = /(["'`])(?:\\.|(?!\1).)*\1/g;
const SPAN_CAP = 200;

const paramsOf = (line) => {
  const m = /^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([\w$]+))\s*=>/.exec(line) ?? /function\s+[\w$]+\s*\(([^)]*)\)/.exec(line);
  return m ? (m[1] ?? m[2] ?? "").split(",").map((p) => p.replace(/[=].*$/, "").replace(/[.{}\[\]\s]/g, "")).filter(Boolean) : [];
};

// Assertion sites of one TS test: { line, label } where label is the leading string/template literal of the call, or null.
export function extractAssertions(src) {
  const lines = src.replaceAll("\r\n", "\n").split("\n");
  const helpers = new Set();
  const helperBody = new Set();
  const spanOf = (i) => {
    let depth = 0;
    let seen = false;
    for (let k = i; k < lines.length && k < i + SPAN_CAP; k++) {
      for (const c of lines[k].replace(STRINGS, "")) { if (c === "{") { depth++; seen = true; } else if (c === "}") depth--; }
      if (!seen || depth <= 0) return [i, k];
    }
    return [i, i];
  };
  const markHelpers = (isHelper) => lines.forEach((l, i) => {
    const m = HELPER_DEF.exec(l);
    if (!m || helpers.has(m[1])) return;
    const [from, to] = spanOf(i);
    if (isHelper(lines.slice(from, to + 1), paramsOf(l))) {
      helpers.add(m[1]);
      for (let k = from; k <= to; k++) helperBody.add(k);
    }
  });
  markHelpers((body) => body.some((x) => FAIL_COUNTER.test(x)));
  // A wrapper passes one of its own parameters on to a helper (`check(label, ...)`, ``check(`(2) ${label}`, ...)``).
  for (let pass = 0; pass < 3 && helpers.size; pass++) {
    const call = new RegExp(`(?<![\\w$.])(?:${[...helpers].map((h) => h.replace(/\$/g, "\\$")).join("|")})\\((.*)`);
    markHelpers((body, params) => params.length > 0 && body.some((x) => { const m = call.exec(x); return !!m && params.some((p) => new RegExp(`(?<![\\w$.])${p.replace(/\$/g, "\\$")}\\b`).test(m[1])); }));
  }
  for (const imp of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?assert(?:\/strict)?["']/g)) for (const n of imp[1].split(",")) helpers.add(n.trim().split(/\s+as\s+/).pop());
  for (const imp of src.matchAll(/import\s+([\w$]+)\s+from\s*["'](?:node:)?assert(?:\/strict)?["']/g)) helpers.add(imp[1]);
  helpers.delete("");
  const names = [...helpers].map((h) => h.replace(/\$/g, "\\$"));
  const site = names.length ? new RegExp(`(?<![\\w$.])(${names.join("|")})(?:\\.\\w+)?\\(`) : null;
  const out = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t.startsWith("//") || t.startsWith("*")) return;
    const m = site && !helperBody.has(i) ? site.exec(l) : null;
    if (m) {
      const rest = l.slice(m.index + m[0].length).trimStart();
      const lit = /^(["'`])((?:\\.|(?!\1).)*)/.exec(rest);
      out.push({ line: i + 1, label: lit ? lit[2].slice(0, 90) : null });
    } else if (!helperBody.has(i) && FAIL_COUNTER.test(l)) out.push({ line: i + 1, label: null });
  });
  return out;
}

const ITEM = /^L(\d+)(?:\s*-\s*L?(\d+))?$/;
// Splits on `;` and `. ` outside parentheses, and drops every balanced parenthesised group (nesting allowed).
// `balanced` is false when a `)` has no `(` or a `(` is never closed.
export function splitOutsideParens(text) {
  const clauses = [];
  let depth = 0;
  let balanced = true;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") { if (depth === 0) balanced = false; else depth--; }
    if (depth === 0 && (c === ";" || (c === "." && /\s/.test(text[i + 1] ?? "")))) { clauses.push(cur); cur = ""; while (/\s/.test(text[i + 1] ?? "")) i++; } else cur += c;
  }
  clauses.push(cur);
  return { clauses, balanced: balanced && depth === 0 };
}

const stripParens = (text) => {
  let depth = 0;
  let out = "";
  for (const c of text) {
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0) out += c;
  }
  return out;
};

// A clause is accounting only when it starts with `Asserted:` or `Not asserted:` (after an optional `TS lines:`), or is a
// `Rust <file>::<fn>: ..` clause (parseRustClauses).
export function parseNote(note) {
  const out = { asserted: [], notAsserted: [], errors: [] };
  const { clauses, balanced } = splitOutsideParens(note);
  if (!balanced) out.errors.push("unbalanced parentheses in the note");
  for (const clause of clauses) {
    const m = /^\s*(?:TS lines:\s*)?(Not asserted|Asserted):\s*(.*)$/i.exec(clause);
    if (!m) continue;
    parseRanges(m[2], m[1], /^not/i.test(m[1]) ? out.notAsserted : out.asserted, out.errors);
  }
  return out;
}

function parseRanges(text, label, into, errors) {
  for (const raw of stripParens(text).replace(/\.\s*$/, "").split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const r = ITEM.exec(item);
    if (!r) { errors.push(`unparseable range text "${item}" in "${label}:"`); continue; }
    into.push([+r[1], +(r[2] ?? r[1])]);
  }
}

const RUST_CLAUSE = /^\s*Rust\s+((?:[\w./-]+::\w+)(?:\s*,\s*[\w./-]+::\w+)*)\s*:\s*(.*)$/i;
// `Rust crates/x/src/a.rs::test_fn[, crates/y.rs::other]: L12-L30, L41` accounts for those TS lines like `Asserted:`, and names
// the Rust tests that assert them. Returns { refs: [{ file, name }], ranges, errors }.
export function parseRustClauses(note) {
  const out = { refs: [], ranges: [], errors: [] };
  for (const clause of splitOutsideParens(note).clauses) {
    const m = RUST_CLAUSE.exec(clause);
    if (!m) { if (/^\s*Rust\s+\S*::/i.test(clause)) out.errors.push(`unparseable Rust clause "${clause.trim().slice(0, 80)}"`); continue; }
    for (const ref of m[1].split(",")) { const [file, name] = ref.trim().split("::"); out.refs.push({ file, name }); }
    parseRanges(m[2], "Rust", out.ranges, out.errors);
  }
  return out;
}

const rustRefErrors = (refs, rustRoot) => refs.flatMap(({ file, name }) => { const why = rustRefProblem(rustRoot, file, name); return why ? [`Rust clause: ${why}`] : []; });

const within = (ranges, line) => ranges.some(([a, b]) => line >= a && line <= b);

// One row -> { assertions, unaccounted, contradiction, both, errors }. A range's endpoints must be sites and it covers only
// the sites inside it; a fully `pinned` row may not list anything as not asserted; a site may not be on both lists.
export function checkRow(src, disposition, note, { rowStatus = "", rustRoot = root } = {}) {
  const assertions = extractAssertions(src);
  const sites = new Set(assertions.map((a) => a.line));
  const parsed = parseNote(note);
  const rust = parseRustClauses(note);
  const { notAsserted, errors } = parsed;
  const asserted = [...parsed.asserted, ...rust.ranges];
  const hardErrors = [...rust.errors, ...rustRefErrors(rust.refs, rustRoot)];
  if (rowStatus === "covered-by-crate" && rust.refs.length === 0) hardErrors.push("a covered-by-crate row needs a Rust clause naming its tests");
  for (const [name, ranges] of [["Asserted", parsed.asserted], ["Rust", rust.ranges], ["Not asserted", notAsserted]]) {
    for (const [a, b] of ranges) for (const e of new Set([a, b])) if (!sites.has(e)) (name === "Rust" ? hardErrors : errors).push(`${name}: L${e} is not an assertion site of the TS file`);
  }
  errors.push(...hardErrors);
  const unaccounted = assertions.filter((a) => !within(asserted, a.line) && !within(notAsserted, a.line));
  const fully = /^pinned/.test(disposition) && !/in part/.test(disposition);
  const both = assertions.filter((a) => within(asserted, a.line) && within(notAsserted, a.line));
  if (assertions.length === 0) errors.push("the extractor sees no assertions in the TS file");
  return { assertions, unaccounted, contradiction: fully ? assertions.filter((a) => within(notAsserted, a.line)) : [], both, errors, hard: hardErrors.length > 0 };
}

export const roundOf = (file) => +(/round(\d+)\.tsv$/.exec(file)?.[1] ?? 0);
export const familyOf = (file) => /^b1-(.+)-round\d+\.tsv$/.exec(file)?.[1] ?? "";
export const strictFromFor = (file) => (file in LEGACY_FILES ? Infinity : STRICT_FROM[familyOf(file)] ?? NEW_FAMILY_STRICT_FROM);
export const referenceSha = () => JSON.parse(fs.readFileSync(referenceFile, "utf8")).sha;
const loadAnchors = (dir) => (fs.existsSync(path.join(dir, ANCHOR_FILE)) ? JSON.parse(fs.readFileSync(path.join(dir, ANCHOR_FILE), "utf8")) : {});

const isRoundFile = (f) => /^b1-.+-round\d+\.tsv$/.test(f);
const listB1 = (dir) => fs.readdirSync(dir).filter((f) => /^b1-.*\.tsv$/.test(f)).sort();
export const roundFiles = (dir = traceDir) => listB1(dir).filter((f) => isRoundFile(f) || f in LEGACY_FILES);
// Other b1-*.tsv files are not row-disposition files; the output names every one so none is skipped silently.
export const skippedFiles = (dir = traceDir) => listB1(dir).filter((f) => !isRoundFile(f) && !(f in LEGACY_FILES));

// `override` (a round number) replaces the per-family strict-from for every file.
export function checkFiles(files, override = null, { dir = traceDir, testsDir = testDir, sha = referenceSha(), rustRoot = root } = {}) {
  const anchors = loadAnchors(dir);
  const results = [];
  for (const f of files) {
    const strict = roundOf(f) >= (override ?? strictFromFor(f));
    const layout = LEGACY_FILES[f] ?? { statusCol: 1, noteCol: 4 };
    const stale = anchors[f] !== sha ? (anchors[f] ? `anchored at reference ${anchors[f].slice(0, 8)}, the reference is now ${sha.slice(0, 8)}` : "no anchor recorded") : null;
    const [head, ...body] = fs.readFileSync(path.join(dir, f), "utf8").replaceAll("\r\n", "\n").trim().split("\n");
    const rowStatusCol = head.split("\t").indexOf("row_status");
    for (const line of body) {
      const cols = line.split("\t");
      const test = cols[0];
      if (!/^pinned/.test(cols[layout.statusCol])) {
        const refs = parseRustClauses(cols[layout.noteCol] ?? "");
        const errors = [...refs.errors, ...rustRefErrors(refs.refs, rustRoot)];
        if (errors.length) results.push({ file: f, test, strict, stale: null, pinned: false, hard: true, assertions: [], unaccounted: [], contradiction: [], both: [], errors });
        continue;
      }
      const tsPath = path.join(testsDir, test);
      const base = { file: f, test, strict, stale, pinned: true, hard: false, assertions: [], unaccounted: [], contradiction: [], both: [], errors: [] };
      if (!fs.existsSync(tsPath)) { results.push({ ...base, missing: true }); continue; }
      const checked = checkRow(fs.readFileSync(tsPath, "utf8"), cols[layout.statusCol], cols[layout.noteCol] ?? "", { rowStatus: rowStatusCol < 0 ? "" : cols[rowStatusCol], rustRoot });
      results.push({ ...base, ...checked });
    }
  }
  return results;
}

// A Rust-clause or covered-by-crate error fails in EVERY round; strictness only governs the assertion-accounting rule.
export const failing = (r) => !!(r.missing || r.stale || r.unaccounted.length || r.contradiction.length || r.both.length || r.errors.length);
const fmt = (a) => `L${a.line}${a.label ? ` ${JSON.stringify(a.label)}` : ""}`;

export function report(results, { list = false, skipped = [] } = {}) {
  let strictFailures = 0;
  for (const r of results) {
    const bad = failing(r);
    const fails = bad && (r.strict || r.hard);
    if (fails) strictFailures++;
    if (!list && !fails) continue;
    const head = r.missing ? "TS test not found in the reference copy" : `${r.assertions.length - r.unaccounted.length}/${r.assertions.length} accounted`;
    console.log(`${bad ? (fails ? "FAIL" : "note") : "ok  "} [${r.strict ? "STRICT" : r.hard ? "HARD" : "info"}] ${r.file} ${r.test}: ${head}`);
    if (r.stale) console.log(`      STALE: ${r.stale}; re-check the line numbers against the current reference, then run: node judge/tools/check-row-notes.mjs --anchor ${r.file}`);
    for (const e of r.errors) console.log(`      ${e}`);
    for (const a of r.unaccounted.slice(0, list ? Infinity : 8)) console.log(`      unaccounted ${fmt(a)}`);
    if (!list && r.unaccounted.length > 8) console.log(`      ... and ${r.unaccounted.length - 8} more`);
    for (const a of r.contradiction) console.log(`      pinned row lists as not asserted ${fmt(a)}`);
    for (const a of r.both) console.log(`      listed as both asserted and not asserted ${fmt(a)}`);
  }
  if (skipped.length) console.log(`row notes: not row-disposition files, not checked: ${skipped.join(", ")}`);
  const extra = results.filter((r) => !r.pinned).length;
  console.log(`row notes: ${results.length - extra} pinned rows checked${extra ? `, ${extra} non-pinned rows with Rust errors` : ""}, ${results.filter(failing).length} incomplete (${strictFailures} in strict rounds${extra || results.some((r) => r.hard) ? " or with Rust errors" : ""})`);
  return strictFailures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  refuseUnknownFlags(process.argv.slice(2), {
    value: ["--strict-from", "--file", "--anchor", "--dir"],
    bool: ["--list"],
    usage: "usage: node judge/tools/check-row-notes.mjs [--strict-from <N>] [--list] [--file <tsv>] [--anchor <tsv>] [--dir <tsv dir>] [--help]\n--anchor rewrites row-notes-anchor.json; every other mode only reads. Exit 1 on a strict failure, 2 on a usage error.",
  });
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  const bail = (m) => { console.error(m); process.exit(2); };
  const dir = arg("--dir") ? path.resolve(arg("--dir")) : traceDir;
  if (arg("--anchor")) {
    const f = path.basename(arg("--anchor"));
    if (!roundFiles(dir).includes(f)) bail(`--anchor: ${f} is not a row-notes round file`);
    const anchors = loadAnchors(dir);
    anchors[f] = referenceSha();
    fs.writeFileSync(path.join(dir, ANCHOR_FILE),`${JSON.stringify(Object.fromEntries(Object.entries(anchors).sort()), null, 2)}\n`);
    console.log(`anchored ${f} at reference ${anchors[f].slice(0, 8)}`);
    process.exit(0);
  }
  const sf = arg("--strict-from");
  const strictFrom = sf === null ? null : Number(sf);
  if (sf !== null && !Number.isInteger(strictFrom)) bail(`--strict-from needs a round number, got "${sf}"`);
  const only = arg("--file");
  const files = only ? [path.basename(only)] : roundFiles(dir);
  process.exit(report(checkFiles(files, strictFrom, { dir }), { list: process.argv.includes("--list"), skipped: only ? [] : skippedFiles(dir) }) ? 1 : 0);
}
