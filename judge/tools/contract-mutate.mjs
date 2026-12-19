// Usage: node judge/tools/contract-mutate.mjs <mutant id|list> [--root <tree>]
// Applies ONE mutant of the contract card (35131caa) to a copy of the tree's file, prints the base sha, the exact replacement and the test run, then restores the file.
// The tree is a `git archive` of a committed sha with that sha in its BASE_SHA file. A mutant counts as killed when the run ends red.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MUTANTS = {
  m1: { file: "crates/loom-contract/src/config/types.rs", from: "    pub rate_limit: RateLimitConfig,\n    pub watchers: WatcherConfig,", to: "    pub watchers: WatcherConfig,\n    pub rate_limit: RateLimitConfig,", pkg: "loom-contract", note: "served platform key order" },
  m2: { file: "crates/loom-contract/src/config/env.rs", from: "n.max(WATCHER_FLOOR_MS)", to: "n.max(1000.0)", pkg: "loom-contract", note: "watcher floor" },
  m3: { file: "crates/loom-contract/src/config/env.rs", from: ".filter(|n| *n > 0.0)", to: ".filter(|n| *n >= 0.0)", pkg: "loom-contract", note: "update check drops zero" },
  m4: { file: "crates/loom-contract/src/config/env.rs", from: 'r != "0"', to: 'r != "false"', pkg: "loom-contract", note: "gate retry flag text" },
  m5: { file: "crates/loom-contract/src/config/types.rs", from: "startup_mode_cycles: JsNumber = n(2.0)", to: "startup_mode_cycles: JsNumber = n(3.0)", pkg: "loom-contract", note: "a platform default" },
  m6: { file: "crates/loom-contract/src/maybe.rs", from: "None => Maybe::Null,", to: "None => Maybe::Absent,", pkg: "loom-contract", note: "null read as absent" },
  m7: { file: "crates/loom-contract/src/number.rs", from: "v.abs() < 9_007_199_254_740_992.0", to: "v.abs() <= 9_007_199_254_740_992.0", pkg: "loom-contract", note: "2^53 boundary" },
  m8: { file: "crates/loom-contract/src/enums.rs", from: "other => Self::Other(other.to_owned())", to: "other => Self::Other(String::new())", pkg: "loom-contract", note: "open enum loses the value" },
  m9: { file: "crates/loom-contract/src/config/env.rs", from: "(3_600_000.0, 86_400_000.0)", to: "(3_600_000.0, 1.0e18)", pkg: "loom-contract", note: "update check ceiling gone" },
  m10: { file: "crates/loom-contract/src/config/resolve.rs", from: "obsidian.path.as_deref().filter(|p| !p.is_empty())", to: "obsidian.path.as_deref()", pkg: "loom-contract", note: "obsidian empty-path filter dropped" },
  m11: { file: "crates/loom-contract/src/config/types.rs", from: ".entries(self.0.keys().map(|k| (k, &MASK)))", to: ".entries(self.0.iter())", pkg: "loom-contract", note: "SessionEnv Debug unmasked" },
  m12: { file: "crates/loom-contract/src/config/types.rs", from: '.field("url", &MASK)', to: '.field("url", &self.url)', pkg: "loom-contract", note: "AlertWebhook Debug unmasked" },
  m13: { file: "crates/loom-gateway/src/error.rs", from: "ErrorKind::Cancelled => (StatusCode::SERVICE_UNAVAILABLE", to: "ErrorKind::Cancelled => (StatusCode::CONFLICT", pkg: "loom-gateway", note: "Cancelled maps to 409" },
};

const [id, ...rest] = process.argv.slice(2);
if (id === "list") {
  for (const [k, m] of Object.entries(MUTANTS)) console.log(`${k} ${m.pkg} ${m.note}`);
  process.exit(0);
}
const root = path.resolve(rest[0] === "--root" ? rest[1] : ".");
const m = MUTANTS[id];
if (!m) {
  console.error(`unknown mutant ${id}`);
  process.exit(2);
}
const target = path.join(root, m.file);
const original = fs.readFileSync(target, "utf8");
const eol = (text) => (original.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text);
const [from, to] = [eol(m.from), eol(m.to)];
if (original.split(from).length !== 2) {
  console.error(`mutant ${id}: the replaced text must occur exactly once in ${m.file}`);
  process.exit(2);
}
console.log(`BASE_SHA=${fs.readFileSync(path.join(root, "BASE_SHA"), "utf8").trim()}`);
console.log(`MUTANT ${id}: ${m.note}`);
console.log(`FILE ${m.file}`);
for (const line of m.from.split("\n")) console.log(`- ${line}`);
for (const line of m.to.split("\n")) console.log(`+ ${line}`);
fs.writeFileSync(target, original.replace(from, () => to));
let status = 1;
try {
  const run = spawnSync("cargo", ["test", "-p", m.pkg, "-j", "4"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const text = `${run.stdout}${run.stderr}`;
  const red = text.split("\n").filter((l) => /FAILED|panicked|error(\[|:)/.test(l));
  console.log(`RED LINES (${red.length}):`);
  for (const l of red.slice(0, 12)) console.log(l);
  console.log(`CARGO_EXIT=${run.status}`);
  console.log(run.status === 0 ? `MUTANT ${id} SURVIVED` : `MUTANT ${id} KILLED`);
  status = run.status === 0 ? 1 : 0;
} finally {
  fs.writeFileSync(target, original);
}
process.exit(status);
