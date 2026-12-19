// node run-gated.mjs <out.txt> <script relative to the repo root> [args...]: runs the script only when the Windows free RAM is at least 2621440 KB; the output file's first line is that figure, its last the exit code.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubHome } from "../../lib/scrub.mjs";

const [out, script, ...args] = process.argv.slice(2);
const root = path.resolve(import.meta.dirname, "..", "..", "..");
const free = Number(execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8" }).trim());
if (free < 2621440) { console.error(`free RAM ${free} KB < 2621440: not running`); process.exit(3); }
const r = spawnSync(process.execPath, [path.join(root, script), ...args], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
fs.writeFileSync(out, scrubHome(`freeRAM_KB=${free} ${script} ${args.join(" ")}\n${r.stdout}\n${r.stderr}\nEXIT=${r.status}\n`));
console.log(`EXIT=${r.status} -> ${out}`);
