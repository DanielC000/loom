// Usage: node judge/ci/check-public.mjs <dir>
//        node judge/ci/check-public.mjs --tree <dir> [--root <repo root>]
// Fail-closed gate before logs go public (artifact upload) or into the repo (collect.mjs): every file must be .txt/.json, nothing may carry a scrub refusal or
// warning line, no ssh known-hosts warning, no JUDGE_SCRUB_EXTRA_HOSTS address, no JUDGE_SCRUB_BARE_NAMES user name as a word, no line of the PRIVACY_DENYLIST env (newline separated, case-insensitive; a repo secret, never written in the workflow) may appear in any file.
// --tree: every file on disk (any extension) under <dir>, a checkout's committed files and anything not yet committed alike, checked for the JUDGE_SCRUB_BARE_NAMES names only; a file listed in privacy-allowances.json (an exact
// repo-relative path, rule `bare-name`, a reason, never a value) may name one, and a listed file that no longer does is itself a problem.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_HOSTS_WARNING, extraBareNames, extraHosts, hostRegex, mangledBareNames, mangledExtraHosts, nameRegex } from "../lib/scrub.mjs";

const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
// a marker counts only at the start of a line, where gated-run and scrub-log write it: the preflight's scrub selftest PASS lines name both words mid-line
const BAD_MARKER = /^SCRUB-(REFUSED|WARNING)/m;
export const ALLOWANCES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "privacy-allowances.json");

/** The bytes as text in every encoding a log can carry them in, lower-cased: raw, NUL-stripped, UTF-16LE at offset 0 and 1. */
const viewsOf = (bytes) => [bytes.toString("utf8"), bytes.filter((b) => b !== 0).toString("utf8"), bytes.toString("utf16le"), bytes.subarray(1).toString("utf16le")].map((v) => v.toLowerCase());

export function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? filesUnder(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}

/** The reasons `dir` may not be published; empty means clean. The denylist and the hosts are never echoed, only the denylist line number. */
export function publicProblems(dir, denylist = process.env.PRIVACY_DENYLIST ?? "", hosts = extraHosts(), names = extraBareNames()) {
  const deny = denylist.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hostRe = hostRegex(hosts);
  const nameRe = nameRegex(names);
  const files = filesUnder(dir);
  const problems = [];
  if (!files.length) problems.push("no files");
  let total = 0;
  for (const f of files) {
    const rel = path.relative(dir, f);
    if (!/\.(txt|json)$/.test(f)) problems.push(`${rel}: only .txt and .json files may be published`);
    const bytes = fs.readFileSync(f);
    total += bytes.length;
    const raw = bytes.toString("utf8");
    const marker = BAD_MARKER.exec(raw);
    if (marker) problems.push(`${rel}: carries a ${marker[0]} line`);
    const views = viewsOf(bytes);
    if (views.some((v) => KNOWN_HOSTS_WARNING.test(v))) problems.push(`${rel}: carries ssh's known-hosts warning (a run without -o LogLevel=ERROR)`);
    if (hostRe && views.some((v) => hostRe.test(v))) problems.push(`${rel}: names a JUDGE_SCRUB_EXTRA_HOSTS host`);
    if (nameRe && views.some((v) => nameRe.test(v))) problems.push(`${rel}: names a JUDGE_SCRUB_BARE_NAMES user`);
    deny.forEach((d, i) => { if (views.some((v) => v.includes(d))) problems.push(`${rel}: matches denylist entry #${i + 1}`); });
  }
  if (total > MAX_TOTAL_BYTES) problems.push(`${total} bytes exceed ${MAX_TOTAL_BYTES}`);
  return problems;
}

/** The allowance entries of `file`, or throws a message naming what is wrong (never a value): a path, the rule `bare-name` and a reason are required of each. */
export function loadAllowances(file = ALLOWANCES_FILE) {
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  const bad = (a) => typeof a?.path !== "string" || !a.path || /[*?\\]|^\/|\.\./.test(a.path) || a.rule !== "bare-name" || typeof a.reason !== "string" || !a.reason.trim();
  if (!Array.isArray(list) || list.some(bad)) throw new Error(`${path.basename(file)}: every entry needs an exact repo-relative path, the rule "bare-name" and a reason`);
  return list;
}

/** Committed files under `dir` (relative to `root`) that name one of `names` as a word, minus the allowed paths; an allowed path under `dir` that does not is stale. */
export function treeProblems(root, dir, names, allowances = loadAllowances()) {
  const nameRe = nameRegex(names);
  const base = path.relative(root, path.resolve(root, dir)).split(path.sep).join("/");
  const under = (rel) => rel === base || rel.startsWith(`${base}/`);
  const allowed = new Set(allowances.map((a) => a.path));
  const used = new Set();
  const problems = [];
  for (const f of filesUnder(path.resolve(root, dir))) {
    const rel = path.relative(root, f).split(path.sep).join("/");
    if (!viewsOf(fs.readFileSync(f)).some((v) => nameRe.test(v))) continue;
    if (allowed.has(rel)) used.add(rel);
    else problems.push(`${rel}: names a JUDGE_SCRUB_BARE_NAMES user`);
  }
  for (const a of allowances) if (under(a.path) && !used.has(a.path)) problems.push(`${a.path}: allowance is stale (the file no longer names a JUDGE_SCRUB_BARE_NAMES user, or is gone); remove the entry`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const tree = args[0] === "--tree";
  const rootAt = args.indexOf("--root");
  const root = rootAt < 0 ? process.cwd() : args[rootAt + 1];
  const dir = tree ? args[1] : args[0];
  if (!dir || (tree ? args.length !== (rootAt < 0 ? 2 : 4) || (rootAt >= 0 && (rootAt !== 2 || !root)) : args.length !== 1)) { console.error("usage: check-public.mjs <dir> | --tree <dir> [--root <repo root>]"); process.exit(2); }
  const mangled = mangledExtraHosts() ?? mangledBareNames();
  if (mangled) { console.error(`check-public: ${mangled}`); process.exit(2); }
  if (tree && !extraBareNames().length) { console.error("check-public: --tree checks for JUDGE_SCRUB_BARE_NAMES, which is empty"); process.exit(2); }
  let problems;
  try { problems = tree ? treeProblems(root, dir, extraBareNames()) : publicProblems(dir); } catch (e) { console.error(`check-public: ${e.message}`); process.exit(2); }
  for (const p of problems) console.error(`check-public: ${p}`);
  process.exit(problems.length ? 1 : 0);
}
