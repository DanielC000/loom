import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (site 7) — skills/inject.ts `wouldPlaceFingerprint` (the fingerprint-gate probe) copied a store skill
// into a `mkdtemp` dir under the SHARED `os.tmpdir()` with `fs.cpSync`, whose file copy opens an existing
// destination entry by plain O_CREAT (follows links, no O_NONBLOCK). Real placement already uses
// `copyTreeExclusiveSync` (9a6776fb); the probe now copies the SAME way, so it also fingerprints what real placement
// would produce, and a planted destination entry makes the probe return null (can't confirm -> the caller KEEPS the dir)
// instead of merging into / writing through it.
// Asserted on what survives: the fingerprint equals the store skill's own fingerprint (a real fixture with a nested
// dir), `fs.cpSync` is never called (a poisoned cpSync that throws cannot change the result), a pre-existing
// destination entry yields null AND the probe's temp dir is removed, and no `loom-skill-wouldplace-*` dir is left.
// os.tmpdir() is pointed at a test-owned dir first so the leftover count is hermetic.
// Run after build: node test/skills-wouldplace-exclusive-copy.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-wpf-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
const OWN_TMP = path.join(TMP, "ostmp");
fs.mkdirSync(OWN_TMP);
process.env.TMPDIR = OWN_TMP; process.env.TEMP = OWN_TMP; process.env.TMP = OWN_TMP; // os.tmpdir() reads these live
requireHermeticEnv();
const { pathToFileURL, fileURLToPath } = await import("node:url");
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const inject = await import(pathToFileURL(path.join(DIST, "skills/inject.js")).href);
const paths = await import(pathToFileURL(path.join(DIST, "paths.js")).href);

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };
const leftovers = () => fs.readdirSync(OWN_TMP).filter((n) => n.startsWith("loom-skill-wouldplace-"));

const NAME = "wpf-skill";
const src = path.join(paths.SKILLS_DIR, NAME);
fs.mkdirSync(path.join(src, "references", "deep"), { recursive: true });
fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: wpf-skill\ndescription: a probe fixture\n---\nbody\n");
fs.writeFileSync(path.join(src, "references", "a.md"), "A");
fs.writeFileSync(path.join(src, "references", "deep", "b.md"), "B");
check("(fixture) os.tmpdir() is the test-owned dir", path.resolve(os.tmpdir()) === path.resolve(OWN_TMP), os.tmpdir());

const want = inject.fingerprintSkillDir(src);
check("(fixture) the store skill has a fingerprint", typeof want === "string" && want.length > 0, want);
const got = inject.wouldPlaceFingerprint(NAME, false);
check("control: the probe fingerprint equals the store skill's own (a plain skill is placed byte-for-byte)", got === want, { got, want });
check("control: the probe's temp dir is removed", leftovers().length === 0, leftovers());
check("a missing store skill -> null (unchanged)", inject.wouldPlaceFingerprint("no-such-skill", false) === null);

// cpSync is never used: poisoning it must not change the result (pre-fix the throw is caught -> null)
{
  const realCp = fs.cpSync; let cpCalls = 0;
  fs.cpSync = (...a) => { cpCalls++; throw new Error("cpSync must not be used here"); };
  let r;
  try { r = inject.wouldPlaceFingerprint(NAME, false); } finally { fs.cpSync = realCp; }
  check("fs.cpSync is not called: the fingerprint is still produced with cpSync poisoned", r === want && cpCalls === 0, { r, cpCalls });
}

// a destination entry that already exists (the planted-entry shape) is REFUSED, not merged into
{
  const planted = fs.mkdtempSync(path.join(OWN_TMP, "planted-"));
  fs.mkdirSync(path.join(planted, NAME)); // a pre-existing destination root at the probe's own dest path
  fs.writeFileSync(path.join(planted, NAME, "extra.md"), "planted");
  const realMk = fs.mkdtempSync;
  fs.mkdtempSync = (prefix, ...r) => (String(prefix).includes("loom-skill-wouldplace-") ? planted : realMk(prefix, ...r));
  let r;
  try { r = inject.wouldPlaceFingerprint(NAME, false); } finally { fs.mkdtempSync = realMk; }
  check("a pre-existing destination entry -> null (EEXIST refusal; pre-fix cpSync merges into it and returns a fingerprint)", r === null, r);
  check("...and the probe's temp dir is still cleaned up", !fs.existsSync(planted));
}
check("no loom-skill-wouldplace-* dir is left after any of the above", leftovers().length === 0, leftovers());

finishAndExit(failures);
