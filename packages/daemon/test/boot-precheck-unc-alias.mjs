import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card c8986e40 — the agent-session real-home refusal (bin/lib/agent-session-home.mjs; the daemon precheck, `loom`,
// the supervisor and both stop commands all call it) must refuse a Windows loopback-UNC alias of the real home
// (`\\localhost\C$\...`), which the canonicalised path-STRING compare cannot see. It compares FILE IDENTITY too.
//
// Everything runs through the DEFAULT identity path of agentSessionOnRealHomeRefusal AND agentSessionStopRefusal
// (no injected seam), against a TEMP "real" home / TEMP daemon-home stamp — never the real ~/.loom.
//   (1) win32: UNC spellings of the real home (account-home leg) and of the stamped daemon home (stamp leg) are refused;
//       NEGATIVE CONTROL: the string compare alone (identity off via an injected canonicalize) MISSES the same spellings
//   (2) a genuinely different directory (plain or via UNC) still passes; no marker / opt-in still pass
//   (3) a not-yet-existing real home is refused through its existing ancestor; an unrelated nonexistent path passes
//   (4) a UNC spelling that cannot be resolved (nonexistent share) fails closed, as ambiguous
//   (5) junction + subst-drive spellings; (6) cross-platform fileIdentity facts; (7) production never passes the test seams
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, "..", "..", "..");
const shared = await import(new URL("../../../bin/lib/agent-session-home.mjs", import.meta.url).href);
const { agentSessionOnRealHomeRefusal, agentSessionStopRefusal, fileIdentity, ALLOW_REAL_HOME_IN_SESSION_ENV, DAEMON_HOME_STAMP_ENV } = shared;
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const MARK = { LOOM_WORKTREE: "x" };
const root = mkdtempManaged("loom-unc-");
const acct = path.join(root, "acct");
const realHome = path.join(acct, ".loom");
const stampHome = path.join(root, "daemonhome");
const other = path.join(root, "other");
for (const d of [realHome, stampHome, other]) fs.mkdirSync(d, { recursive: true });
const on = (fn, o) => typeof fn(o) === "string";
const refusedBoth = (o) => on(agentSessionOnRealHomeRefusal, o) && on(agentSessionStopRefusal, o);
const passesBoth = (o) => agentSessionOnRealHomeRefusal(o) === null && agentSessionStopRefusal(o) === null;
const weak = (p) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();

