// Opt-in (JUDGE_CAPTURE_LEGACY_DB=<dir>): copies the daemon's DB file the moment before a RESTART boots over it, which for the db-legacy-* scenarios is the
// older-release shape the scenario just wrote. `judge/tools/store-migration-compare.mjs --fixtures <dir>` boots each copy through both stores.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentScenarioId } from "./coverage.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const inside = (parent, child) => !path.relative(parent, child).startsWith("..") && !path.isAbsolute(path.relative(parent, child));

export function captureLegacyDb(loomHome) {
  const dir = process.env.JUDGE_CAPTURE_LEGACY_DB;
  const source = path.join(loomHome, "loom.db");
  if (!dir || !fs.existsSync(source)) return;
  if (inside(repoRoot, path.resolve(dir))) {
    console.error(`JUDGE_CAPTURE_LEGACY_DB=${dir} is inside the repo (${repoRoot}); a captured DB must never be committable. Pick a directory outside it.`);
    process.exit(2);
  }
  fs.mkdirSync(dir, { recursive: true });
  const id = currentScenarioId() ?? "unscoped";
  let n = 0;
  while (fs.existsSync(path.join(dir, `${id}.${n}.db`))) n++;
  fs.copyFileSync(source, path.join(dir, `${id}.${n}.db`));
}
