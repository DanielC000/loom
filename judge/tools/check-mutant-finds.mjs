#!/usr/bin/env node
// Pre-run check of a whole judge run: every mutant's find, platform-tagged or not, matches the reference dist exactly once.
// A reference sync that moves the source leaves a stale find (0 or 2 matches) that no judge run would notice until a mutant run.
// Exit 0: all unique (or no dist built to check against); 2: a non-unique find, named by run-mutants' own message.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "..", "mutants", "run-mutants.mjs");
const dist = path.join(here, "..", "..", "packages", "daemon", "dist", "index.js");
if (!fs.existsSync(dist)) {
  console.error("!!! check-mutant-finds: SKIPPED !!! NO MUTANT FIND WAS CHECKED: the built reference dist packages/daemon/dist/index.js does not exist (run `pnpm build` first)");
  process.exit(0);
}
const r = spawnSync(process.execPath, [runner, "--check-finds"], { encoding: "utf8" });
process.stdout.write(r.stdout ?? "");
process.stderr.write(r.stderr ?? "");
process.exit(r.status === 0 ? 0 : 2);
