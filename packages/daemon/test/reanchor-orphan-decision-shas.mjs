// Test for scripts/reanchor-orphan-decision-shas.mjs: exact-subject mapping, REFUSAL of ambiguous /
// unmatched / subject-less / target-clash cases, and the apply step (anchor rewrite, record git mv,
// H1 + Source update, reference sweep). Builds a throwaway git repo; touches no daemon, no LOOM_HOME.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const mod = await import(pathToFileURL(path.join(here, "../scripts/reanchor-orphan-decision-shas.mjs")).href);

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rnk-"));
const g = (...a) => execFileSync("git", ["--no-pager", ...a], { cwd: repo, encoding: "utf8" }).trim();
const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
const commit = (msg) => { g("add", "-A"); g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", msg); return g("rev-parse", "HEAD"); };
g("init", "-q"); g("config", "core.autocrlf", "false");

// landed commits (the "rewritten" history)
w("a.txt", "1"); const good = commit("fix(daemon): the unique subject");
w("a.txt", "2"); const dupA = commit("fix(daemon): shared subject");
w("a.txt", "3"); commit("fix(daemon): shared subject");
w("a.txt", "4"); const clash = commit("fix(daemon): clash subject");
// target-clash: a record already exists under the new id
w(`docs/decisions/${clash.slice(0, 8)}-existing.md`, "# existing\n");
// anchors + records citing pre-rewrite shas, introduced AFTER the landed commits
const rec = (title, sub) => `# ${title}\n\nSource: commit \`OLD\`, no board card ("${sub}")\n\n## Narrative\n\nbody\n`;
w("src/x.ts", [
  "// @decision sha:aaaaaaa1 — keep unique", "// @decision sha:aaaaaaa2 — keep ambiguous", "// @decision sha:aaaaaaa3 — keep unmatched",
  "// @decision sha:aaaaaaa4 — keep no-subject", "// @decision sha:aaaaaaa5 — keep clash", ""].join("\n"));
// a SECOND site of the unique id that the lint would not report (it lists one site per id)
w("src/y.ts", "// prose cite sha:aaaaaaa1's family\n// @decision sha:aaaaaaa1 — second site\n");
w("docs/decisions/aaaaaaa1-unique.md", rec("aaaaaaa1 — unique", "fix(daemon): the unique subject").replace("OLD", "aaaaaaa1"));
w("docs/decisions/aaaaaaa2-ambiguous.md", rec("aaaaaaa2 — amb", "fix(daemon): shared subject").replace("OLD", "aaaaaaa2"));
w("docs/decisions/aaaaaaa3-unmatched.md", rec("aaaaaaa3 — unm", "fix(daemon): no such commit").replace("OLD", "aaaaaaa3"));
w("docs/decisions/aaaaaaa4-nosubject.md", "# aaaaaaa4 — none\n\n## Narrative\n\nno subject here\n");
w("docs/decisions/aaaaaaa5-clash.md", rec("aaaaaaa5 — clash", "fix(daemon): clash subject").replace("OLD", "aaaaaaa5"));
w("docs/other.md", "see [[aaaaaaa1-unique]] and docs/decisions/aaaaaaa1-unique.md\n");
// commit-map fixtures: records/anchors for ids that only a FIXTURE map can resolve
w("src/z.ts", [1, 2, 3, 4, 5].map((n) => "// @decision sha:bbbbbbb" + n + " — keep map " + n).join("\n") + "\n");
const bare = (id) => `# ${id} — x\n\n## Narrative\n\nno subject\n`;
w("docs/decisions/bbbbbbb1-map-unique.md", bare("bbbbbbb1"));
w("docs/decisions/bbbbbbb2-map-ambiguous.md", bare("bbbbbbb2"));
w("docs/decisions/bbbbbbb3-map-missing.md", bare("bbbbbbb3"));
w("docs/decisions/bbbbbbb4-map-disagree.md", rec("bbbbbbb4 — md", "fix(daemon): recorded subject").replace("OLD", "bbbbbbb4"));
w("docs/decisions/bbbbbbb5-map-bad-target.md", bare("bbbbbbb5"));
commit("docs: anchors");
w("a.txt", "5"); const mapTarget = commit("fix(daemon): map target subject");

const orphans = [1, 2, 3, 4, 5].map((n) => ({ id: "aaaaaaa" + n, ns: "sha", file: "src/x.ts", line: n }));
const plan = mod.buildPlan(repo, orphans);
const by = Object.fromEntries(plan.map((r) => [r.oldId, r]));

assert.equal(by.aaaaaaa1.status, "confirmed"); assert.equal(by.aaaaaaa1.newSha, good);
assert.match(by.aaaaaaa2.reason, /^ambiguous: 2 /); assert.notEqual(dupA, undefined);
assert.match(by.aaaaaaa3.reason, /^unmatched/);
assert.match(by.aaaaaaa4.reason, /no commit subject/);
assert.match(by.aaaaaaa5.reason, /already has a record/);
assert.equal(plan.filter((r) => r.status === "confirmed").length, 1, "only the unambiguous, matched, non-clashing row is confirmed");

// subject extraction unit cases (negative controls: no subject => null, non-conventional => null)
assert.equal(mod.extractRecordedSubject("as of commit `bbbbbbbb12` (\"feat(x): y z\", 2026)", "bbbbbbbb"), "feat(x): y z");
assert.equal(mod.extractRecordedSubject("resolves as a commit (`bbbbbbbb1234`, `fix(pty): a b`, 2026-07-29), not a card", "bbbbbbbb"), "fix(pty): a b");
assert.equal(mod.extractRecordedSubject("Source: commit `bbbbbbbb`, no board card.", "bbbbbbbb"), null);
assert.equal(mod.extractRecordedSubject("commit `bbbbbbbb` (\"not conventional\")", "bbbbbbbb"), null);

// commit-map source (fixture map only; no real path or sha from any real repo)
const pad = (s) => (s + "0".repeat(40)).slice(0, 40);
const mapText = ["old new",
  pad("bbbbbbb1") + " " + mapTarget,
  pad("bbbbbbb20") + " " + good, pad("bbbbbbb21") + " " + good,
  pad("bbbbbbb4") + " " + mapTarget,
  pad("bbbbbbb5") + " " + "f".repeat(40),
  pad("aaaaaaa1") + " " + dupA, ""].join("\n");
const cmap = mod.parseCommitMap(mapText);
assert.equal(cmap.size, 6);
const mitems = [1, 2, 3, 4, 5].map((n) => ({ id: "bbbbbbb" + n, ns: "sha", file: "src/z.ts", line: n }));
const mplan = Object.fromEntries(mod.buildPlan(repo, mitems, { commitMap: cmap }).map((r) => [r.oldId, r]));
assert.equal(mplan.bbbbbbb1.status, "confirmed"); assert.equal(mplan.bbbbbbb1.source, "commit-map"); assert.equal(mplan.bbbbbbb1.newSha, mapTarget);
assert.match(mplan.bbbbbbb2.reason, /ambiguous prefix, 2 old entries/);
assert.match(mplan.bbbbbbb3.reason, /no entry has that prefix/);
assert.match(mplan.bbbbbbb4.reason, /DISAGREE/); assert.equal(mplan.bbbbbbb4.status, "refused");
assert.match(mplan.bbbbbbb5.reason, /does not resolve to a commit/);
// without a map the same ids are refused (the map is an ADDITIONAL source, not implied)
assert.equal(mod.buildPlan(repo, mitems).filter((r) => r.status === "confirmed").length, 0);
// a subject match is confirmed ONLY if the map agrees; a map pointing elsewhere refuses it
const both = Object.fromEntries(mod.buildPlan(repo, orphans, { commitMap: cmap }).map((r) => [r.oldId, r]));
assert.equal(both.aaaaaaa1.status, "refused"); assert.match(both.aaaaaaa1.reason, /commit-map did not confirm/);
const agree = mod.parseCommitMap(mapText.replace(pad("aaaaaaa1") + " " + dupA, pad("aaaaaaa1") + " " + good));
const both2 = Object.fromEntries(mod.buildPlan(repo, orphans, { commitMap: agree }).map((r) => [r.oldId, r]));
assert.equal(both2.aaaaaaa1.status, "confirmed"); assert.equal(both2.aaaaaaa1.source, "subject+commit-map");
assert.equal(by.aaaaaaa1.source, "subject", "no map => the subject source alone decides");

// apply
const before = fs.readFileSync(path.join(repo, "src/x.ts"), "utf8");
const { referenceEdits } = mod.applyPlan(repo, plan);
const after = fs.readFileSync(path.join(repo, "src/x.ts"), "utf8");
const n8 = good.slice(0, 8);
assert.equal(after, before.replace("sha:aaaaaaa1", "sha:" + n8), "only the id after sha: changed; comment text untouched");
const newRec = `docs/decisions/${n8}-unique.md`;
assert.equal(fs.readFileSync(path.join(repo, "src/y.ts"), "utf8"), `// prose cite sha:${n8}'s family\n// @decision sha:${n8} — second site\n`, "unreported second site is rewritten too");
assert.ok(fs.existsSync(path.join(repo, newRec)));
assert.ok(!fs.existsSync(path.join(repo, "docs/decisions/aaaaaaa1-unique.md")));
const t = fs.readFileSync(path.join(repo, newRec), "utf8");
assert.ok(t.startsWith(`# ${n8} — unique`));
assert.match(t, new RegExp(`Source: commit \`${n8}\` \\(originally cited as \`aaaaaaa1\`, a pre-rewrite sha[^)]*\\), no board card`));
assert.equal(fs.readFileSync(path.join(repo, "docs/other.md"), "utf8"), `see [[${n8}-unique]] and docs/decisions/${n8}-unique.md\n`);
assert.ok(referenceEdits.some((e) => e.file === "docs/other.md"));
// refused rows left byte-identical
assert.ok(fs.existsSync(path.join(repo, "docs/decisions/aaaaaaa2-ambiguous.md")));
assert.match(after, /sha:aaaaaaa2/);
console.log("reanchor-orphan-decision-shas: ok");
fs.rmSync(repo, { recursive: true, force: true });
