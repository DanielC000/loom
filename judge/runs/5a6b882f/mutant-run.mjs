// node judge/runs/5a6b882f/mutant-run.mjs <mutant id>   (cwd = the tree root, on the box)
// Applies ONE mutant of mutants.json (its `old` must occur exactly once in `file`), runs the mutant's cargo test filter and prints the FULL test output,
// so the log shows each failing test with its assertion message, then restores the file and checks its sha256. Exit 0 only when at least one test
// FAILED at run time and the build did not fail; a build error, no test run, or all tests passing is exit 1.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const id = process.argv[2];
const spec = JSON.parse(fs.readFileSync("judge/runs/5a6b882f/mutants.json", "utf8")).find((m) => m.id === id);
if (!spec) {
  console.log(`${id} NO-SUCH-MUTANT`);
  process.exit(2);
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const original = fs.readFileSync(spec.file, "utf8");
// A tree unpacked with `eol=crlf` has CRLF files; the spec's own line breaks follow the file's.
if (original.includes("\r\n")) {
  spec.old = spec.old.replaceAll("\n", "\r\n");
  spec.new = spec.new.replaceAll("\n", "\r\n");
}
if (original.split(spec.old).length - 1 !== 1) {
  console.log(`${id} BAD-SPEC: old occurs ${original.split(spec.old).length - 1} times`);
  process.exit(2);
}
console.log(`== ${spec.id} ${spec.name}\nfile ${spec.file}\n-  ${spec.old}\n+  ${spec.new}\n`);
fs.writeFileSync(spec.file, original.replace(spec.old, () => spec.new));
let out = "";
try {
  const r = spawnSync("nice", ["-n", "10", "cargo", "test", "-j", "4", "--locked", "-p", spec.crate, "--lib", spec.filter, "--", "--test-threads=4"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
} finally {
  fs.writeFileSync(spec.file, original);
}
console.log(out.split("\n").filter((l) => !/^\s+(Compiling|Checking)\b/.test(l)).join("\n"));
const restored = sha(fs.readFileSync(spec.file, "utf8")) === sha(original);
let ran = 0;
let failed = 0;
for (const m of out.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed/gm)) {
  ran += Number(m[1]) + Number(m[2]);
  failed += Number(m[2]);
}
const misbuilt = /could not compile|^error\[E\d+\]/m.test(out);
const killed = restored && !misbuilt && ran > 0 && failed > 0;
console.log(`\nRESTORED=${restored} MISBUILT=${misbuilt} RAN=${ran} FAILED=${failed}\n${spec.id} ${killed ? "KILLED" : "NOT-KILLED"}`);
process.exit(killed ? 0 : 1);
