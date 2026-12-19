#!/usr/bin/env node
// Usage: node judge/tools/red-diff.mjs <tip dir> <baseline dir>
// Compares the red scenarios of two collected full runs (the chunk logs under each dir, per OS) by scenario id.
// NEW-RED: red on the tip, green or partial on the baseline; it carries an [init] mark when its error is the McpClient.init throw (a mount that does not answer).
// INIT-RED: an init-failure red that is not already a NEW-RED (red on the baseline too). FIXED: red on the baseline only.
// NEW-PARTIAL: PASS on the baseline, PARTIAL (a skipped check) on the tip; informational, never changes the exit code.
// Exit 1 when a run is INCOMPLETE: no chunk log, a chunk log killed (RUN-TIMEOUT, RUN-INTERRUPTED, SIGNAL=) or without its `CHUNK i/n EXIT=` line, a scenario its chunk header declares
// but has no verdict, a header count that differs from the ids it lists, or the two runs judged different scenario sets.
import fs from "node:fs";
import path from "node:path";

const VERDICT = /^(PASS|PARTIAL|FAIL)  (\S+)  /;
const INIT_ERROR = /MCP initialize on \S+ failed/;
const CHUNK_LOG = /^(.+)-chunk-\d+-of-\d+\.txt$/;
const HEADER = /^chunk \d+\/\d+: (\d+) of \d+ scenarios$/;

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));
}

/** The reasons a chunk log is not a complete run of its chunk: killed or interrupted, no CHUNK EXIT line, or a declared scenario with no verdict. */
function problemsOf(name, lines, verdicts, declared, declaredCount) {
  const out = [];
  if (declaredCount !== null && declaredCount !== declared.length) out.push(`chunk log ${name} declares ${declaredCount} scenarios in its header but lists ${declared.length}`);
  const killed = lines.filter((l) => /^RUN-(TIMEOUT|INTERRUPTED)/.test(l) || /^EXIT=\d+ SIGNAL=/.test(l));
  if (killed.length) out.push(`chunk log ${name} was killed (${killed[0].trim().slice(0, 60)})`);
  if (!lines.some((l) => /^CHUNK \d+\/\d+ EXIT=\d+/.test(l))) out.push(`chunk log ${name} has no CHUNK EXIT= line`);
  if (!declared.length) out.push(`chunk log ${name} has no chunk header listing its scenarios`);
  for (const id of declared) if (!verdicts.has(id)) out.push(`${id} is declared by the header of ${name} but has no verdict`);
  return out;
}

/** { os: { verdicts: Map id -> { red, init, first }, incomplete: [reason] } } from every chunk log under dir. */
export function readRun(dir) {
  const run = {};
  for (const file of filesUnder(dir)) {
    const m = CHUNK_LOG.exec(path.basename(file));
    if (!m) continue;
    const os = (run[m[1]] ??= { verdicts: new Map(), incomplete: [] });
    const lines = fs.readFileSync(file, "utf8").replace(/\r/g, "").split("\n");
    const mine = new Map();
    const declared = [];
    const header = lines.findIndex((l) => HEADER.test(l));
    const declaredCount = header >= 0 ? Number(HEADER.exec(lines[header])[1]) : null;
    if (header >= 0) for (let i = header + 1; i < lines.length && lines[i] !== ""; i++) declared.push(lines[i]);
    let current = null;
    for (const line of lines) {
      const v = VERDICT.exec(line);
      if (v) {
        current = { red: v[1] === "FAIL", partial: v[1] === "PARTIAL", init: false, first: "" };
        mine.set(v[2], current);
      } else if (current && /^ {8}[x!] /.test(line)) {
        if (!current.first) current.first = line.trim();
        if (INIT_ERROR.test(line)) current.init = true;
      }
    }
    for (const [id, v] of mine) os.verdicts.set(id, v);
    os.incomplete.push(...problemsOf(path.basename(file), lines, mine, declared, declaredCount));
  }
  return run;
}

/** The report lines, and whether either run was incomplete or the two judged different scenario sets. */
export function compare(tip, baseline) {
  const out = [];
  let incomplete = false;
  const oses = [...new Set([...Object.keys(tip), ...Object.keys(baseline)])].sort();
  if (!oses.length) { out.push("INCOMPLETE no chunk log in either run"); incomplete = true; }
  for (const os of oses) {
    const t = tip[os], b = baseline[os];
    if (!t || !b) { out.push(`INCOMPLETE ${os}: no chunk logs in the ${t ? "baseline" : "tip"} run`); incomplete = true; continue; }
    for (const [name, r] of [["tip", t], ["baseline", b]]) for (const reason of r.incomplete) { out.push(`INCOMPLETE ${os}: ${name}: ${reason}`); incomplete = true; }
    const ids = (r) => [...r.verdicts.keys()];
    const onlyTip = ids(t).filter((id) => !b.verdicts.has(id)), onlyBase = ids(b).filter((id) => !t.verdicts.has(id));
    for (const id of onlyTip) out.push(`INCOMPLETE ${os}: ${id} judged on the tip only`);
    for (const id of onlyBase) out.push(`INCOMPLETE ${os}: ${id} judged on the baseline only`);
    if (onlyTip.length || onlyBase.length) incomplete = true;
    const red = (r) => ids(r).filter((id) => r.verdicts.get(id).red);
    out.push(`${os}: ${ids(t).length} scenarios on the tip (${red(t).length} red), ${ids(b).length} on the baseline (${red(b).length} red)`);
    for (const id of red(t).sort()) {
      const v = t.verdicts.get(id), was = b.verdicts.get(id);
      const mark = v.init ? " [init]" : "";
      if (was && !was.red) out.push(`NEW-RED ${os} ${id}${mark} :: ${v.first}`);
      else if (v.init) out.push(`INIT-RED ${os} ${id} :: ${v.first}`);
    }
    for (const id of ids(t).sort()) if (t.verdicts.get(id).partial && b.verdicts.get(id)?.red === false && !b.verdicts.get(id).partial) out.push(`NEW-PARTIAL ${os} ${id}`);
    for (const id of red(b).sort()) if (t.verdicts.has(id) && !t.verdicts.get(id).red) out.push(`FIXED ${os} ${id}`);
  }
  return { out, incomplete };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const [tipDir, baseDir, ...extra] = process.argv.slice(2);
  if (!tipDir || !baseDir || extra.length) { console.error("usage: red-diff.mjs <tip dir> <baseline dir>"); process.exit(2); }
  const { out, incomplete } = compare(readRun(tipDir), readRun(baseDir));
  console.log(out.join("\n"));
  process.exit(incomplete ? 1 : 0);
}
