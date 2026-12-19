// node ids-of.mjs <scenario file names...>: the scenario ids defined in those files (checked against `run.mjs --list`), comma-joined, for --filter.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..", "..");
const listed = new Set(spawnSync(process.execPath, [path.join(root, "run.mjs"), "--list"], { encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.split("\t")[0]));
const ids = [];
for (const f of process.argv.slice(2)) {
  const text = fs.readFileSync(path.join(root, "scenarios", f), "utf8");
  const found = [...text.matchAll(/\b(?:S|own)\(\s*"([^"]+)"/g)].map((m) => m[1]).filter((id) => listed.has(id));
  if (!found.length) console.error(`no scenario ids found in ${f}`);
  ids.push(...found);
}
console.log([...new Set(ids)].join(","));
