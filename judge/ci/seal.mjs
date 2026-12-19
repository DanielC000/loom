// Usage: node judge/ci/seal.mjs <dir>
// The last step before logs leave the machine: scrubs every file again (scrub-log.mjs, which also covers the --log-dir files run-mutants only scrubHome's), then
// check-public.mjs. Exit 0 only when the directory is safe to publish or commit.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { filesUnder, publicProblems } from "./check-public.mjs";

const dir = process.argv[2];
if (!dir) { console.error("usage: seal.mjs <dir>"); process.exit(2); }
const scrubLog = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "scrub-log.mjs");
const files = filesUnder(dir);
let scrubFailed = false;
for (let i = 0; i < files.length; i += 50) scrubFailed ||= spawnSync(process.execPath, [scrubLog, ...files.slice(i, i + 50)], { stdio: "inherit" }).status !== 0;
const problems = publicProblems(dir);
for (const p of problems) console.error(`seal: ${p}`);
process.exit(scrubFailed || problems.length ? 1 : 0);
