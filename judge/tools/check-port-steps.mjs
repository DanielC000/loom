// Fails (exit 1) when judge/port-steps.json or a per-step count in docs/port-order.md is out of date, or a scenario cannot be classified.
// A pre-run tool (lib/pre-run.mjs) takes no arguments, so this runs the classifier's own --check.
import { spawnSync } from "node:child_process";
import path from "node:path";

const classifier = path.join(import.meta.dirname, "..", "traceability", "scenario-step.mjs");
const r = spawnSync(process.execPath, [classifier, "--check"], { stdio: "inherit" });
process.exit(r.status ?? 2);
