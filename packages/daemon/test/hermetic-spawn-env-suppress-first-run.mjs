import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card 8c87d719 — hermeticSpawnEnv defaults LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1 so a test-launched daemon on a fresh
// home never auto-launches a real first-run claude session. Pure env construction: no daemon is booted.
//   (1) default env carries "1" even when the ambient env has it unset or set to something else;
//   (2) an explicit `extra: { LOOM_SUPPRESS_FIRST_RUN_LAUNCH: undefined }` opts out (key absent);
//   (3) works with keepHome too.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

useOwnLoomHome("hermetic-sfr-");
const { hermeticSpawnEnv } = await import("./_hermetic-spawn-env.mjs");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const home = mkdtempManaged("hsfr-");
const KEY = "LOOM_SUPPRESS_FIRST_RUN_LAUNCH";
const saved = process.env[KEY];
try {
  delete process.env[KEY];
  check("(1) ambient unset → child env carries '1'", hermeticSpawnEnv({ loomHome: home })[KEY] === "1");
  process.env[KEY] = "0";
  check("(1) ambient '0' → child env still '1'", hermeticSpawnEnv({ loomHome: home })[KEY] === "1");
  check("(2) extra undefined opts out (key deleted)", !(KEY in hermeticSpawnEnv({ loomHome: home, extra: { [KEY]: undefined } })));
  check("(3) keepHome → still '1'", hermeticSpawnEnv({ loomHome: home, keepHome: true })[KEY] === "1");
} finally {
  if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
}
await finishAndExit(failures ? 1 : 0);
