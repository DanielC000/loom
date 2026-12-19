#!/usr/bin/env node
// Re-anchor `@decision sha:<8hex>` comments whose sha no longer resolves (history rewrite) to the landed commit.
//   node packages/daemon/scripts/reanchor-orphan-decision-shas.mjs [--repo <dir>] [--commit-map <path>] [--apply] [--json]
// Dry run by default; `--apply` rewrites every `sha:<old>` token, `git mv`s the record, updates its H1 + Source
// line, and rewrites other references to the old record filename. Refusals (listed, never guessed):
//   SUBJECT source: the record must record the commit's exact subject; exactly one landed commit has it;
//     `git log -S` puts that commit at/before the anchor's introducing commit.
//   COMMIT-MAP source (only when --commit-map is passed; never hard-coded): the 8-hex id prefixes exactly one
//     `old` entry, the mapped sha verifies as a commit, and a recorded subject (if any) equals its subject.
//   Both sources active: they must agree. The new id must have no record in docs/adr|decisions|investigations.
// Only the 8-hex id changes; comment text is never reworded.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const RECORD_DIRS = ["docs/adr", "docs/decisions", "docs/investigations"];
const CONVENTIONAL = /^[a-z]+(\([^)]*\))?!?: \S/;

function git(repo, args, opts = {}) {
  return execFileSync("git", ["--no-pager", ...args], {
    cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...opts,
  });
}

