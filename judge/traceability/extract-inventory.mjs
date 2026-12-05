#!/usr/bin/env node
// Enumerates the reference daemon's REST routes and MCP tools from its TypeScript source (never from a doc count).
//   node judge/traceability/extract-inventory.mjs <path to packages/daemon/src>
// Writes routes.tsv and tools.tsv next to this file. Re-run only against the frozen v0.32.0 tree.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: extract-inventory.mjs <packages/daemon/src> [--help]\nRewrites routes.tsv and tools.tsv next to this file." });
const here = path.dirname(fileURLToPath(import.meta.url));
const src = process.argv[2];
if (!src || !fs.existsSync(path.join(src, "gateway", "server.ts"))) { console.error("usage: extract-inventory.mjs <packages/daemon/src>"); process.exit(2); }

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const read = (rel) => fs.readFileSync(path.join(src, rel), "utf8");

const routes = [];
const ROUTE = /\bapp\.(get|post|put|patch|delete|all)\s*(?:<(?:[^<>()]|<[^<>]*>)*>)?\(\s*(["'`])(\/[^"'`]*)\2/g;
for (const file of ["gateway/server.ts", "webhooks/ingress.ts"]) {
  const text = read(file);
  const re = file.startsWith("webhooks") ? /\b\w+\.(get|post|put|patch|delete|all)\s*(?:<(?:[^<>()]|<[^<>]*>)*>)?\(\s*(["'`])(\/[^"'`]*)\2/g : ROUTE;
  for (const m of text.matchAll(re)) routes.push([m[1].toUpperCase(), m[3], file, lineOf(text, m.index)]);
}

const SERVER_OF = { "server.ts": "loom-tasks", "decisions.ts": "loom-tasks", "orchestration.ts": "loom-orchestration", "platform.ts": "loom-platform", "setup.ts": "loom-setup", "operator.ts": "loom-operator", "run.ts": "loom-run", "audit.ts": "loom-audit", "user-audit.ts": "loom-user-audit" };
const tools = [];
const TOOL = /\bserver\.registerTool\(\s*(["'`])([a-z][a-z0-9_]*)\1/g;
for (const f of fs.readdirSync(path.join(src, "mcp")).filter((x) => x.endsWith(".ts"))) {
  const text = read(`mcp/${f}`);
  for (const m of text.matchAll(TOOL)) {
    const line = lineOf(text, m.index);
    let servers = [SERVER_OF[f]];
    // shared registrars: repo-read has an audit variant (first three tools) and a user-audit variant (the scoped three);
    // transcript-read is registered by both audit routers.
    if (f === "repo-read.ts") servers = [line < 400 ? "loom-audit" : "loom-user-audit"];
    if (f === "transcript-read.ts") servers = ["loom-audit", "loom-user-audit"];
    if (!servers[0]) continue;
    for (const s of servers) tools.push([s, m[2], `mcp/${f}`, line]);
  }
}
const cap = read("companion/capabilities.ts");
for (const m of cap.matchAll(TOOL)) tools.push(["loom-companion", m[2], "companion/capabilities.ts", lineOf(cap, m.index)]);

const dup = (rows, key) => { const seen = new Set(); for (const r of rows) { const k = key(r); if (seen.has(k)) console.error(`note: duplicate registration site ${k}`); seen.add(k); } };
dup(routes, (r) => `${r[0]} ${r[1]}`);
dup(tools, (r) => `${r[0]}:${r[1]}`);
const out = (name, header, rows) => fs.writeFileSync(path.join(here, name), [header, ...rows.map((r) => r.join("\t"))].join("\n") + "\n");
out("routes.tsv", "method\tpath\tfile\tline", routes);
out("tools.tsv", "server\ttool\tfile\tline", tools);
console.log(`${routes.length} route registrations, ${tools.length} (server,tool) pairs`);
