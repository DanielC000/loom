import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 04ded6eb — the glob-safety assert (card 4719181f) must run on the UNFOLDED realpath. On POSIX a `\` is a
// real filename character; LOOM_HOME_REAL / SETTINGS_DIR_REAL / the rebound Platform realpath used to be
// forward-slashed BEFORE the assert, so a symlink whose TARGET name holds `\` slipped through and the emitted
// deny rule (`/` in place of `\`) matched nothing: a silent fail-open.
//
// Three POSIX-only legs (each a symlink whose own path has no `\` but whose realpath does), one per site, each run in
// a child process because LOOM_HOME_REAL / SETTINGS_DIR_REAL are module-scope constants:
//   (a) LOOM_HOME is a symlink -> loomHomeWriteDenyRules refuses AND the boot line is non-null
//   (b) LOOM_HOME is plain, <home>/tmp/settings is a symlink -> withSettingsDirDenyForSpawn refuses
//   (c) LOOM_HOME is plain, a rebound Platform repo/vault path is a symlink -> loomHomeWriteDenyRules refuses
// They skip cleanly on win32 (a `\` is a path separator there and cannot be a filename character).
// Cross-platform: a normal backslash-separated path is NOT refused (real realpath on this host + the pure helper).
//
// Run: 1) build, 2) node test/glob-metachar-root-refusal-backslash-realpath.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempManaged, useOwnLoomHome, cleanupPathSync } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

const SELF = fileURLToPath(import.meta.url);

if (process.argv[2] === "--child") {
  // CHILD: LOOM_HOME is already set by the parent. Report what each site does as one JSON line.
  requireHermeticEnv();
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.LOOM_ALLOW_UNSAFE_DENY_ROOTS;
  const leg = process.argv[3];
  const attempt = (fn) => { try { const v = fn(); return { threw: false, value: v }; } catch (e) { return { threw: true, message: String(e && e.message) }; } };
  const out = {};
  const deny = await import("../dist/pty/loom-home-deny.js");
  const settings = await import("../dist/pty/claude-settings.js");
  if (leg === "home" || leg === "control") {
    out.homeRules = attempt(() => deny.loomHomeWriteDenyRules({ role: "worker", sessionId: "s" }).length);
    out.boot = deny.loomHomeUnsafeDenyRootBootLine();
    out.realUnfolded = deny.LOOM_HOME_REAL_UNFOLDED;
  }
  if (leg === "settings" || leg === "control") {
    out.settings = attempt(() => withSettings(settings));
    out.realUnfolded = settings.SETTINGS_DIR_REAL_UNFOLDED;
  }
  if (leg === "rebound" || leg === "control") {
    const cand = process.argv[4] ?? path.join(process.env.LOOM_HOME, "rebound-control");
    out.repo = attempt(() => deny.loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [cand], vaultPath: null } }).length);
    out.vault = attempt(() => deny.loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [], vaultPath: cand } }).length);
  }
  console.log(`RESULT:${JSON.stringify(out)}`);
  process.exit(0);
}
function withSettings(settings) {
  return settings.withSettingsDirDenyForSpawn({ mode: "acceptEdits", allow: [], deny: [] }).deny.length;
}

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("gmbs-");
requireHermeticEnv();
const { unsafeGlobRootReason } = await import("../dist/pty/permission-rules.js"); // pure: no LOOM_HOME-derived state

const base = mkdtempManaged("gmbs-");
const links = [];
const runChild = (leg, home, extraArg) => {
  const env = hermeticSpawnEnv({ loomHome: base, loomHomeEnv: home });
  const stdout = execFileSync(process.execPath, [SELF, "--child", leg, ...(extraArg ? [extraArg] : [])], { env, encoding: "utf8", timeout: 120_000 });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
  if (!line) throw new Error(`child ${leg} printed no RESULT line: ${stdout}`);
  return JSON.parse(line.slice("RESULT:".length));
};
const REFUSAL = ["Refusing to spawn", "FAIL OPEN", "'\\'"];
const refused = (r) => r && r.threw && REFUSAL.every((n) => r.message.includes(n));

try {
  // ---- cross-platform: a NORMAL path is not refused (Windows non-regression: `\` is a separator there) ----
  check("[helper win32] a normal backslash-separated path is NOT refused", unsafeGlobRootReason("C:\\Users\\u\\.loom\\tmp", "win32") === null);
  check("[helper win32] folded and unfolded forms give the same verdict (equivalence) for a safe and unsafe table", [
    "C:\\Users\\u\\.loom", "C:/Users/u/.loom", "C:\\work[a]\\x", "C:\\work*\\x", "\\\\host\\share\\x", "C:\\a\\#b",
  ].every((p) => (unsafeGlobRootReason(p, "win32") === null) === (unsafeGlobRootReason(p.replace(/\\/g, "/"), "win32") === null)));
  check("[helper win32] '[' is still refused on win32", unsafeGlobRootReason("C:\\work[a]\\x", "win32") !== null);
  check("[helper linux] an UNFOLDED POSIX path with a backslash is refused (the check the fix relies on)", unsafeGlobRootReason("/w/we\\ird/x", "linux") !== null);
  check("[helper linux] the FOLDED form of that same path is NOT refused (why folding first was the bug)", unsafeGlobRootReason("/w/we/ird/x", "linux") === null);

  const ctl = runChild("control", path.join(base, "plainhome"));
  // plainhome does not exist: canonicalizeExistingPath falls back to path.resolve, still a normal path.
  check("[control, this host] a normal LOOM_HOME / settings dir / rebound root is NOT refused and the boot line is null",
    ctl.homeRules.threw === false && ctl.settings.threw === false && ctl.repo.threw === false && ctl.vault.threw === false && ctl.boot === null);

  if (process.platform === "win32") {
    console.log("SKIP  the three POSIX-only backslash-realpath legs: on win32 a `\\` is a path separator, not a filename character, so no such realpath can exist");
  } else {
    const weird = (name) => { const d = path.join(base, `t-${name}`, "we\\ird"); fs.mkdirSync(d, { recursive: true }); return d; };
    // (a) LOOM_HOME itself is a symlink to a target whose name holds a backslash
    const homeTarget = weird("home");
    const homeLink = path.join(base, "homelink");
    fs.symlinkSync(homeTarget, homeLink); links.push(homeLink);
    check("[setup a] the symlink path has no backslash but its realpath does",
      !homeLink.includes("\\") && fs.realpathSync.native(homeLink).includes("\\"));
    const a = runChild("home", homeLink);
    check("[a] LOOM_HOME_REAL_UNFOLDED keeps the backslash", a.realUnfolded.includes("\\"));
    check("[a] loomHomeWriteDenyRules REFUSES with the existing refusal text", refused(a.homeRules));
    check("[a] the boot line is non-null and says spawns will be REFUSED", typeof a.boot === "string" && a.boot.includes("REFUSED"));

    // (b) LOOM_HOME is plain; <home>/tmp/settings is a symlink to a backslash target
    const plainHome = path.join(base, "plainhome-b");
    fs.mkdirSync(path.join(plainHome, "tmp"), { recursive: true });
    const settingsTarget = weird("settings");
    const settingsLink = path.join(plainHome, "tmp", "settings");
    fs.symlinkSync(settingsTarget, settingsLink); links.push(settingsLink);
    const b = runChild("settings", plainHome);
    check("[b] SETTINGS_DIR_REAL_UNFOLDED keeps the backslash", b.realUnfolded.includes("\\"));
    check("[b] withSettingsDirDenyForSpawn REFUSES with the existing refusal text", refused(b.settings));

    // (c) LOOM_HOME is plain; a rebound Platform root is a symlink to a backslash target
    const plainHomeC = path.join(base, "plainhome-c");
    fs.mkdirSync(plainHomeC, { recursive: true });
    const reboundLink = path.join(base, "rebound-link");
    fs.symlinkSync(weird("rebound"), reboundLink); links.push(reboundLink);
    const c = runChild("rebound", plainHomeC, reboundLink);
    check("[c] a rebound Platform REPO path whose realpath holds a backslash REFUSES", refused(c.repo) && c.repo.message.includes("Platform repo path"));
    check("[c] a rebound Platform VAULT path whose realpath holds a backslash REFUSES", refused(c.vault) && c.vault.message.includes("Platform vault path"));

    // (d) the rebound root's realpath differs from LOOM_HOME's ONLY by `\` vs `/`: <d>/we/ird (LOOM_HOME) vs <d>/we\ird.
    // Their forward-slashed forms are EQUAL, so a folded skip-check would skip the root and run neither assert nor rules.
    const dRoot = path.join(base, "t-d");
    const homeD = path.join(dRoot, "we", "ird");
    fs.mkdirSync(homeD, { recursive: true });
    const dTarget = path.join(dRoot, "we\\ird");
    fs.mkdirSync(dTarget);
    const dLink = path.join(base, "rebound-link-d");
    fs.symlinkSync(dTarget, dLink); links.push(dLink);
    check("[setup d] the two realpaths differ only by `\\` vs `/` (fold equal)",
      fs.realpathSync.native(dTarget) !== fs.realpathSync.native(homeD) && fs.realpathSync.native(dTarget).replace(/\\/g, "/") === fs.realpathSync.native(homeD));
    const d = runChild("rebound", homeD, dLink);
    check("[d] a rebound repo path that folds equal to LOOM_HOME but is a different dir REFUSES (not skipped)", refused(d.repo) && d.repo.message.includes("Platform repo path"));
    check("[d] ...and the vault path likewise", refused(d.vault) && d.vault.message.includes("Platform vault path"));
  }
} finally {
  for (const l of links) { try { fs.unlinkSync(l); } catch { /* already gone */ } }
  cleanupPathSync(base);
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
