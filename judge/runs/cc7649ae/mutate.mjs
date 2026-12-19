// Runs source mutants of card cc7649ae one at a time inside an extracted tree, on the box.
//
//   node judge/runs/cc7649ae/mutate.mjs <spec.json> [id ...]     (cwd = the tree root; no ids = every mutant in the spec)
//
// A mutant is `{id, name, file, old, new, crate, filter}`: `old` must occur EXACTLY once in `file` (else BAD-SPEC, nothing run) and is replaced by `new`.
// Per distinct (crate, filter) a CONTROL run of the unmutated tree must run tests and fail none. Then per mutant: mutate, one targeted
// `cargo test`, restore from the saved text, verify the sha256 matches the original. KILLED needs a failing test; a build error is MISBUILT, no tests
// is NO-TESTS-RAN, and neither counts as a kill.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const [specPath, ...wanted] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
const chosen = wanted.length ? wanted.map((id) => spec.find((m) => m.id === id) ?? { id, missing: true }) : spec;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const say = (...a) => console.log(...a);

function cargoTest(crate, filter, integrationTest) {
  const target = integrationTest ? ["--test", integrationTest] : ["--lib"];
  const args = ["-n", "10", "cargo", "test", "-j", "4", "--locked", "-p", crate, ...target, filter, "--", "--test-threads=4"];
  const r = spawnSync("nice", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  let ran = 0;
  let failed = 0;
  for (const m of out.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed/gm)) {
    ran += Number(m[1]) + Number(m[2]);
    failed += Number(m[2]);
  }
  return { out, ran, failed, misbuilt: /could not compile|^error\[/m.test(out) };
}

// A scenario-level mutant carries `scenarios` (comma-separated exact ids): the daemon binary is rebuilt from the mutated source and exactly those judge
// scenarios run against it. KILLED needs one of them to print `FAIL  <id>`; a scenario that printed neither PASS nor FAIL did not run.
function judgeRun(ids) {
  const big = { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 };
  const built = spawnSync("nice", ["-n", "10", "cargo", "build", "-j", "4", "--locked", "-p", "loom"], big);
  const buildOut = `${built.stdout ?? ""}${built.stderr ?? ""}`;
  if (built.status !== 0) return { out: buildOut, ran: 0, failed: 0, misbuilt: true };
  const env = { ...process.env, JUDGE_DAEMON_CMD: `${process.cwd()}/target/debug/loom`, JUDGE_TARGET: "rust" };
  const run = spawnSync("nice", ["-n", "10", "node", "judge/run.mjs", "--scenario-id", ids], { ...big, env });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const list = ids.split(",");
  const verdict = (id) => out.split("\n").find((l) => l.startsWith(`PASS  ${id}  `) || l.startsWith(`FAIL  ${id}  `));
  const ran = list.filter((id) => verdict(id)).length;
  const failed = list.filter((id) => verdict(id)?.startsWith("FAIL")).length;
  return { out, ran, failed, misbuilt: false };
}

const controlled = new Set();
for (const m of chosen) {
  if (m.missing) {
    say(`${m.id} NO-SUCH-MUTANT`);
    continue;
  }
  const key = m.scenarios ? `scenarios ${m.scenarios}` : `${m.crate} ${m.test ?? "lib"} ${m.filter}`;
  const test = () => (m.scenarios ? judgeRun(m.scenarios) : cargoTest(m.crate, m.filter, m.test));
  if (!controlled.has(key)) {
    controlled.add(key);
    const c = test();
    say(`== control (unmutated): ${key}  ran=${c.ran} failed=${c.failed}`);
    if (!(c.ran > 0 && c.failed === 0 && !c.misbuilt)) {
      say(c.out.split("\n").slice(-25).join("\n"));
      say("CONTROL-FAILED");
      process.exit(4);
    }
  }
  const original = fs.readFileSync(m.file, "utf8");
  const count = original.split(m.old).length - 1;
  say(`== ${m.id} ${m.name}  file=${m.file}  ${m.scenarios ? `scenarios=${m.scenarios}` : `filter=${m.filter}`}`);
  say(`-  ${m.old}`);
  say(`+  ${m.new}`);
  if (count !== 1) {
    say(`${m.id} BAD-SPEC old occurs ${count} times`);
    continue;
  }
  const before = sha(original);
  fs.writeFileSync(m.file, original.replace(m.old, () => m.new));
  let r;
  try {
    r = test();
  } finally {
    fs.writeFileSync(m.file, original);
  }
  if (sha(fs.readFileSync(m.file, "utf8")) !== before) say(`RESTORE-MISMATCH ${m.file}`);
  if (r.misbuilt) say(`${m.id} MISBUILT`, r.out.split("\n").filter((l) => /^error/.test(l)).slice(0, 3).join(" | "));
  else if (r.ran === 0) say(`${m.id} NO-TESTS-RAN`);
  else if (r.failed > 0) {
    say(`${m.id} KILLED ran=${r.ran} failed=${r.failed}`);
    for (const l of r.out.split("\n").filter((x) => /^test .* FAILED|^FAIL  /.test(x)).slice(0, 3)) say(l.slice(0, 200));
    for (const l of r.out.split("\n").filter((x) => /panicked at|^\s+(left|right):|^\s+x /.test(x)).slice(0, 4)) say(l.slice(0, 300));
  } else say(`${m.id} SURVIVED ran=${r.ran}`);
}
