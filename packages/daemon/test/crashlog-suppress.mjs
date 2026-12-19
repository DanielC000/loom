import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1)
// Card 36d9306f — suppressCrashlogWrites() (src/crashlog.ts) silences the installed exit hook's crash.log write, and ONLY
// when called. A child installs the real process handlers, optionally suppresses, and exits 1 for real:
//   control (not suppressed): the exit hook writes crash.log (so the instrument can see a write);
//   suppressed: no crash.log appears; an uncaught exception after suppression also writes nothing.
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

useOwnLoomHome("loom-crashlog-suppress-");
let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const crashlogUrl = pathToFileURL(path.join(here, "..", "dist", "crashlog.js")).href;

function run(tail) {
  const home = mkdtempManaged("loom-cls-");
  const code = `const m = await import(${JSON.stringify(crashlogUrl)}); m.installCrashHandlers(); ${tail}`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: hermeticSpawnEnv({ loomHome: home }), encoding: "utf8", timeout: 60_000,
  });
  return { r, wrote: fs.existsSync(path.join(home, "crash.log")) };
}

{
  const c = run("process.exit(1);");
  check(`(control) a non-zero exit with the handlers installed writes crash.log (status=${c.r.status})`, c.r.status === 1 && c.wrote);
  const s = run("m.suppressCrashlogWrites(); process.exit(1);");
  check(`(1) after suppressCrashlogWrites() the exit hook writes NOTHING (status=${s.r.status})`, s.r.status === 1 && !s.wrote);
  const u = run("m.suppressCrashlogWrites(); setTimeout(() => { throw new Error('boom'); }, 0);");
  check(`(2) an uncaught exception after suppression writes nothing either (status=${u.r.status})`, u.r.status === 1 && !u.wrote);
  const k = run("setTimeout(() => { throw new Error('boom'); }, 0);");
  check(`(control) an uncaught exception WITHOUT suppression still writes crash.log (status=${k.r.status})`, k.r.status === 1 && k.wrote);
}

await finishAndExit(failures === 0 ? 0 : 1);
