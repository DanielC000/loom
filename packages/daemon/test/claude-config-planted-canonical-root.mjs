// Card 84337c29 — a worker controls its worktree's `.git` gitdir/commondir pointer chain, so the canonical
// root `ensureTrusted` derives from it can be steered at ANY directory. The spawn path must follow that chain
// only when it is PROVEN to lead to the daemon-known main root (`trustedMainRoot`); otherwise the external-import
// decline is written under the PLAIN spawn-cwd key, and NOTHING is ever written for the planted directory.
//
// Hermetic: temp CLAUDE_CONFIG_DIR + temp HOME/USERPROFILE + temp LOOM_HOME; never touches the real ~/.claude.json.
// Run after build: node test/claude-config-planted-canonical-root.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-pcr-");
const root = mkdtempManaged("loom-pcr-fx-");
const savedEnv = { cfg: process.env.CLAUDE_CONFIG_DIR, up: process.env.USERPROFILE, home: process.env.HOME };
const homeDir = path.join(root, "home");
fs.mkdirSync(homeDir, { recursive: true });
process.env.USERPROFILE = homeDir;
process.env.HOME = homeDir;
const configDir = path.join(root, "config");
fs.mkdirSync(configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = configDir;
const cfgJson = path.join(configDir, ".claude.json");

const { ensureTrusted, claudeCliProjectKeyVerified } = await import("../dist/pty/claude-config.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const keyFor = (dir) => path.resolve(dir).replace(/\\/g, "/");
const readCfg = () => (fs.existsSync(cfgJson) ? JSON.parse(fs.readFileSync(cfgJson, "utf8")) : {});
const entryFor = (key) => readCfg().projects?.[key];
const declined = (key) => entryFor(key)?.hasClaudeMdExternalIncludesApproved === false && entryFor(key)?.hasClaudeMdExternalIncludesWarningShown === true;
const hasAnyImportDecision = (key) => { const e = entryFor(key) ?? {}; return "hasClaudeMdExternalIncludesWarningShown" in e || "hasClaudeMdExternalIncludesApproved" in e; };
const real = (p) => fs.realpathSync.native(p);
// Replace a (Windows-hidden) `.git` FILE: an in-place rewrite throws EPERM, so temp + rename (same as claude-config.mjs).
const replaceGitFile = (wt, text) => { const f = path.join(wt, ".git"); fs.writeFileSync(`${f}.tmp`, text); fs.rmSync(f, { force: true }); fs.renameSync(`${f}.tmp`, f); };
const git = (cmd, cwd) => execSync(`git ${cmd}`, { cwd, stdio: "pipe" }).toString();

try {
  // The legitimate repo R, a decoy OTHER repo O (what a worker wants the canonical root to become).
  const R = path.join(root, "legit-repo");
  const O = path.join(root, "other-victim-repo");
  for (const d of [R, O]) {
    fs.mkdirSync(d, { recursive: true });
    git(`init -q`, d);
    git(`config user.email t@loom`, d); git(`config user.name t`, d);
    git(`commit -q -m init --allow-empty`, d);
  }
  const rKey = keyFor(real(R));
  const oKey = keyFor(real(O));
  const addWt = (name) => { const wt = path.join(root, name); git(`worktree add -q -b ${name} "${wt}" HEAD`, R); return wt; };
  const plantChain = (wt, commondirValue) => {
    const fake = path.join(wt, "fake-private");
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, "commondir"), commondirValue);
    fs.writeFileSync(path.join(fake, "HEAD"), "ref: refs/heads/main\n");
    replaceGitFile(wt, `gitdir: ${fake.replace(/\\/g, "/")}\n`);
  };

  // (b) LEGITIMATE worktree, trustedMainRoot given: decline under R's key, trust under the worktree's own key.
  const wtOk = addWt("wt-legit");
  ensureTrusted(wtOk, R);
  check("(b) legit worktree → decline lands under the MAIN CHECKOUT's key", declined(rKey));
  check("(b) legit worktree → trust under the worktree's OWN key", entryFor(keyFor(wtOk))?.hasTrustDialogAccepted === true);
  check("(b) legit worktree → nothing written for the decoy repo", entryFor(oKey) === undefined);
  check("(b) claudeCliProjectKeyVerified(legit, R) is R's key", claudeCliProjectKeyVerified(wtOk, R) === rKey);

  // (a) PLANTED chain: <wt>/.git → <wt>/fake-private, whose commondir is the absolute <other>/.git.
  const wtPlant = addWt("wt-planted");
  plantChain(wtPlant, `${path.join(O, ".git").replace(/\\/g, "/")}\n`);
  ensureTrusted(wtPlant, R);
  check("(a) planted absolute commondir → NOTHING written for the decoy repo", entryFor(oKey) === undefined);
  check("(a) planted absolute commondir → the decoy has no import decision at all", !hasAnyImportDecision(oKey));
  check("(a) planted absolute commondir → the decline is written under the PLAIN spawn-cwd key", declined(keyFor(wtPlant)));
  check("(a) planted → claudeCliProjectKeyVerified is the plain key", claudeCliProjectKeyVerified(wtPlant, R) === keyFor(wtPlant));

  // (d) UNSET trustedMainRoot on a worktree cwd fails CLOSED — even for a perfectly legitimate worktree.
  const wtNoRoot = addWt("wt-noroot");
  const before = JSON.stringify(readCfg().projects?.[rKey] ?? null);
  ensureTrusted(wtNoRoot);
  check("(d) unset trustedMainRoot → plain-key decline only", declined(keyFor(wtNoRoot)));
  check("(d) unset trustedMainRoot → the main checkout's entry is untouched", JSON.stringify(readCfg().projects?.[rKey] ?? null) === before);
  check("(d) claudeCliProjectKeyVerified(legit, undefined) is the plain key", claudeCliProjectKeyVerified(wtNoRoot, undefined) === keyFor(wtNoRoot));

  // Variant: RELATIVE commondir that climbs out to the decoy.
  const wtRel = addWt("wt-planted-rel");
  plantChain(wtRel, `${path.relative(path.join(wtRel, "fake-private"), path.join(O, ".git")).replace(/\\/g, "/")}\n`);
  ensureTrusted(wtRel, R);
  check("(var) planted RELATIVE commondir → nothing for the decoy, decline under the plain key", entryFor(oKey) === undefined && declined(keyFor(wtRel)));

  // Variant: a symlink/junction `.git` pointing at the decoy's real `.git` DIRECTORY.
  const wtLink = addWt("wt-planted-link");
  fs.rmSync(path.join(wtLink, ".git"), { force: true });
  let linked = true;
  try { fs.symlinkSync(path.join(O, ".git"), path.join(wtLink, ".git"), "junction"); } catch { linked = false; }
  if (linked) {
    ensureTrusted(wtLink, R);
    check("(var) symlinked/junctioned `.git` → nothing for the decoy, decline under the plain key", entryFor(oKey) === undefined && declined(keyFor(wtLink)));
  } else {
    console.log("SKIP  (var) symlinked `.git` — the host refused to create a junction/symlink");
  }

  // Variant: BACK-POINTER mismatch — the registry entry's `gitdir` no longer points at this worktree.
  const wtBack = addWt("wt-backptr");
  const adminDir = path.join(R, ".git", "worktrees", path.basename(wtBack));
  fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(O, ".git").replace(/\\/g, "/")}\n`);
  // Reset R's decision so the assertion below can only come from THIS call.
  const cfg = readCfg(); delete cfg.projects[rKey]; fs.writeFileSync(cfgJson, JSON.stringify(cfg, null, 2));
  ensureTrusted(wtBack, R);
  check("(var) back-pointer mismatch → decline under the plain key, not the main checkout", declined(keyFor(wtBack)) && !hasAnyImportDecision(rKey));

  // (c) The trusted MAIN CHECKOUT itself, and a subdirectory of it, still resolve to R's key.
  ensureTrusted(R, R);
  check("(c) main checkout cwd → decline under its own key", declined(rKey));
  const sub = path.join(R, "pkg", "sub"); fs.mkdirSync(sub, { recursive: true });
  check("(c) subdirectory of the main checkout → R's key", claudeCliProjectKeyVerified(sub, R) === rKey);
  check("(c) a non-git directory → its own plain key", claudeCliProjectKeyVerified(homeDir, undefined) === keyFor(homeDir));

  // The real ~/.claude.json was never the target: our config lives in the temp CLAUDE_CONFIG_DIR.
  check("the temp config dir is what was written", fs.existsSync(cfgJson) && path.resolve(configDir).startsWith(path.resolve(os.tmpdir())));
} finally {
  for (const [k, v] of [["CLAUDE_CONFIG_DIR", savedEnv.cfg], ["USERPROFILE", savedEnv.up], ["HOME", savedEnv.home]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
