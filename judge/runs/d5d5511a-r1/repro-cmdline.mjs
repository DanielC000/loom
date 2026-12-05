#!/usr/bin/env node
// Times the exact read readCommandLine does (judge/lib/teardown.mjs), logging elapsed ms and outcome per attempt.
// usage: node repro-cmdline.mjs <attempts> <burners> <parallelReaders> [timeoutMs]
import { execFile, spawn } from "node:child_process";

const [attempts = 20, burners = 0, parallel = 1, timeoutMs = 5000] = process.argv.slice(2).map(Number);
const target = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)", "something-else"], { stdio: "ignore", windowsHide: true });
const loaders = Array.from({ length: burners }, () => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore", windowsHide: true }));
const read = (pid) => new Promise((resolve) => {
  const t0 = Date.now();
  execFile("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true, timeout: timeoutMs }, (err, out) => {
    const ms = Date.now() - t0;
    const outcome = err ? (err.killed ? "timeout" : `error(${err.code})`) : !out.trim() ? "empty" : out.toLowerCase().includes("something-else") ? "ok" : "wrong-text";
    resolve({ ms, outcome });
  });
});
try {
  const tally = {};
  const all = [];
  for (let i = 0; i < attempts; i += parallel) {
    const batch = await Promise.all(Array.from({ length: Math.min(parallel, attempts - i) }, () => read(target.pid)));
    for (const r of batch) { all.push(r); tally[r.outcome] = (tally[r.outcome] ?? 0) + 1; console.log(`attempt ${all.length} ${r.outcome} ${r.ms}ms`); }
  }
  const ms = all.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`SUMMARY attempts=${all.length} burners=${burners} parallel=${parallel} timeoutMs=${timeoutMs} tally=${JSON.stringify(tally)} min=${ms[0]} median=${ms[ms.length >> 1]} max=${ms.at(-1)}`);
} finally {
  for (const k of [target, ...loaders]) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
}
