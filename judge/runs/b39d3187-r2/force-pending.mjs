// Copies packages/daemon/dist to packages/daemon/.judge-mutant-forcepending and gives both merge attaches a 0 ms sync wait, so every merge_batch / worker_merge_confirm answers pending.
import fs from "node:fs";
import path from "node:path";
const daemon = path.resolve(import.meta.dirname, "..", "..", "..", "packages", "daemon");
const out = path.join(daemon, ".judge-mutant-forcepending");
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(daemon, "dist"), out, { recursive: true });
const file = path.join(out, "sessions", "service.js");
let text = fs.readFileSync(file, "utf8");
const edits = [['this.pendingOps.attach(batchKey, "merge", managerSessionId, this.syncAttachBudgetMs,', 'this.pendingOps.attach(batchKey, "merge", managerSessionId, 0,'], ['this.pendingOps.attach(key, "merge", managerSessionId, this.syncAttachBudgetMs,', 'this.pendingOps.attach(key, "merge", managerSessionId, 0,']];
for (const [a, b] of edits) { if (text.split(a).length !== 2) throw new Error(`expected exactly one ${a}`); text = text.replace(a, b); }
fs.writeFileSync(file, text);
console.log(`force-pending dist at ${out}`);
