// The tools a full judge run executes before any scenario (run.mjs does this itself, but a shard skips it): run once per OS by chunk 0.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preRunTools } from "../lib/pre-run.mjs";

const tools = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools");
let failed = 0;
for (const tool of preRunTools({})) {
  const r = spawnSync(process.execPath, [path.join(tools, tool)], { encoding: "utf8" });
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  console.log(`PREFLIGHT ${tool} exit=${r.status}`);
  if (r.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