if (process.platform === "win32") {
  const drive = root[0].toUpperCase();
  const uncForms = (p) => {
    const rest = p.slice(2);
    return {
      localhost: `\\\\localhost\\${drive}$${rest}`,
      loopback4: `\\\\127.0.0.1\\${drive}$${rest}`,
      computer: `\\\\${os.hostname()}\\${drive}$${rest}`,
      loopback6: `\\\\[::1]\\${drive}$${rest}`,
      extended: `\\\\?\\UNC\\localhost\\${drive}$${rest}`,
    };
  };
  // sanity: the spelling is reachable at all (else every refusal below would be vacuous)
  const reachable = fs.existsSync(uncForms(realHome).localhost);
  if (!reachable) console.log(`SKIP  (1)-(3) the loopback admin share \\\\localhost\\${drive}$ is unreachable on this host (LanmanServer stopped or admin shares off); only the fail-closed and junction cases run`);
  if (reachable) {
  // (1) both legs, every spelling, both entry points
  for (const [name, form] of Object.entries(uncForms(realHome))) {
    check(`(1) account-home leg: ${name} spelling of the real home is refused (boot AND stop)`, refusedBoth({ env: MARK, homeDir: acct, loomHome: form }));
    check(`(1) NEGATIVE CONTROL ${name}: the string compare alone MISSES it`, agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: form, canonicalize: weak, identityOf: null }) === null);
  }
  for (const [name, form] of Object.entries(uncForms(stampHome))) {
    check(`(1) stamp leg: ${name} spelling of LOOM_DAEMON_HOME is refused (boot AND stop)`, refusedBoth({ env: { ...MARK, [DAEMON_HOME_STAMP_ENV]: stampHome }, homeDir: path.join(root, "nobody"), loomHome: form }));
  }
  const msg = agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: uncForms(realHome).localhost });
  check("(1) the refusal text is the existing one (real Loom home + opt-in env + the raw spelling)", /real Loom home/.test(msg) && msg.includes(ALLOW_REAL_HOME_IN_SESSION_ENV) && msg.includes("localhost"));

  // (2) different directory / no marker / opt-in
  for (const [name, form] of Object.entries(uncForms(other))) {
    check(`(2) a genuinely different directory via ${name} passes (boot AND stop)`, passesBoth({ env: MARK, homeDir: acct, loomHome: form }));
  }
  check("(2) a plain different directory passes", passesBoth({ env: MARK, homeDir: acct, loomHome: other }));
  check("(2) no marker: the UNC alias passes (the owner's own terminal)", passesBoth({ env: {}, homeDir: acct, loomHome: uncForms(realHome).localhost }));
  check("(2) opt-in env: the UNC alias passes", passesBoth({ env: { ...MARK, [ALLOW_REAL_HOME_IN_SESSION_ENV]: "1" }, homeDir: acct, loomHome: uncForms(realHome).localhost }));

  // (3) real home not created yet: identity of the existing ancestor + tail
  const acct2 = path.join(root, "acct2");
  fs.mkdirSync(acct2);
  check("(3) a NOT-YET-EXISTING real home is refused through its existing ancestor", refusedBoth({ env: MARK, homeDir: acct2, loomHome: uncForms(path.join(acct2, ".loom")).localhost }));
  check("(3) an unrelated nonexistent path under the same ancestor passes", passesBoth({ env: MARK, homeDir: acct2, loomHome: uncForms(path.join(acct2, "elsewhere")).localhost }));

  }

  // (4) fail closed on an unresolvable UNC spelling only
  const ghost = `\\\\localhost\\NoSuchShare${process.pid}$\\x\\y`;
  const ghostMsg = agentSessionOnRealHomeRefusal({ env: MARK, homeDir: acct, loomHome: ghost });
  check("(4) a nonexistent UNC share is refused as ambiguous (boot AND stop)", refusedBoth({ env: MARK, homeDir: acct, loomHome: ghost }) && /cannot be resolved physically/.test(ghostMsg));
  const ghostDot = `\\\\.\\UNC\\localhost\\NoSuchShare${process.pid}$\\x`;
  check("(4) a nonexistent `\\\\.\\UNC\\` spelling is refused as ambiguous too (boot AND stop)", refusedBoth({ env: MARK, homeDir: acct, loomHome: ghostDot }));
  const ghostMup = `\\\\?\\GLOBALROOT\\Device\\Mup\\localhost\\NoSuchShare${process.pid}$\\x`;
  check("(4) a nonexistent `\\\\?\\GLOBALROOT\\Device\\Mup\\` spelling is refused as ambiguous too (boot AND stop)", refusedBoth({ env: MARK, homeDir: acct, loomHome: ghostMup }));
  check("(4) a nonexistent LOCAL path is NOT failed closed (unchanged)", passesBoth({ env: MARK, homeDir: acct, loomHome: path.join(root, "no", "such", "dir") }));
  console.log("SKIP  (4) EACCES share — no unprivileged way to build an access-denied UNC target here; only the nonexistent-share case is proven");

  // (5) junction + subst drive
  const junction = path.join(root, "junc");
  fs.symlinkSync(realHome, junction, "junction");
  check("(5) a JUNCTION to the real home is refused (boot AND stop)", refusedBoth({ env: MARK, homeDir: acct, loomHome: junction }));
  console.log("SKIP  (5) subst drive — host-global drive letter (races across concurrent gates, leaks if killed); it resolves through realpath so the string compare covers it. Directory symlink needs a privilege this account may lack; `net use` — not probed (needs a share/credentials)");
} else {
  console.log("SKIP  (1)-(5) win32-only: UNC loopback spellings, subst and the Windows dev==0n identity rule. POSIX identity (dev+ino) is covered by (6) and canonical-home-posix-dotdot.mjs");
}

// (6) cross-platform fileIdentity facts
{
  const link = path.join(root, "lnk");
  fs.symlinkSync(realHome, link, "junction");
  const a = fileIdentity(realHome), b = fileIdentity(link), c = fileIdentity(other);
  check("(6) a link and its target share one ino and tail", a && b && a.ino === b.ino && a.tail.length === 0 && b.tail.length === 0);
  check("(6) a different directory has a different ino", a && c && a.ino !== c.ino);
  const ghost = fileIdentity(path.join(realHome, "not", "yet"));
  check("(6) a nonexistent path keeps the ancestor ino and the tail segments", ghost && ghost.ino === a.ino && ghost.tail.join("/") === "not/yet");
  check("(6) a link spelling of the real home is refused", refusedBoth({ env: MARK, homeDir: acct, loomHome: link }));
}

// (7) production never passes the seams (an injected one disables or replaces the identity check)
{
  const files = ["bin/loom.mjs", "scripts/daemon-supervisor.mjs", "scripts/daemon-supervisor-stop.mjs"];
  const text = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(repo, f), "utf8")]));
  const pre = fs.readFileSync(path.join(repo, "packages/daemon/src/boot-precheck.ts"), "utf8");
  check("(7) no launcher passes identityOf or canonicalize", files.every((f) => !/identityOf|canonicalize\b/.test(text[f])));
  check("(7) the daemon precheck's real call passes only env/homeDir/loomHome", /checkRealHomeInAgentSession\(\{ env: process\.env, homeDir: shared\.accountHomeDir\(\), loomHome \}\)/.test(pre) && !/identityOf|canonicalize/.test(pre.slice(pre.indexOf("export async function runEarlyBootPrechecks"))));
  check("(7) NEGATIVE CONTROL: the scan sees the seam where it IS declared", /identityOf/.test(fs.readFileSync(path.join(repo, "bin/lib/agent-session-home.mjs"), "utf8")));
}

await finishAndExit(failures === 0 ? 0 : 1);
