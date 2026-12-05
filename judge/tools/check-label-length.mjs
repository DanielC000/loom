#!/usr/bin/env node
// Fails (exit 1) for every scenario check label over LABEL_CAP characters that is not in the frozen allowlist, and for every allowlist entry
// whose label is gone, edited or now within the cap, so the list only shrinks. Entries are keyed by file + exact label text, never by line.
//   node judge/tools/check-label-length.mjs [--cap <n>] [--dir <scenario dir>] [--allowlist <json>] [--write-allowlist]
// Limits (measured on SOURCE text, so every one errs toward under-reporting, never a false red):
//  - only the literal first argument of c.check / c.eq / c.skip is seen; an object-key label, a variable, a concatenation or a helper's own label is not;
//  - a `${...}` template is measured as written, so it can expand past the cap at runtime (b1-mcp-r12-session-prefix.mjs:45 is 149 in source, 157 at runtime);
//  - a backtick nested inside `${...}` ends the match early and cuts the measured label short;
//  - CRLF is normalised to LF before measuring and keying, so a Windows and a Linux checkout agree.
// A long runtime label is harmless: scrubCheck keeps it whole in the mutant runner's recorded text.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LABEL_CAP } from "../lib/label-cap.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CALL = /\.(?:check|eq|skip)\(\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

export const normaliseEol = (src) => src.replace(/\r\n/g, "\n");

export function labelsOf(rawSrc) {
  const src = normaliseEol(rawSrc);
  const out = [];
  for (const m of src.matchAll(CALL)) out.push({ line: src.slice(0, m.index).split("\n").length, label: m[2] });
  return out;
}

export function tooLong(src, cap = LABEL_CAP) {
  return labelsOf(src).filter((l) => l.label.length > cap);
}

// problems for { file: source } against an allowlist of { file, label }: new over-cap labels and stale entries.
export function judgeLabels(sources, allowlist, cap = LABEL_CAP) {
  const allowed = new Set(allowlist.map((e) => `${e.file}\n${e.label}`));
  const seen = new Set();
  const problems = [];
  for (const [file, src] of Object.entries(sources)) {
    for (const l of tooLong(src, cap)) {
      const key = `${file}\n${l.label}`;
      seen.add(key);
      if (!allowed.has(key)) problems.push(`${file}:${l.line}  new check label is ${l.label.length} chars (cap ${cap}): ${l.label}`);
    }
  }
  for (const e of allowlist) if (!seen.has(`${e.file}\n${e.label}`)) problems.push(`${e.file}  stale allowlist entry (label gone, edited or within the cap): ${e.label}`);
  return problems;
}

export const readSources = (dir) => Object.fromEntries(fs.readdirSync(dir).filter((x) => x.endsWith(".mjs")).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);
  const cap = Number(val("--cap", LABEL_CAP));
  const sources = readSources(path.resolve(val("--dir", path.join(here, "..", "scenarios"))));
  const listFile = path.resolve(val("--allowlist", path.join(here, "label-length-allowlist.json")));
  if (args.includes("--write-allowlist")) {
    const entries = Object.entries(sources).flatMap(([file, src]) => tooLong(src, cap).map((l) => ({ file, label: l.label })));
    fs.writeFileSync(listFile, `${JSON.stringify(entries, null, 1)}\n`);
    console.log(`wrote ${entries.length} entries to ${listFile}`);
    process.exit(0);
  }
  const problems = judgeLabels(sources, JSON.parse(fs.readFileSync(listFile, "utf8")), cap);
  for (const p of problems) console.log(`FAIL  ${p}`);
  console.log(problems.length ? `${problems.length} label-length problem(s)` : `ok: no new check label over ${cap} characters, no stale allowlist entry`);
  process.exit(problems.length ? 1 : 0);
}
