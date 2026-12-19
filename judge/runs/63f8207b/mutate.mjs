// Runs the source mutants of card 63f8207b one at a time inside an extracted tree, on the box (the cargo-test mode of judge/runs/5e4b0230/mutate.mjs, with a
// hard time limit on every cargo run: a mutant that spins is stopped with its whole process group instead of orphaning a test binary).
//
//   node judge/runs/63f8207b/mutate.mjs <spec.json> [id ...]     (cwd = the tree root; no ids = every mutant in the spec)
//
// A mutant is `{id, name, file, old, new, crate, filter}`: `old` must occur EXACTLY once in `file` (else BAD-SPEC, nothing run) and is replaced by `new`.
// Per distinct (crate, filter) a CONTROL run of the unmutated tree must run tests and fail none. Then per mutant: mutate, one targeted `cargo test`,
// restore from the saved text, verify the sha256 matches the original. KILLED needs a failing test; a build error is MISBUILT, no tests is NO-TESTS-RAN,
// a time-out is TIMED-OUT, and none of the three counts as a kill.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

const LIMIT_SECONDS = "1200";
const [specPath, ...wanted] = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
const chosen = wanted.length ? wanted.map((id) => spec.find((m) => m.id === id) ?? { id, missing: true }) : spec;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const say = (...a) => console.log(...a);

function cargoTest(crate, filter) {
  const args = ["-k", "20", LIMIT_SECONDS, "nice", "-n", "10", "cargo", "test", "-j", "4", "--locked", "-p", crate, "--lib", filter, "--", "--test-threads=4"];
  const r = spawnSync("timeout", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  let ran = 0;
  let failed = 0;
  for (const m of out.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed/gm)) {
    ran += Number(m[1]) + Number(m[2]);
    failed += Number(m[2]);
  }
  return { out, ran, failed, timedOut: r.status === 124 || r.status === 137, misbuilt: /could not compile|^error\[/m.test(out) };
}

const controlled = new Set();
for (const m of chosen) {
  if (m.missing) {
    say(`${m.id} NO-SUCH-MUTANT`);
    continue;
  }
  const key = `${m.crate} ${m.filter}`;
  if (!controlled.has(key)) {
    controlled.add(key);
    const c = cargoTest(m.crate, m.filter);
    say(`== control (unmutated): ${key}  ran=${c.ran} failed=${c.failed}`);
    if (!(c.ran > 0 && c.failed === 0 && !c.misbuilt && !c.timedOut)) {
      say(c.out.split("\n").slice(-25).join("\n"));
      say("CONTROL-FAILED");
      process.exit(4);
    }
  }
  const original = fs.readFileSync(m.file, "utf8");
  const count = original.split(m.old).length - 1;
  say(`== ${m.id} ${m.name}  file=${m.file}  filter=${m.filter}`);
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
    r = cargoTest(m.crate, m.filter);
  } finally {
    fs.writeFileSync(m.file, original);
  }
  if (sha(fs.readFileSync(m.file, "utf8")) !== before) say(`RESTORE-MISMATCH ${m.file}`);
  if (r.timedOut) say(`${m.id} TIMED-OUT after ${LIMIT_SECONDS}s`);
  else if (r.misbuilt) say(`${m.id} MISBUILT`, r.out.split("\n").filter((l) => /^error/.test(l)).slice(0, 3).join(" | "));
  else if (r.ran === 0) say(`${m.id} NO-TESTS-RAN`);
  else if (r.failed > 0) {
    say(`${m.id} KILLED ran=${r.ran} failed=${r.failed}`);
    for (const l of r.out.split("\n").filter((x) => /^test .* FAILED/.test(x)).slice(0, 3)) say(l.slice(0, 200));
    for (const l of r.out.split("\n").filter((x) => /panicked at|^\s+(left|right):/.test(x)).slice(0, 4)) say(l.slice(0, 300));
  } else say(`${m.id} SURVIVED ran=${r.ran}`);
}
