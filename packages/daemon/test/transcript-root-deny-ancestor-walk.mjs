import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 0234efb8 — a relocated CLAUDE_CONFIG_DIR whose config dir does NOT exist yet, under an ANCESTOR that is a
// link (macOS /tmp -> /private/tmp, a junctioned profile on Windows), used to get raw-only transcript deny rules
// for the life of the first session: both realpaths failed and fell back to the raw spelling. The rules are now
// built from a deepest-existing-ancestor walk (`realpathDeepestExisting`, record a92a0913).
//  [U] pure string shapes via an injected realpath (host-agnostic); [R] the REAL fs.realpathSync.native path on a
//  real junction (win32) / dir symlink (POSIX); [N] the narrowing guard — the old rule set (a pinned copy of the
//  pre-card logic, never the new code) is a SUBSET of the new one for every fixture; [G] glob-unsafe ancestor
//  refusal and the LOOM_ALLOW_UNSAFE_DENY_ROOTS opt-out.
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("taw-");
requireHermeticEnv();

const { transcriptRootReadDenyRules, otherProjectTranscriptDenyRules, encodeProjectDir, TRANSCRIPT_ROOT_READ_DENY_RULE } = await import("../dist/pty/claude-transcript.js");
const { claudeAbsoluteRules, ALLOW_UNSAFE_DENY_ROOTS_ENV } = await import("../dist/pty/permission-rules.js");
const { realpathDeepestExisting } = await import("../dist/projects/repos.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const linkType = process.platform === "win32" ? "junction" : "dir";
const fwd = (p) => p.replace(/\\/g, "/");
const R = (p) => path.resolve(p);
const ID = "22222222-2222-2222-2222-222222222222";

// ---- [U] injected-realpath string shapes (never the only proof of a claimed shape; see [R]) ----
{
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const fake = (links) => (q) => {
    if (Object.prototype.hasOwnProperty.call(links, q)) return links[q];
    throw enoent();
  };
  const tmp = R("/tmp");
  const privTmp = R("/private/tmp");
  const rp = fake({ [tmp]: privTmp, [privTmp]: privTmp, [R("/")]: R("/") });
  check("[U] macOS shape: /tmp/cfg/projects (cfg missing) -> /private/tmp/cfg/projects",
    realpathDeepestExisting("/tmp/cfg/projects", rp) === path.join(privTmp, "cfg", "projects"));
  check("[U] multi-level missing tail is re-joined lexically",
    realpathDeepestExisting("/tmp/a/b/c", rp) === path.join(privTmp, "a", "b", "c"));
  check("[U] fully existing path resolves with no tail", realpathDeepestExisting("/tmp", rp) === privTmp);
  check("[U] trailing-dot name stays literal in the tail (stated residual, unchanged)",
    realpathDeepestExisting("/tmp/cfg./projects", rp) === path.join(privTmp, "cfg.", "projects"));
  const cwdReal = R("/real-cwd");
  const rpRel = fake({ [R(".")]: cwdReal });
  check("[U] relative dir is absolutized then walked", realpathDeepestExisting("rel/x", rpRel) === path.join(cwdReal, "rel", "x"));
  check("[U] nothing resolvable (not even the root) -> path.resolve(p), the old fallback",
    realpathDeepestExisting("/zz/qq", fake({})) === R("/zz/qq"));
}

// ---- [R] REAL filesystem: a link at an ANCESTOR above a config dir that does not exist yet ----
const base = mkdtempManaged("taw-");
const realParent = path.join(base, "real-parent");
fs.mkdirSync(realParent, { recursive: true });
const realParentResolved = fs.realpathSync.native(realParent);
const linkParent = path.join(base, "link-parent");
fs.symlinkSync(realParent, linkParent, linkType);

const rulesFor = (realProjects, suffix) => claudeAbsoluteRules("Read", fwd(realProjects), suffix);
{
  const cfg = path.join(linkParent, "cfg"); // `cfg` (and `projects`) do not exist
  check("[R] precondition: cfg really does not exist", !fs.existsSync(cfg));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const want = rulesFor(path.join(realParentResolved, "cfg", "projects"), "/**");
  const rules = transcriptRootReadDenyRules();
  check("[R] missing cfg under a linked ANCESTOR: the real-ancestor rule is emitted", want.every((r) => rules.includes(r)));
  check("[R] ...and the raw spelling is still emitted", claudeAbsoluteRules("Read", path.join(cfg, "projects"), "/**").every((r) => rules.includes(r)));
  const other = otherProjectTranscriptDenyRules(ID, "/repos/other");
  const wantOther = [
    ...rulesFor(path.join(realParentResolved, "cfg", "projects"), `/*-${ID}-*/**`),
    ...rulesFor(path.join(realParentResolved, "cfg", "projects"), `/${encodeProjectDir("/repos/other")}/**`),
  ];
  check("[R] per-other-project rules too", wantOther.every((r) => other.includes(r)));
  check("[R] no duplicates", new Set(rules).size === rules.length && new Set(other).size === other.length);

  process.env.CLAUDE_CONFIG_DIR = path.join(linkParent, "a", "b", "cfg");
  const deep = transcriptRootReadDenyRules();
  check("[R] a multi-level missing tail under a linked ancestor is folded too",
    rulesFor(path.join(realParentResolved, "a", "b", "cfg", "projects"), "/**").every((r) => deep.includes(r)));
}

// ---- [N] narrowing guard: the OLD rule set is a subset of the NEW one, old computed from a PINNED copy ----
const tryReal = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const oldRules = (cfg) => {
  const root = path.join(cfg, "projects");
  const bases = [root, fwd(tryReal(root)), fwd(path.join(tryReal(cfg), "projects"))];
  return [TRANSCRIPT_ROOT_READ_DENY_RULE, ...bases.flatMap((b) => claudeAbsoluteRules("Read", b, "/**"))];
};
{
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
  const fixtures = {};
  // link planted AT `projects` (the case a single full walk would narrow): cfg real, projects -> target
  const target = mk(path.join(base, "n-target"));
  const cfgAtProjects = mk(path.join(base, "n-cfg-at-projects"));
  fs.symlinkSync(target, path.join(cfgAtProjects, "projects"), linkType);
  fixtures.linkAtProjects = cfgAtProjects;
  // cfg itself aliased, projects present / missing
  const realA = mk(path.join(base, "n-real-a")); mk(path.join(realA, "projects"));
  fs.symlinkSync(realA, path.join(base, "n-alias-a"), linkType);
  fixtures.aliasWithProjects = path.join(base, "n-alias-a");
  const realB = mk(path.join(base, "n-real-b"));
  fs.symlinkSync(realB, path.join(base, "n-alias-b"), linkType);
  fixtures.aliasMissingProjects = path.join(base, "n-alias-b");
  fixtures.plainReal = mk(path.join(base, "n-plain"));
  fixtures.plainMissing = path.join(base, "n-missing", "cfg");
  fixtures.linkedAncestorMissing = path.join(linkParent, "n-cfg");
  // link at projects UNDER a linked ancestor (both shapes at once)
  mk(path.join(realParent, "n-both")); fs.symlinkSync(target, path.join(realParent, "n-both", "projects"), linkType);
  fixtures.linkAtProjectsUnderLinkedAncestor = path.join(linkParent, "n-both");
  // POSIX realpath(3) resolves `..` PHYSICALLY after a symlink; a lexical fold would land on `<base>/n-dd/cfg`
  // (absent) instead of the physical `<base>/n-deep/cfg` (present). Passes trivially on win32 (lexical `..`).
  mk(path.join(base, "n-deep", "dir")); mk(path.join(base, "n-deep", "cfg", "projects")); mk(path.join(base, "n-dd"));
  fs.symlinkSync(path.join(base, "n-deep", "dir"), path.join(base, "n-dd", "link"), linkType);
  // string concat, NOT path.join: join would fold the `..` lexically and the daemon would never see it
  fixtures.dotdotAfterLink = `${path.join(base, "n-dd", "link")}${path.sep}..${path.sep}cfg`;
  check("[N] dotdotAfterLink precondition: the env value still carries a literal `..`", fixtures.dotdotAfterLink.includes(`${path.sep}..${path.sep}`));
  // cheap shapes: a dangling middle link, and (POSIX only — a junction loop can't be built) a link loop.
  try { fs.symlinkSync(path.join(base, "n-nowhere"), path.join(base, "n-dangling"), linkType); fixtures.danglingMiddleLink = path.join(base, "n-dangling", "cfg"); } catch { /* not creatable here */ }
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(base, "n-loop-b"), path.join(base, "n-loop-a"), "dir");
    fs.symlinkSync(path.join(base, "n-loop-a"), path.join(base, "n-loop-b"), "dir");
    fixtures.linkLoop = path.join(base, "n-loop-a", "cfg");
  }
  for (const [name, cfg] of Object.entries(fixtures)) {
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const now = transcriptRootReadDenyRules();
    const old = oldRules(cfg);
    const missing = old.filter((r) => !now.includes(r));
    check(`[N] ${name}: old ⊆ new${missing.length ? " MISSING " + JSON.stringify(missing) : ""}`, missing.length === 0);
  }
  if (process.platform !== "win32") {
    process.env.CLAUDE_CONFIG_DIR = fixtures.dotdotAfterLink;
    const phys = claudeAbsoluteRules("Read", fwd(path.join(fs.realpathSync.native(path.join(base, "n-deep", "cfg")), "projects")), "/**");
    check("[N] dotdotAfterLink (POSIX): the PHYSICAL `..` sibling's rules are emitted, and the old logic does produce them",
      phys.every((r) => oldRules(fixtures.dotdotAfterLink).includes(r)) && phys.every((r) => transcriptRootReadDenyRules().includes(r)));
  }
  // control: the guard CAN fail — a deliberately narrowed set (target only, no link-name spelling) is detected.
  const both = fixtures.linkAtProjectsUnderLinkedAncestor;
  process.env.CLAUDE_CONFIG_DIR = both;
  const narrowed = [TRANSCRIPT_ROOT_READ_DENY_RULE, ...claudeAbsoluteRules("Read", path.join(both, "projects"), "/**"), ...claudeAbsoluteRules("Read", fwd(tryReal(target)), "/**")];
  check("[N] control: a single full walk (target only, no link-NAME spelling under the real cfg) WOULD be narrower — the guard can fail",
    oldRules(both).some((r) => !narrowed.includes(r)));
  check("[N] ...and the real builder is not narrowed on that fixture", oldRules(both).every((r) => transcriptRootReadDenyRules().includes(r)));
}

