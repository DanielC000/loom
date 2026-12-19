#!/usr/bin/env node
// Fails (exit 1) for every scenario that shares its shard's daemon (not `own`) and writes the daemon-wide platform config: the write is never undone, so every
// later scenario in the shard reads it, and a scenario asserting the empty override (`rest-platform-config`) goes red whenever a shard rebalance puts it after the writer.
// The fix for a hit is `own(` (no restore is recognised: nothing proves a restore reaches the prior value).
//   node judge/tools/check-shared-platform-config.mjs
// Limits (SOURCE text of each scenario's run function, so every one errs toward under-reporting):
//  - a write is a literal `.patch/.put/.post/.del("/api/platform/config...")` call or a call to a lib helper named in HELPER_WRITERS; a path held in a variable is not seen;
//  - a helper reached only through another helper is not seen; a new lib file that writes platform config fails until it is named in HELPER_WRITERS;
//  - it reads only the platform config, not other daemon-wide state.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.join(here, "..", "lib");
const WRITE = /\.(?:patch|put|post|del)\(\s*[`"']\/api\/platform\/config/;
export const HELPER_WRITERS = { "remote.mjs": ["startRemote"], "scheduler-budget.mjs": ["capped"] };

/** The ids of the shared scenarios in `scenarios` whose run function writes the platform config directly or through a named helper. */
export function sharedWriters(scenarios, helpers = Object.values(HELPER_WRITERS).flat()) {
  return scenarios.filter((s) => !s.own && (WRITE.test(s.run.toString()) || helpers.some((h) => new RegExp(`\\b${h}\\(`).test(s.run.toString())))).map((s) => s.id);
}

/** Lib files that write the platform config but are not named in HELPER_WRITERS. */
export function unnamedLibWriters(files, read = (f) => fs.readFileSync(path.join(libDir, f), "utf8")) {
  return files.filter((f) => WRITE.test(read(f)) && !(f in HELPER_WRITERS));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const control = [
    { id: "control-shared-writer", own: false, run: async (c) => { await c.api.patch("/api/platform/config", { maxConcurrentGates: 1 }); } },
    { id: "control-own-writer", own: true, run: async (c) => { await c.api.patch("/api/platform/config", { maxConcurrentGates: 1 }); } },
    { id: "control-shared-helper", own: false, run: async (c) => { await capped(c, {}); } },
    { id: "control-shared-reader", own: false, run: async (c) => { await c.api.get("/api/platform/config"); } },
  ];
  const seen = sharedWriters(control);
  if (JSON.stringify(seen) !== JSON.stringify(["control-shared-writer", "control-shared-helper"])) { console.error(`check-shared-platform-config: the detector is broken, it flagged ${JSON.stringify(seen)}`); process.exit(1); }
  const scenarioDir = path.join(here, "..", "scenarios");
  const all = [];
  for (const f of fs.readdirSync(scenarioDir).filter((x) => x.endsWith(".mjs")).sort()) all.push(...(await import(pathToFileURL(path.join(scenarioDir, f)).href)).default);
  const bad = sharedWriters(all);
  const unnamed = unnamedLibWriters(fs.readdirSync(libDir).filter((x) => x.endsWith(".mjs")));
  for (const id of bad) console.error(`shared scenario writes the platform config (make it own): ${id}`);
  for (const f of unnamed) console.error(`lib/${f} writes the platform config but is not named in HELPER_WRITERS`);
  if (bad.length || unnamed.length) process.exit(1);
  console.log(`check-shared-platform-config: ${all.filter((s) => !s.own).length} shared scenarios, none writes the platform config`);
}
