import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card c8681b1f — a relocated CLAUDE_CONFIG_DIR's transcript deny rules were spliced from the RAW spelling
// only, so a junction (win32) / symlink (POSIX) alias of that dir, or of its `projects` child, was a way
// to read transcripts past the deny. The realpath rule is now emitted BESIDE the raw one (record a92a0913).
// Real filesystem aliases: a junction on win32, a directory symlink elsewhere (same code, platform switch).
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("tra-");
requireHermeticEnv();

const { transcriptRootReadDenyRules, otherProjectTranscriptDenyRules, encodeProjectDir, TRANSCRIPT_ROOT_READ_DENY_RULE } = await import("../dist/pty/claude-transcript.js");
const { claudeAbsoluteRules } = await import("../dist/pty/permission-rules.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const linkType = process.platform === "win32" ? "junction" : "dir";
const fwd = (p) => p.replace(/\\/g, "/");

const base = mkdtempManaged("tra-");
const realCfg = path.join(base, "real-cfg");
fs.mkdirSync(path.join(realCfg, "projects"), { recursive: true });
const realCfgResolved = fs.realpathSync.native(realCfg);
const realProjects = fwd(path.join(realCfgResolved, "projects"));
const ID = "11111111-1111-1111-1111-111111111111";

// A) CLAUDE_CONFIG_DIR itself is an alias of the real dir.
const cfgAlias = path.join(base, "cfg-alias");
fs.symlinkSync(realCfg, cfgAlias, linkType);
process.env.CLAUDE_CONFIG_DIR = cfgAlias;
{
  const rules = transcriptRootReadDenyRules();
  const rawRules = claudeAbsoluteRules("Read", path.join(cfgAlias, "projects"), "/**");
  const realRules = claudeAbsoluteRules("Read", realProjects, "/**");
  check("[A] root rules keep the RAW alias rules", rawRules.every((r) => rules.includes(r)));
  check("[A] root rules ALSO deny the realpath of the alias", realRules.every((r) => rules.includes(r)));
  const other = otherProjectTranscriptDenyRules(ID, "/repos/other");
  const wantOther = [
    ...claudeAbsoluteRules("Read", realProjects, `/*-${ID}-*/**`),
    ...claudeAbsoluteRules("Read", realProjects, `/${encodeProjectDir("/repos/other")}/**`),
  ];
  check("[A] per-other-project rules ALSO deny the realpath of the alias", wantOther.every((r) => other.includes(r)));
  const rawOther = [
    ...claudeAbsoluteRules("Read", path.join(cfgAlias, "projects"), `/*-${ID}-*/**`),
    ...claudeAbsoluteRules("Read", path.join(cfgAlias, "projects"), `/${encodeProjectDir("/repos/other")}/**`),
  ];
  check("[A] per-other-project rules keep their RAW alias rules", rawOther.every((r) => other.includes(r)));
  check("[A] no duplicate entries in either builder", new Set(other).size === other.length && new Set(rules).size === rules.length);
}

// B) CLAUDE_CONFIG_DIR is the real dir but its `projects` child is the alias.
const realElsewhere = path.join(base, "real-projects-target");
fs.mkdirSync(realElsewhere, { recursive: true });
const cfgB = path.join(base, "cfg-b");
fs.mkdirSync(cfgB, { recursive: true });
fs.symlinkSync(realElsewhere, path.join(cfgB, "projects"), linkType);
process.env.CLAUDE_CONFIG_DIR = cfgB;
{
  const rules = transcriptRootReadDenyRules();
  const want = claudeAbsoluteRules("Read", fwd(fs.realpathSync.native(realElsewhere)), "/**");
  check("[B] a junction/symlink planted at `projects` is denied by its realpath too", want.every((r) => rules.includes(r)));
}

// C) CONTROL: a non-aliased dir emits only the raw rules (no duplicate, no extra rule).
process.env.CLAUDE_CONFIG_DIR = realCfgResolved;
{
  const rules = transcriptRootReadDenyRules();
  const raw = claudeAbsoluteRules("Read", path.join(realCfgResolved, "projects"), "/**");
  check("[C] un-aliased: EXACTLY the home-relative rule + the raw absolute rules, nothing else",
    JSON.stringify(rules) === JSON.stringify([TRANSCRIPT_ROOT_READ_DENY_RULE, ...raw]));
  check("[C] un-aliased: no duplicate entries", new Set(rules).size === rules.length);
  const other = otherProjectTranscriptDenyRules(ID, "/repos/other");
  const rawOther = [
    ...claudeAbsoluteRules("Read", path.join(realCfgResolved, "projects"), `/*-${ID}-*/**`),
    ...claudeAbsoluteRules("Read", path.join(realCfgResolved, "projects"), `/${encodeProjectDir("/repos/other")}/**`),
  ];
  check("[C] un-aliased: per-other-project rules are EXACTLY the two home-relative + the raw absolute rules",
    other.length === 2 + rawOther.length && rawOther.every((r) => other.includes(r)) && new Set(other).size === other.length);
}

// F) CLAUDE_CONFIG_DIR is a link to a real dir whose `projects` child does NOT exist yet: realpath of
// `projects` fails, so the deepest existing ancestor (the config dir) must supply the realpath rule.
{
  const realF = path.join(base, "real-f");
  fs.mkdirSync(realF, { recursive: true });
  const cfgF = path.join(base, "cfg-f");
  fs.symlinkSync(realF, cfgF, linkType);
  process.env.CLAUDE_CONFIG_DIR = cfgF;
  const want = claudeAbsoluteRules("Read", fwd(path.join(fs.realpathSync.native(realF), "projects")), "/**");
  const rules = transcriptRootReadDenyRules();
  check("[F] missing `projects` under a linked config dir: the realpath rule is still emitted", want.every((r) => rules.includes(r)));
  const other = otherProjectTranscriptDenyRules(ID, "/repos/other");
  const wantOther = claudeAbsoluteRules("Read", fwd(path.join(fs.realpathSync.native(realF), "projects")), `/*-${ID}-*/**`);
  check("[F] ...and for the per-other-project rules", wantOther.every((r) => other.includes(r)));
  check("[F] no duplicate entries", new Set(rules).size === rules.length && new Set(other).size === other.length);
}

// G) win32 case variant of a real dir: NO separate rule (comparisonKey case-folds, so the raw-case rule wins).
// Pins the CURRENT documented behaviour (record a92a0913 residual); not a claim that it is what the CLI wants.
if (process.platform === "win32") {
  const variant = realCfgResolved.replace(/[a-z]/g, (c) => c.toUpperCase());
  process.env.CLAUDE_CONFIG_DIR = variant;
  const rules = transcriptRootReadDenyRules();
  const raw = claudeAbsoluteRules("Read", path.join(variant, "projects"), "/**");
  check("[G] case variant (win32): only the raw-case rules, no separate real-case rule",
    JSON.stringify(rules) === JSON.stringify([TRANSCRIPT_ROOT_READ_DENY_RULE, ...raw]));
}

// D) CONTROL: CLAUDE_CONFIG_DIR unset stays exactly the one home-relative rule.
delete process.env.CLAUDE_CONFIG_DIR;
check("[D] unset: exactly the one home-relative rule", transcriptRootReadDenyRules().length === 1);

// E) a glob metacharacter that appears ONLY in the realpath (alias is clean) is refused.
{
  const bracketTarget = path.join(base, "t[a]rget");
  fs.mkdirSync(path.join(bracketTarget, "projects"), { recursive: true });
  const cleanAlias = path.join(base, "clean-alias");
  fs.symlinkSync(bracketTarget, cleanAlias, linkType);
  process.env.CLAUDE_CONFIG_DIR = cleanAlias;
  let msg = "";
  try { transcriptRootReadDenyRules(); } catch (e) { msg = String(e && e.message); }
  check("[E] a clean alias of a bracketed real dir is REFUSED (assert runs on the unfolded realpath)", msg.includes("CLAUDE_CONFIG_DIR") && msg.includes("'['"));
  delete process.env.CLAUDE_CONFIG_DIR;
}

process.exit(failures === 0 ? 0 : 1);