// ---- [G] glob-unsafe real ancestor: refused; the existing opt-out governs it identically ----
{
  const bracketReal = path.join(base, "real[x]");
  fs.mkdirSync(bracketReal, { recursive: true });
  const cleanLink = path.join(base, "clean-link");
  fs.symlinkSync(bracketReal, cleanLink, linkType);
  process.env.CLAUDE_CONFIG_DIR = path.join(cleanLink, "cfg"); // cfg missing; the raw spelling is clean
  delete process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV];
  let msg = "";
  try { transcriptRootReadDenyRules(); } catch (e) { msg = String(e && e.message); }
  check("[G] opt-out OFF: a clean linked ancestor of a bracketed real dir is REFUSED", msg.includes("CLAUDE_CONFIG_DIR") && msg.includes("'['"));
  let msg2 = "";
  try { otherProjectTranscriptDenyRules(ID, "/repos/other"); } catch (e) { msg2 = String(e && e.message); }
  check("[G] opt-out OFF: per-other-project builder refuses too", msg2.includes("CLAUDE_CONFIG_DIR"));
  process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV] = "1";
  const origWarn = console.warn; console.warn = () => {};
  let rules = []; let threw = false;
  try { rules = transcriptRootReadDenyRules(); } catch { threw = true; }
  console.warn = origWarn;
  check("[G] opt-out ON: does not throw and still emits the real-ancestor rule", !threw &&
    claudeAbsoluteRules("Read", fwd(path.join(fs.realpathSync.native(bracketReal), "cfg", "projects")), "/**").every((r) => rules.includes(r)));
  delete process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV];
}

