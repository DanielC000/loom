#!/usr/bin/env node
// Runs `node judge/run.mjs <args>` as a child and, after every scenario line it prints, samples that child's whole
// descendant process tree (Windows: Win32_Process ParentProcessId walk from the captured judge pid; never by name or port).
//   node judge/tools/sample-tree.mjs --jobs 1 [--filter ...]
// Output: the judge's own lines, each followed by `  TREE n=<count> ws=<MB> commit=<MB> | <kind>:<count>/<ws MB>/<commit MB> ...`.
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const run = path.join(here, "..", "run.mjs");

function snapshot() {
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine | ConvertTo-Json -Compress";
  const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const all = JSON.parse(out);
  return Array.isArray(all) ? all : [all];
}

function kind(p) {
  const cl = p.CommandLine ?? "";
  if (/fake-claude/.test(cl)) return "fake-claude";
  if (/packages[\\/]daemon[\\/]dist[\\/]index\.js/.test(cl)) return "daemon";
  if (/run\.mjs/.test(cl)) return "judge";
  return p.Name.replace(/\.exe$/i, "");
}

function sampleTree(rootPid) {
  const all = snapshot();
  const kids = new Map();
  for (const p of all) { if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []); kids.get(p.ParentProcessId).push(p); }
  const tree = [];
  const walk = (pid) => { for (const c of kids.get(pid) ?? []) { tree.push(c); walk(c.ProcessId); } };
  const root = all.find((p) => p.ProcessId === rootPid);
  if (root) tree.push(root);
  walk(rootPid);
  const by = new Map();
  for (const p of tree) {
    const k = kind(p);
    const e = by.get(k) ?? { n: 0, ws: 0, commit: 0 };
    e.n++; e.ws += Number(p.WorkingSetSize) || 0; e.commit += Number(p.PrivatePageCount) || 0;
    by.set(k, e);
  }
  const mb = (b) => Math.round(b / 1048576);
  const tot = [...by.values()].reduce((a, e) => ({ n: a.n + e.n, ws: a.ws + e.ws, commit: a.commit + e.commit }), { n: 0, ws: 0, commit: 0 });
  const parts = [...by.entries()].sort().map(([k, e]) => `${k}:${e.n}/${mb(e.ws)}/${mb(e.commit)}`);
  return `  TREE n=${tot.n} ws=${mb(tot.ws)}MB commit=${mb(tot.commit)}MB | ${parts.join(" ")}`;
}

const child = spawn(process.execPath, [run, ...process.argv.slice(2)], { stdio: ["ignore", "pipe", "pipe"] });
let buf = "";
let chain = Promise.resolve();
const onData = (chunk) => {
  buf += chunk;
  const lines = buf.split("\n");
  buf = lines.pop();
  for (const line of lines) {
    console.log(line);
    if (/^(PASS|PARTIAL|FAIL)\s/.test(line)) chain = chain.then(() => { try { console.log(sampleTree(child.pid)); } catch (e) { console.log(`  TREE sample failed: ${e.message}`); } });
  }
};
child.stdout.setEncoding("utf8").on("data", onData);
child.stderr.setEncoding("utf8").on("data", onData);
child.on("close", async (code) => { await chain; console.log(`judge exit ${code}`); process.exit(code ?? 2); });
