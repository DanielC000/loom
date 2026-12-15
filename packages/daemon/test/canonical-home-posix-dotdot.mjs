// LOOM_HOME with a symlink followed by `..` (POSIX). The daemon derives EVERY path with path.join(LOOM_HOME, …), which folds
// `..` LEXICALLY, so identity (lock key, guard key, DB path) is canonicalLoomHome's lexical form; a raw-string fs call would
// land PHYSICALLY. Inside an agent session that ambiguity is refused (physicalHomeResolution, agent-session-home.mjs).
// @decision 4e026f35 — identity stays lexical; an agent session fails closed when lexical and physical disagree.
//
// POSIX-only (symlink semantics): SKIP-gated on win32, proven on a Linux box. Hermetic: own temp dirs, no daemon boot.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

useOwnLoomHome("chpd-");
requireHermeticEnv();

if (process.platform === "win32") {
  console.log("SKIP  canonical-home-posix-dotdot: POSIX symlink-then-`..` semantics (the Windows path keeps the lexical fold)");
  process.exit(0);
}

const { canonicalLoomHome } = await import(new URL("../../../bin/lib/canonical-home.mjs", import.meta.url).href);
const { agentSessionOnRealHomeRefusal, agentSessionStopRefusal, physicalHomeResolution, ALLOW_REAL_HOME_IN_SESSION_ENV } =
  await import(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url).href);
const { homeLockEndpoint, acquireHomeLock, probeHomeOwner } = await import("../dist/home-lock.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const root = fs.realpathSync.native(mkdtempManaged("chpd-"));
const MARK = { LOOM_WORKTREE: "x" };
const refused = (o) => typeof agentSessionOnRealHomeRefusal(o) === "string";

// Fixture: `acct` is the (fake) account home holding the protected `.loom`; `lnk` inside it points OUTSIDE.
const acct = path.join(root, "acct");
const elsewhere = path.join(root, "elsewhere");
fs.mkdirSync(path.join(acct, ".loom"), { recursive: true });
fs.mkdirSync(path.join(elsewhere, ".loom"), { recursive: true });
fs.symlinkSync(elsewhere, path.join(acct, "lnk"), "dir");
// `link` -> somedir/sub, so link/.. is somedir PHYSICALLY and root LEXICALLY.
const somedir = path.join(root, "somedir");
const sub = path.join(somedir, "sub");
fs.mkdirSync(sub, { recursive: true });
fs.mkdirSync(path.join(somedir, ".loom"));
fs.mkdirSync(path.join(root, ".loom"));
const link = path.join(root, "link");
fs.symlinkSync(sub, link, "dir");

// ── (1) CROSS-CHECK: the canonical form IS where the daemon's derived paths land (DB_PATH = path.join(LOOM_HOME, "loom.db")).
const sandboxHome = path.join(root, "sandbox-home");
fs.mkdirSync(sandboxHome);
function daemonDbDir(loomHome) {
  const probe = `const { DB_PATH } = await import(${JSON.stringify(new URL("../dist/paths.js", import.meta.url).href)}); process.stdout.write(DB_PATH);`;
  const env = { ...process.env, LOOM_HOME: loomHome, HOME: sandboxHome, USERPROFILE: sandboxHome };
  for (const k of ["LOOM_WORKTREE", "LOOM_SCRATCH_DIR", "LOOM_PROJECT_WORK_DIR", "LOOM_DAEMON_HOME"]) delete env[k];
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env, encoding: "utf8", timeout: 60_000 });
  return r.status === 0 ? path.dirname(r.stdout) : null;
}
const spellings = [
  path.join(acct, ".loom"),
  `${acct}/./.loom/`,
  `${root}/a/../acct/.loom`,
  `${acct}/lnk/../.loom`, // the reviewer's bypass shape: path.join folds it to <acct>/.loom
  `${link}/../.loom`, // path.join folds it to <root>/.loom
];
for (const x of spellings) {
  const dbDir = daemonDbDir(x);
  check(`(1) canonicalLoomHome(${path.relative(root, x)}) == realpath(dirname(DB_PATH)) the daemon derives`,
    dbDir !== null && fs.existsSync(dbDir) && canonicalLoomHome(x) === fs.realpathSync.native(dbDir));
}
check("(1) CONTROL: a PHYSICAL canonicaliser would NOT match the daemon's DB dir for the symlink-`..` spelling",
  physicalHomeResolution(`${link}/../.loom`) !== fs.realpathSync.native(daemonDbDir(`${link}/../.loom`)));

