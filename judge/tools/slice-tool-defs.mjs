// Records the reference daemon's own definitions (name, description, input schema) of the two loom-tasks tools the Rust slice serves.
// Usage: node judge/tools/slice-tool-defs.mjs [outFile]   (default crates/loom-mcp/assets/tools.json)
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, REPO_ROOT } from "../lib/daemon.mjs";
import { Api, McpClient } from "../lib/client.mjs";
import { gitRepo, must, startSession } from "./slice-lib.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: node judge/tools/slice-tool-defs.mjs [outFile] [--help]" });

const out = path.resolve(process.argv[2] ?? path.join(REPO_ROOT, "crates", "loom-mcp", "assets", "tools.json"));
const SERVED = ["tasks_get", "tasks_list"];

const repo = gitRepo();
const d = await new DaemonProcess().start();
try {
  const api = new Api(d);
  const project = must(await api.post("/api/projects", { name: "tool-defs", repoPath: repo }), 201, "project");
  const agent = must(await api.post(`/api/projects/${project.id}/agents`, { name: "tool-defs-agent" }), 201, "agent");
  const sess = await startSession(d, api, agent.id);
  const mcp = new McpClient(sess.boot.mcpServers["loom-tasks"], sess.boot.mcpToken);
  await mcp.init();
  const all = await mcp.listTools();
  for (const name of SERVED) if (!all.some((t) => t.name === name)) throw new Error(`${name} missing from the reference tools/list`);
  // the reference daemon's own listing order is kept
  const defs = all.filter((t) => SERVED.includes(t.name)).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(defs, null, 2) + "\n");
  console.log(`wrote ${defs.length} of ${all.length} reference tools to ${out}`);
} finally {
  await d.stop();
  fs.rmSync(repo, { recursive: true, force: true });
}