/** Pull the commit subject a record recorded for `oldSha`; null when it records none. Pure. */
export function extractRecordedSubject(text, oldSha) {
  const needle = new RegExp("`?" + oldSha + "[0-9a-f]{0,32}`?", "g");
  let m;
  while ((m = needle.exec(text))) {
    const window = text.slice(m.index + m[0].length, m.index + m[0].length + 600);
    const q = /^[^()"`]{0,40}\(\s*(?:"([^"\n]+)"|`([^`\n]+)`)\s*\)/.exec(window) // `sha` ("subject")
      ?? /^[^"`\n]{0,60}\(\s*(?:"([^"\n]+)"|`([^`\n]+)`)/.exec(window);
    const q3 = /^\s*,\s*`([^`\n]+)`/.exec(window); // (`<full sha>`, `subject`, date)
    const subj = q ? (q[1] ?? q[2]) : q3 && q3[1];
    if (subj && CONVENTIONAL.test(subj.trim())) return subj.trim();
    // a record whose Source line is `Source: commit X, no board card ("subject")` (comma between)
    const q2 = /^[^"\n]{0,80}\("([^"\n]+)"/.exec(window);
    if (q2 && CONVENTIONAL.test(q2[1].trim())) return q2[1].trim();
  }
  return null;
}

/** Index of landed commits by exact subject: Map<subject, sha[]>. */
export function subjectIndex(repo) {
  const idx = new Map();
  for (const line of git(repo, ["log", "--all", "--format=%H%x1f%s"]).split("\n")) {
    if (!line) continue;
    const [sha, subject] = line.split("\x1f");
    if (!idx.has(subject)) idx.set(subject, []);
    idx.get(subject).push(sha);
  }
  return idx;
}

function isAncestorOrSame(repo, a, b) {
  if (a === b) return true;
  try { git(repo, ["merge-base", "--is-ancestor", a, b]); return true; } catch { return false; }
}

/** `git log -S` cross-check: matched commit must be (an ancestor of) the introducer of the anchor text. */
export function crossCheck(repo, oldSha, files, matched) {
  for (const f of files) {
    let out = "";
    try { out = git(repo, ["log", "-S@decision sha:" + oldSha, "--format=%H", "--reverse", "--", f]); } catch { continue; }
    const first = out.split("\n").filter(Boolean)[0];
    if (first && isAncestorOrSame(repo, matched, first)) return { ok: true, introducer: first };
  }
  return { ok: false };
}

export function recordFilesFor(repo, id) {
  const hits = [];
  for (const d of RECORD_DIRS) {
    const dir = path.join(repo, d);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) if (f.startsWith(id)) hits.push(d + "/" + f);
  }
  return hits;
}

/** Parse a filter-repo `commit-map` ("old new" 40-hex pairs, one header line) into Map<old, new>. Pure. */
export function parseCommitMap(text) {
  const m = new Map();
  for (const line of text.split(/\r?\n/)) {
    const mm = /^([0-9a-f]{40}) ([0-9a-f]{40})$/.exec(line.trim());
    if (mm) m.set(mm[1], mm[2]);
  }
  return m;
}

function commitSubject(repo, sha) {
  try { return git(repo, ["log", "-1", "--format=%s", sha]).trim(); } catch { return null; }
}

/** Resolve one old id through the commit map: { sha } or { refuse }. */
export function lookupCommitMap(repo, commitMap, oldId) {
  const hits = [...commitMap.keys()].filter((k) => k.startsWith(oldId));
  if (hits.length === 0) return { refuse: "commit-map: no entry has that prefix" };
  if (hits.length > 1) return { refuse: "commit-map: ambiguous prefix, " + hits.length + " old entries" };
  const sha = commitMap.get(hits[0]);
  try { git(repo, ["rev-parse", "--verify", sha + "^{commit}"]); } catch { return { refuse: "commit-map: mapped sha " + sha.slice(0, 8) + " does not resolve to a commit" }; }
  return { sha };
}

/** Build the plan: [{ oldId, status, reason, source, newId, newSha, subject, record, sites }] */
export function buildPlan(repo, orphanItems, opts = {}) {
  const commitMap = opts.commitMap ?? null;
  const byId = new Map();
  for (const it of orphanItems) {
    if (it.ns !== "sha") continue;
    if (!byId.has(it.id)) byId.set(it.id, []);
    byId.get(it.id).push({ file: it.file, line: it.line });
  }
  const idx = subjectIndex(repo);
  const plan = [];
  for (const [oldId, sites] of byId) {
    const row = { oldId, sites, status: "refused", reason: "", source: null, newId: null, newSha: null, subject: null, record: null };
    plan.push(row);
    const recs = recordFilesFor(repo, oldId);
    if (recs.length !== 1 || fs.statSync(path.join(repo, recs[0])).isDirectory()) {
      row.reason = recs.length === 0 ? "no record file" : recs.length > 1 ? "multiple record files: " + recs.join(", ") : "record is a directory";
      continue;
    }
    row.record = recs[0];
    const text = fs.readFileSync(path.join(repo, row.record), "utf8");
    row.subject = extractRecordedSubject(text, oldId);
    // -- subject source
    let subSha = null, subWhy = "";
    if (!row.subject) subWhy = "record records no commit subject";
    else {
      const cands = idx.get(row.subject) ?? [];
      if (cands.length === 0) subWhy = "unmatched: no landed commit has that exact subject";
      else if (cands.length > 1) subWhy = "ambiguous: " + cands.length + " landed commits share that subject (" + cands.map((c) => c.slice(0, 8)).join(", ") + ")";
      else if (cands[0].slice(0, 8) === oldId) subWhy = "matched commit has the same 8-hex (anchor already resolves?)";
      else if (!crossCheck(repo, oldId, [...new Set(sites.map((s) => s.file))], cands[0]).ok) subWhy = "git log -S cross-check failed: matched commit " + cands[0].slice(0, 8) + " is not at/before the anchor's introducing commit";
      else subSha = cands[0];
    }
    // -- commit-map source
    let mapSha = null, mapWhy = "";
    if (commitMap) {
      const r = lookupCommitMap(repo, commitMap, oldId);
      if (r.sha) {
        const ms = commitSubject(repo, r.sha);
        if (row.subject && ms !== row.subject) mapWhy = "commit-map/subject DISAGREE: record says \"" + row.subject + "\", mapped commit " + r.sha.slice(0, 8) + " is \"" + ms + "\"";
        else mapSha = r.sha;
      } else mapWhy = r.refuse;
    }
    let sha, source;
    if (subSha && mapSha) {
      if (subSha !== mapSha) { row.reason = "sources disagree: subject->" + subSha.slice(0, 8) + " vs commit-map->" + mapSha.slice(0, 8); continue; }
      sha = subSha; source = "subject+commit-map";
    } else if (subSha && !commitMap) { sha = subSha; source = "subject"; }
    else if (subSha) { row.reason = "commit-map did not confirm the subject match (" + mapWhy + ")"; continue; }
    else if (mapSha) { sha = mapSha; source = "commit-map"; }
    else { row.reason = commitMap ? (mapWhy.includes("DISAGREE") ? mapWhy : "subject: " + subWhy + "; " + mapWhy) : subWhy; continue; }
    const newId = sha.slice(0, 8);
    if (newId === oldId) { row.reason = "matched commit has the same 8-hex (anchor already resolves?)"; continue; }
    const clash = recordFilesFor(repo, newId);
    if (clash.length) { row.reason = "target id " + newId + " already has a record: " + clash.join(", "); continue; }
    row.status = "confirmed"; row.newId = newId; row.newSha = sha; row.source = source;
  }
  // two confirmed rows must not target the same new id
  const seen = new Map();
  for (const r of plan) if (r.status === "confirmed") {
    if (seen.has(r.newId)) { for (const x of [r, seen.get(r.newId)]) { x.status = "refused"; x.reason = "two orphan ids map to the same new id " + r.newId; } } else seen.set(r.newId, r);
  }
  return plan;
}

function trackedTextFiles(repo) {
  return git(repo, ["ls-files", "-z"]).split("\0").filter((f) => f && !/\.(png|jpg|jpeg|gif|ico|woff2?|ttf|zip|gz|exe|node)$/i.test(f));
}

/** Apply confirmed rows. Returns { referenceEdits: [{file, from, to}] }. */
export function applyPlan(repo, plan) {
  const confirmed = plan.filter((r) => r.status === "confirmed");
  // 1. every `sha:<old>` token in tracked files (the lint reports only ONE site per id, so a
  //    site-list rewrite would strand the id's other citations once its record moves). Only the
  //    8-hex id changes; the surrounding comment text is untouched.
  const files = trackedTextFiles(repo);
  for (const f of files) {
    const abs = path.join(repo, f);
    let raw; try { raw = fs.readFileSync(abs, "utf8"); } catch { continue; }
    let out = raw;
    for (const r of confirmed) out = out.replace(new RegExp("sha:" + r.oldId + "(?![0-9a-f])", "g"), "sha:" + r.newId);
    if (out !== raw) fs.writeFileSync(abs, out);
  }
  for (const r of confirmed) for (const s of r.sites) {
    const t = fs.readFileSync(path.join(repo, s.file), "utf8");
    if (!t.includes("sha:" + r.newId)) throw new Error(`anchor sha:${r.oldId} not rewritten at ${s.file}:${s.line}`);
  }
  // 2. record rename + H1 + Source line
  const stemEdits = [];
  for (const r of confirmed) {
    const dir = path.posix.dirname(r.record);
    const base = path.posix.basename(r.record);
    const newBase = r.newId + base.slice(r.oldId.length);
    const newRec = dir + "/" + newBase;
    git(repo, ["mv", r.record, newRec]);
    const abs = path.join(repo, newRec);
    let text = fs.readFileSync(abs, "utf8");
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    const note = `(originally cited as \`${r.oldId}\`, a pre-rewrite sha of the same commit that no longer resolves)`;
    const lines = text.split(/\r?\n/);
    lines[0] = lines[0].replace(new RegExp("^(# (?:sha:)?)" + r.oldId), "$1" + r.newId);
    const si = lines.findIndex((l, i) => i < 12 && /^Source:/.test(l));
    if (si >= 0) {
      let l = lines[si].split("`" + r.oldId + "`").join("`" + r.newId + "`");
      l = l.replace(new RegExp("\\b" + r.oldId + "[0-9a-f]*\\b"), r.newId);
      if (!l.includes("originally cited as")) {
        const cut = l.search(/, no board card|\(\"/);
        l = cut > 0 ? l.slice(0, cut).replace(/\s+$/, "") + " " + note + l.slice(cut) : l + " " + note;
      }
      lines[si] = l;
    } else {
      lines.splice(1, 0, "", `Source: commit ${r.newId} ${note}`);
    }
    fs.writeFileSync(abs, lines.join(nl));
    stemEdits.push({ from: base.replace(/\.md$/, ""), to: newBase.replace(/\.md$/, ""), oldRecord: r.record });
  }
  // 3. other references to the old record filename stem (wikilinks / paths)
  const referenceEdits = [];
  for (const f of trackedTextFiles(repo)) {
    const abs = path.join(repo, f);
    if (!fs.existsSync(abs)) continue;
    let t; try { t = fs.readFileSync(abs, "utf8"); } catch { continue; }
    let out = t;
    for (const s of stemEdits) if (out.includes(s.from)) { out = out.split(s.from).join(s.to); referenceEdits.push({ file: f, from: s.from, to: s.to }); }
    if (out !== t) fs.writeFileSync(abs, out);
  }
  return { referenceEdits };
}

export function renderTable(plan) {
  const rows = plan.map((r) => r.status === "confirmed"
    ? `CONFIRMED  ${r.oldId} -> ${r.newId}  [${r.source}]  ${r.record}  sites=${r.sites.length}${r.subject ? `  "${r.subject}"` : ""}`
    : `REFUSED    ${r.oldId}  sites=${r.sites.length}  ${r.reason}${r.subject ? `  "${r.subject}"` : ""}`);
  const c = plan.filter((r) => r.status === "confirmed").length;
  return rows.join("\n") + `\n\n${c} confirmed, ${plan.length - c} refused, ${plan.length} orphan sha ids`;
}

async function main() {
  const args = process.argv.slice(2);
  const ri = args.indexOf("--repo");
  const repo = path.resolve(ri >= 0 ? args[ri + 1] : process.cwd());
  const lint = await import(pathToFileURL(path.join(repo, "packages/daemon/assets/comment-anchor-lint.mjs")).href);
  const report = lint.computeReport(repo);
  const mi = args.indexOf("--commit-map");
  const commitMap = mi >= 0 ? parseCommitMap(fs.readFileSync(args[mi + 1], "utf8")) : null;
  const plan = buildPlan(repo, report.orphanAnchors.items, { commitMap });
  if (args.includes("--json")) console.log(JSON.stringify(plan, null, 2)); else console.log(renderTable(plan));
  if (args.includes("--apply")) {
    const { referenceEdits } = applyPlan(repo, plan);
    console.log(`applied; ${referenceEdits.length} reference edit(s):`);
    for (const e of referenceEdits) console.log(`  ${e.file}: ${e.from} -> ${e.to}`);
  } else console.log("(dry run — pass --apply to write)");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