// ---- [T] card 66b0f2b6: win32-only dot/space-stripped HEDGE (engine behaviour UNMEASURED; Node keeps `cfg.` literally) ----
{
  const { win32StrippedSpelling } = await import("../dist/pty/claude-transcript.js");
  // pure helper through the platform seam (host-agnostic)
  check("[T] seam win32: trailing dot stripped per segment", win32StrippedSpelling("C:\\x\\cfg.\\sub.\\projects", "win32") === "C:\\x\\cfg\\sub\\projects");
  check("[T] seam win32: trailing spaces + dots stripped", win32StrippedSpelling("C:\\x\\cfg . \\p", "win32") === "C:\\x\\cfg\\p");
  check("[T] seam win32: UNC root kept", win32StrippedSpelling("\\\\srv\\share\\cfg.\\p", "win32") === "\\\\srv\\share\\cfg\\p");
  check("[T] seam win32: all-dots segment is never emptied", win32StrippedSpelling("C:\\x\\...\\p", "win32") === "C:\\x\\...\\p");
  check("[T] seam POSIX: a trailing dot is a real distinct name, NOT stripped", win32StrippedSpelling("/x/cfg./sub /p", "linux") === "/x/cfg./sub /p");
  check("[T] seam darwin: not stripped", win32StrippedSpelling("/x/cfg.", "darwin") === "/x/cfg.");

  const stripped = (cfgDir) => claudeAbsoluteRules("Read", fwd(path.join(cfgDir, "projects")), "/**");
  const t1 = path.join(base, "t-missing");
  // (a) missing `cfg.`: dotted rule always; the stripped `cfg` rule only on win32 (host-driven check of the real builder)
  process.env.CLAUDE_CONFIG_DIR = path.join(t1, "cfg.");
  let rules = transcriptRootReadDenyRules();
  check("[T] missing cfg.: the dotted spelling's rule is still emitted", claudeAbsoluteRules("Read", path.join(t1, "cfg.", "projects"), "/**").every((r) => rules.includes(r)));
  check(`[T] missing cfg.: stripped \`cfg\` rule ${process.platform === "win32" ? "EMITTED (win32)" : "NOT emitted (POSIX: distinct name)"}`,
    stripped(path.join(t1, "cfg")).every((r) => rules.includes(r)) === (process.platform === "win32"));
  const other = otherProjectTranscriptDenyRules(ID, "/repos/other");
  check("[T] per-other-project builder gets the same hedge on win32 only",
    claudeAbsoluteRules("Read", fwd(path.join(t1, "cfg", "projects")), `/*-${ID}-*/**`).every((r) => other.includes(r)) === (process.platform === "win32"));
  check("[T] (regression pin) no duplicates", new Set(rules).size === rules.length);
  // (b) multi-segment missing tail
  process.env.CLAUDE_CONFIG_DIR = path.join(t1, "cfg.", "sub");
  rules = transcriptRootReadDenyRules();
  check("[T] cfg.\\sub: stripped tail rule only on win32", stripped(path.join(t1, "cfg", "sub")).every((r) => rules.includes(r)) === (process.platform === "win32"));
  // (c) trailing spaces: refused without the opt-out (every platform); with it, the stripped rule on win32
  process.env.CLAUDE_CONFIG_DIR = path.join(t1, "cfgsp  ");
  delete process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV];
  let msg = "";
  try { transcriptRootReadDenyRules(); } catch (e) { msg = String(e && e.message); }
  check("[T] trailing spaces, opt-out OFF: still REFUSED (raw spelling asserted first)", msg.includes("ending with a space"));
  process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV] = "1";
  const ow = console.warn; console.warn = () => {};
  const ol = console.log; console.log = () => {};
  try { rules = transcriptRootReadDenyRules(); } finally { console.warn = ow; console.log = ol; }
  delete process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV];
  check("[T] trailing spaces, opt-out ON: raw rule kept; stripped rule on win32 only",
    claudeAbsoluteRules("Read", path.join(t1, "cfgsp  ", "projects"), "/**").every((r) => rules.includes(r)) &&
    stripped(path.join(t1, "cfgsp")).every((r) => rules.includes(r)) === (process.platform === "win32"));
  // (e) a Node-created LITERAL `cfg.` dir (exists) keeps its dotted rule
  const lit = path.join(t1, "lit.");
  fs.mkdirSync(path.join(lit, "projects"), { recursive: true });
  check("[T] precondition: Node created the dotted name literally", fs.readdirSync(t1).includes("lit."));
  process.env.CLAUDE_CONFIG_DIR = lit;
  rules = transcriptRootReadDenyRules();
  check("[T] (regression pin) existing Node-created `lit.`: its dotted rule is still emitted", claudeAbsoluteRules("Read", path.join(lit, "projects"), "/**").every((r) => rules.includes(r)));
  // un-stripped shapes stay byte-identical (no extra rule when nothing strips)
  process.env.CLAUDE_CONFIG_DIR = path.join(t1, "plain");
  // exact SET with no hedge: built from the same walk the unhedged builder used, so it is platform-correct by construction
  const plainRoot = path.join(t1, "plain", "projects");
  const expectedPlain = new Set([
    TRANSCRIPT_ROOT_READ_DENY_RULE,
    ...claudeAbsoluteRules("Read", plainRoot, "/**"),
    ...claudeAbsoluteRules("Read", fwd(realpathDeepestExisting(plainRoot)), "/**"),
  ]);
  const gotPlain = transcriptRootReadDenyRules();
  check("[T] a name with nothing to strip: EXACTLY the unhedged rule set (no extra rule)",
    gotPlain.length === new Set(gotPlain).size && gotPlain.length === expectedPlain.size && gotPlain.every((r) => expectedPlain.has(r)));

  // an EXISTING stripped sibling `cfg` that is a link to another dir: its TARGET's rule is emitted (win32 only)
  const t3 = path.join(base, "t-exist");
  fs.mkdirSync(path.join(t3, "data", "projects"), { recursive: true });
  fs.symlinkSync(path.join(t3, "data"), path.join(t3, "cfg"), linkType);
  process.env.CLAUDE_CONFIG_DIR = path.join(t3, "cfg.");
  rules = transcriptRootReadDenyRules();
  const dataRules = claudeAbsoluteRules("Read", fwd(path.join(fs.realpathSync.native(path.join(t3, "data")), "projects")), "/**");
  check(`[T] existing stripped sibling \`cfg\` -> data: the TARGET's rule is ${process.platform === "win32" ? "EMITTED (win32)" : "NOT emitted (POSIX)"}`,
    dataRules.every((r) => rules.includes(r)) === (process.platform === "win32"));

  // an EXISTING stripped sibling that realpaths to a glob-unsafe dir now REFUSES (win32), naming the sibling
  const t4 = path.join(base, "t-unsafe");
  fs.mkdirSync(path.join(t4, "data[1]"), { recursive: true });
  fs.symlinkSync(path.join(t4, "data[1]"), path.join(t4, "cfg"), linkType);
  process.env.CLAUDE_CONFIG_DIR = path.join(t4, "cfg.");
  delete process.env[ALLOW_UNSAFE_DENY_ROOTS_ENV];
  let refusal = "";
  try { transcriptRootReadDenyRules(); } catch (e) { refusal = String(e && e.message); }
  if (process.platform === "win32") {
    check("[T] existing stripped sibling -> glob-unsafe dir: REFUSED, and the message names the dot/space-stripped sibling",
      refusal.includes("dot/space-stripped sibling of CLAUDE_CONFIG_DIR") && !refusal.includes("the configured CLAUDE_CONFIG_DIR"));
  } else {
    check("[T] POSIX: no stripped sibling, so no refusal", refusal === "");
  }
}

delete process.env.CLAUDE_CONFIG_DIR;
check("[D] unset: exactly the one home-relative rule", transcriptRootReadDenyRules().length === 1);

process.exit(failures === 0 ? 0 : 1);