// ── (2) the reviewer's bypass: LOOM_HOME=<account home>/lnk/../.loom (lnk -> elsewhere) with an agent marker
check("(2) CONTROL: the lexical canonical form of the bypass spelling IS the protected real home", canonicalLoomHome(`${acct}/lnk/../.loom`) === canonicalLoomHome(path.join(acct, ".loom")));
check("(2) the bypass spelling is REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: `${acct}/lnk/../.loom` }));
check("(2) ...by the stop/restart refusal too", typeof agentSessionStopRefusal({ env: MARK, homeDir: acct, loomHome: `${acct}/lnk/../.loom` }) === "string");
check("(2) ...and the message names the symlink-and-`..` ambiguity", /symlink and `\.\.`/.test(agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: `${acct}/lnk/../.loom` })));
check("(2) the human opt-in still bypasses", !refused({ env: { ...MARK, [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1" }, homeDir: acct, loomHome: `${acct}/lnk/../.loom` }));
check("(2) no marker -> never refused (a human's own boot is unchanged)", !refused({ env: {}, homeDir: acct, loomHome: `${acct}/lnk/../.loom` }));

// ── (3) <root>/link/../.loom with link -> somedir/sub: refused under a marker; WITHOUT one, identity is the lexical <root>/.loom
const spelled = `${link}/../.loom`;
check("(3) refused under a marker even though it names no protected home (ambiguous)", refused({ env: MARK, homeDir: path.join(root, "nowhere"), loomHome: spelled }));
check("(3) no marker: canonical is the LEXICAL <root>/.loom", canonicalLoomHome(spelled) === path.join(root, ".loom"));
check("(3) no marker: its home-lock key equals a plain <root>/.loom daemon's", homeLockEndpoint(canonicalLoomHome(spelled)) === homeLockEndpoint(canonicalLoomHome(path.join(root, ".loom"))));
const plainLock = await acquireHomeLock(path.join(root, ".loom"));
const seen = await probeHomeOwner(spelled);
check("(3) a plain-home holder is seen through the symlink-`..` spelling (one daemon per real dir)", seen.held === true && seen.pid === process.pid);
plainLock.release();

// ── (4) fail closed when the PHYSICAL resolution itself errors (a lexical fallback would fail open)
fs.writeFileSync(path.join(acct, "somefile"), "x");
check("(4) ENOTDIR spelling (<file>/../.loom) is REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: `${acct}/somefile/../.loom` }));
check("(4) ...its message says unresolvable", /cannot be resolved physically/.test(agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: `${acct}/somefile/../.loom` })));
check("(4) physicalHomeResolution reports the failure as null", physicalHomeResolution(`${acct}/somefile/../.loom`) === null);
const locked = path.join(root, "noaccess");
fs.mkdirSync(locked);
fs.chmodSync(locked, 0o000);
try {
  if (typeof process.getuid === "function" && process.getuid() === 0) console.log("SKIP  (4) EACCES case: running as root bypasses directory permissions");
  else {
    // The component UNDER the mode-000 dir cannot be lstat'd (EACCES, not ENOENT), so the physical resolution fails.
    // (`<locked>/../.loom` alone resolves: glibc pops `..` without a syscall, so it is not an error there.)
    check("(4) EACCES spelling (<mode-000 dir>/child/../.loom) is REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: `${locked}/child/../.loom` }));
    check("(4) ...physicalHomeResolution reports it as null", physicalHomeResolution(`${locked}/child/../.loom`) === null);
  }
} finally { fs.chmodSync(locked, 0o700); }

// ── (4b) a symlink LOOP is unresolvable too (ELOOP) -> refused, never a string fallback
fs.symlinkSync(path.join(root, "loopB"), path.join(root, "loopA"), "dir");
fs.symlinkSync(path.join(root, "loopA"), path.join(root, "loopB"), "dir");
check("(4b) ELOOP spelling (<loopA>/../.loom) is REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: `${root}/loopA/../.loom` }));
check("(4b) ...physicalHomeResolution reports it as null", physicalHomeResolution(`${root}/loopA/../.loom`) === null);

// ── (4c) a `..` in the MISSING tail that steps back through a symlink: physical == lexical (the kernel never saw the
// `..`), yet a raw fs call, or a symlink created in the tail later, lands elsewhere. Fail closed on ANY tail `..`.
const w = path.join(root, "w");
fs.mkdirSync(w);
fs.symlinkSync(sub, path.join(w, "lnk"), "dir"); // w/lnk -> somedir/sub, so w/lnk/.. is somedir
const tailDots = `${w}/newdir/../lnk/../.loom`;
check("(4c) CONTROL: the physical and lexical readings AGREE for the tail-`..` spelling (the blind spot)",
  physicalHomeResolution(tailDots) === canonicalLoomHome(tailDots) && canonicalLoomHome(tailDots) === path.join(w, ".loom"));
check("(4c) the tail-`..` spelling is REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: tailDots }));
check("(4c) ...with its own message", /after a path component that does not exist yet/.test(agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: tailDots })));
check("(4c) ...by the stop/restart refusal too", typeof agentSessionStopRefusal({ env: MARK, homeDir: acct, loomHome: tailDots }) === "string");
check("(4c) no marker -> allowed (a human's boot is unchanged)", !refused({ env: {}, homeDir: acct, loomHome: tailDots }));
check("(4c) a missing tail WITHOUT `..` is still allowed", !refused({ env: MARK, homeDir: acct, loomHome: `${w}/newdir/deeper/.loom` }));

// ── (5) plain spellings are untouched
fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
check("(5) plain `..` over real dirs folds (canonical)", canonicalLoomHome(path.join(root, "a", "b", "..", "c")) === path.join(root, "a", "c"));
check("(5) repeated separators, `.` and a trailing separator collapse", canonicalLoomHome(`${root}//a/./b/`) === path.join(root, "a", "b"));
check("(5) a plain real-home spelling is still REFUSED under a marker", refused({ env: MARK, homeDir: acct, loomHome: path.join(acct, ".loom") }));
check("(5) a plain `..` spelling of a non-protected dir is not refused", !refused({ env: MARK, homeDir: acct, loomHome: `${root}/a/b/../c` }));
check("(5) a not-yet-existing tail is not refused", !refused({ env: MARK, homeDir: acct, loomHome: path.join(root, "new", "deep") }));
check("(5) a plain `..` spelling of the protected home is refused", refused({ env: MARK, homeDir: acct, loomHome: `${acct}/x/../.loom` }));

// ── (6) physicalHomeResolution's own rules (kernel-resolved prefix, tail folded on the resolved base)
check("(6) symlink-then-`..` resolves physically", physicalHomeResolution(`${link}/../.loom`) === path.join(somedir, ".loom"));
check("(6) a tail `..` past its own segments pops the RESOLVED base", physicalHomeResolution(`${root}/missing/../../x`) === path.join(path.dirname(root), "x"));
check("(6) ...through a symlinked base (pops the PHYSICAL parent)", physicalHomeResolution(`${link}/missing/../../x`) === path.join(somedir, "x"));
check("(6) `..` after a missing segment folds inside the tail", physicalHomeResolution(`${root}/missing/../x`) === path.join(root, "x"));
check("(6) `..` past the root stays the root", physicalHomeResolution("/../..") === "/");
const cwd = process.cwd();
try {
  process.chdir(root);
  check("(6) a relative spelling is prefixed with cwd, unfolded", physicalHomeResolution("link/../.loom") === path.join(somedir, ".loom"));
} finally { process.chdir(cwd); }

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
