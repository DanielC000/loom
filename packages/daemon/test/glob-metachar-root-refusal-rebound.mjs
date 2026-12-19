import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1)
// Card 4719181f — the REBOUND Platform repo/vault path builder (loomHomeWriteDenyRules' instruction
// registry) refuses a metacharacter path ONLY where a rule is actually spliced from it, and a SAFE LOOM_HOME
// plus an ordinary project repo path containing [a] still produces rules (nothing spliced ⇒ nothing refused).
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const throwsWith = (fn, ...needles) => {
  try { fn(); return false; } catch (e) { const m = String(e && e.message); return needles.every((n) => m.includes(n)); }
};
const doesNotThrow = (fn) => { try { fn(); return true; } catch { return false; } };

useOwnLoomHome("gmr-reb-");
requireHermeticEnv();
delete process.env.CLAUDE_CONFIG_DIR;

const { loomHomeWriteDenyRules, withLoomHomeWriteDenyForSpawn } = await import("../dist/pty/loom-home-deny.js");
const { withSettingsDirDenyForSpawn } = await import("../dist/pty/claude-settings.js");
const { withTranscriptRootDenyForSpawn } = await import("../dist/pty/host.js");

const badRepo = path.join(mkdtempManaged("gmr-repo-"), "plat[a]");
const badVault = path.join(mkdtempManaged("gmr-vault-"), "vault*");
const goodRepo = path.join(mkdtempManaged("gmr-repo-"), "plat");

check("[control] a safe LOOM_HOME with no rebound paths builds rules for a worker",
  doesNotThrow(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s" })));
check("[rebound repoPath] a rebound Platform repo path with [a] REFUSES for a non-exempt role, naming the repo path and '['",
  throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [badRepo], vaultPath: null } }),
    "Platform repo path", "'['", "FAIL OPEN"));
check("[rebound repoPath] ...also when it is one of several candidates",
  throwsWith(() => loomHomeWriteDenyRules({ role: "setup", sessionId: "s", platformHomePaths: { repoPaths: [goodRepo, badRepo], vaultPath: null } }), "Platform repo path"));
check("[rebound vaultPath] a rebound Platform vault path with '*' REFUSES, naming the vault path and '*'",
  throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [], vaultPath: badVault } }),
    "Platform vault path", "'*'"));
check("[rebound] a '#'-leading rebound repo segment REFUSES at builder level",
  throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [path.join(goodRepo, "#x")], vaultPath: null } }), "Platform repo path", "'#'"));
check("[rebound] a trailing-space rebound vault segment REFUSES at builder level",
  throwsWith(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [], vaultPath: path.join(goodRepo, "v ") } }), "Platform vault path", "space"));
check("[rebound] a SAFE rebound repo/vault path still builds rules (control)",
  doesNotThrow(() => loomHomeWriteDenyRules({ role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [goodRepo], vaultPath: goodRepo } })));
check("[rebound] the exempt `platform` role and a plain (null-role) session get NO rebound rule, so a [a] rebound path is not spliced and does not refuse",
  doesNotThrow(() => loomHomeWriteDenyRules({ role: "platform", sessionId: "s", platformHomePaths: { repoPaths: [badRepo], vaultPath: badVault } }))
  && doesNotThrow(() => loomHomeWriteDenyRules({ role: null, sessionId: "s", platformHomePaths: { repoPaths: [badRepo], vaultPath: badVault } })));
check("[rebound] withLoomHomeWriteDenyForSpawn (the wrapper createPty calls) refuses too",
  throwsWith(() => withLoomHomeWriteDenyForSpawn({ deny: [] }, { role: "worker", sessionId: "s", platformHomePaths: { repoPaths: [badRepo] } }), "Platform repo path"));

// The composed chain exactly as createPty builds it (pty/host.ts): with a safe LOOM_HOME and no
// CLAUDE_CONFIG_DIR, a worker whose OWN project repo path has [a] (never spliced into any rule) still spawns.
check("[chokepoint control] the createPty rule chain for a worker succeeds with a safe LOOM_HOME and CLAUDE_CONFIG_DIR unset",
  doesNotThrow(() => withLoomHomeWriteDenyForSpawn(
    withSettingsDirDenyForSpawn(withTranscriptRootDenyForSpawn({ mode: "acceptEdits", allow: [], deny: [] }, "worker", [])),
    { role: "worker", sessionId: "s", platformHomePaths: null },
  )));

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
