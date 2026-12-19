// node run-forced.mjs <out.txt> [--normal] [--ids-file <file> <i>/<n>] <run.mjs args...>: runs judge/run.mjs against the force-pending dist; the output file's first line is the free RAM (KB), its last the exit code.
// --ids-file runs every n-th id of the file (a --filter list).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubHome } from "../../lib/scrub.mjs";

const [out, ...args] = process.argv.slice(2);
const normal = args.includes("--normal");
if (normal) args.splice(args.indexOf("--normal"), 1);
const at = args.indexOf("--ids-file");
if (at >= 0) {
  const [i, n] = args[at + 2].split("/").map(Number);
  const ids = fs.readFileSync(args[at + 1], "utf8").trim().split(/\r?\n/).filter((_, k) => k % n === i);
  args.splice(at, 3, "--filter", ids.join(","));
}
const root = path.resolve(import.meta.dirname, "..", "..", "..");
const free = Number(execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" }).trim());
if (free < 2621440) { console.error(`free RAM ${free} KB < 2621440: not running`); process.exit(3); }
const dist = path.join(root, "packages", "daemon", ".judge-mutant-forcepending", "index.js");
const r = spawnSync(process.execPath, [path.join(root, "judge", "run.mjs"), ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: normal ? process.env : { ...process.env, JUDGE_DAEMON_CMD: JSON.stringify([process.execPath, dist]) } });
fs.writeFileSync(out, scrubHome(`freeRAM_KB=${free} ${normal ? "reference dist (not forced)" : "forced-pending dist"}, ${args.length} args\n${r.stdout}\n${r.stderr}\nEXIT=${r.status}\n`));
console.log(`EXIT=${r.status} -> ${out}`);
