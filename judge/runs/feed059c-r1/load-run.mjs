#!/usr/bin/env node
// One labelled run of the reap selftest. Usage: node load-run.mjs <out.txt> <burners> [selftest.mjs]
// burners > 0: a deliberate under-load run (node busy-loops, killed by their captured pids afterwards). burners = 0: a RAM-gated normal run
// (raw KB FreePhysicalMemory >= 2621440, recorded; refuses otherwise). The log is written by this script, never by hand.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubHome } from "../../lib/scrub.mjs";

const [out, burnerArg, selftestArg] = process.argv.slice(2);
const burners = Number(burnerArg);
const here = path.dirname(fileURLToPath(import.meta.url));
const selftest = path.resolve(selftestArg ?? path.join(here, "..", "..", "tools", "reap-engines-selftest.mjs"));
const freeKb = () => Number(execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { encoding: "utf8", timeout: 30000 }).trim());
const lines = [];
const note = (m) => { const s = scrubHome(m); lines.push(s); console.log(s); };
const free = freeKb();
note(`# ${burners ? `DELIBERATE UNDER-LOAD run, ${burners} burners` : "normal RAM-gated run"}; selftest=${path.relative(process.cwd(), selftest)}; started ${new Date().toISOString()}; FreePhysicalMemory=${free} KB`);
if (!burners && free < 2621440) { note("REFUSED: below the 2621440 KB gate"); fs.writeFileSync(out, lines.join("\n") + "\n"); process.exit(2); }
const kids = [];
let code = null;
const t0 = Date.now();
try {
  for (let i = 0; i < burners; i++) kids.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore", windowsHide: true }));
  note(`burner pids: ${kids.map((k) => k.pid).join(",") || "none"}`);
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [selftest], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let buf = "";
    c.stdout.on("data", (d) => (buf += d));
    c.stderr.on("data", (d) => (buf += d));
    c.on("exit", (x) => resolve({ x, buf }));
  });
  code = r.x;
  note(`--- selftest output ---\n${r.buf.trimEnd()}\n--- end ---`);
} finally {
  for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
  await new Promise((r) => setTimeout(r, 1500));
  const left = kids.filter((k) => { try { process.kill(k.pid, 0); return true; } catch { return false; } });
  note(`exit=${code} elapsed=${Math.round((Date.now() - t0) / 1000)}s burners left alive=${left.length}`);
  fs.writeFileSync(out, lines.join("\n") + "\n");
}
