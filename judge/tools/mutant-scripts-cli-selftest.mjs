#!/usr/bin/env node
// Self-test of the argument front door of the mutant scripts that do real work (confirm-kills, run-independent, slice-fixture, slice-tool-defs): --help/-h prints usage and exits 0, an unknown flag exits 2,
// and neither spawns a run nor touches a file. confirm-kills runs as a COPY in a scratch dir beside a fake run-independent that records every spawn, so a regression cannot start a real mutant run
// or write the real independent-confirmations.json.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const mutants = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mutants");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcli-"));
let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };

for (const f of ["confirm-kills.mjs", "script-args.mjs"]) if (fs.existsSync(path.join(mutants, f))) fs.copyFileSync(path.join(mutants, f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, "independent-report.json"), JSON.stringify([{ id: "i01-sentinel", class: "assertion", scenario: "s1" }]));
const confirmations = path.join(tmp, "independent-confirmations.json");
const sentinel = `${JSON.stringify([{ kind: "mutated", mutant: "i99", scenario: "old", run: 1, class: "assertion" }], null, 1)}\n`;
const spawned = path.join(tmp, "spawned.log");
fs.writeFileSync(path.join(tmp, "run-independent.mjs"), `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(spawned)}, "spawn\\n");\n`);

const run = (...a) => spawnSync(process.execPath, [path.join(tmp, "confirm-kills.mjs"), ...a, "--scratch", tmp], { encoding: "utf8", timeout: 60000 });
const untouched = () => fs.readFileSync(confirmations, "utf8") === sentinel && !fs.existsSync(spawned);
const reset = () => { fs.writeFileSync(confirmations, sentinel); fs.rmSync(spawned, { force: true }); };

try {
  reset();
  const help = run("--help");
  t("confirm-kills --help prints usage and exits 0", help.status === 0 && /usage: node judge\/mutants\/confirm-kills\.mjs/.test(help.stdout));
  t("confirm-kills --help leaves independent-confirmations.json byte-identical and spawns no run", untouched());

  reset();
  const short = run("-h");
  t("confirm-kills -h is --help", short.status === 0 && /usage:/.test(short.stdout) && untouched());

  reset();
  const bogus = run("--bogus");
  t("confirm-kills with an unknown flag exits 2 with the usage on stderr", bogus.status === 2 && bogus.stderr.includes("unknown argument: --bogus") && /usage:/.test(bogus.stderr));
  t("an unknown flag leaves the file byte-identical and spawns no run", untouched());

  reset();
  const bad = run("--budget-secs", "5", "--no-such");
  t("an unknown flag after known ones is still refused", bad.status === 2 && untouched());

  reset();
  for (const eqForm of ["--only=i01", "--budget-secs=60", "--scratch=x"]) {
    reset();
    const eq = run(eqForm);
    t(`${eqForm} (a value flag the script does not parse with '=') exits 2, spawns nothing, leaves the file byte-identical`, eq.status === 2 && eq.stderr.includes(`unknown argument: ${eqForm}`) && untouched());
  }

  const front = (spec, ...a) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { refuseUnknownFlags } from ${JSON.stringify(pathToFileURL(path.join(tmp, "script-args.mjs")).href)}; refuseUnknownFlags(${JSON.stringify(a)}, { usage: "u", ...${spec} });`], { encoding: "utf8", timeout: 60000 });
  const runIndependentSpec = JSON.stringify({ value: ["--only", "--report", "--confirm"], eq: ["--confirm"] });
  t("control: a flag declared in eq still accepts the '=' form (--confirm=off)", front(runIndependentSpec, "--confirm=off").status === 0);
  t("run-independent-shaped spec: --report=x is refused while --confirm=off is accepted", front(runIndependentSpec, "--report=x").status === 2 && front(runIndependentSpec, "--only=x").status === 2);

  reset();
  const ok = spawnSync(process.execPath, [path.join(tmp, "confirm-kills.mjs"), "--only", "i01", "--scratch", tmp], { encoding: "utf8", timeout: 60000, env: { ...process.env, JUDGE_CONFIRM_MIN_FREE_GB: "0" } });
  t("control: valid flags still reach the spawn (the fake runner is seen, so the checks above could have caught one)", ok.status !== 2 && fs.existsSync(spawned) && fs.readFileSync(confirmations, "utf8") !== sentinel);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

for (const f of ["mutants/run-independent.mjs", "tools/slice-fixture.mjs", "tools/slice-tool-defs.mjs"]) {
  const src = fs.readFileSync(path.join(mutants, "..", f), "utf8");
  t(`${f} calls refuseUnknownFlags before any work (source check; the script is not run)`, /refuseUnknownFlags\(/.test(src) && src.indexOf("refuseUnknownFlags(") < src.search(/new DaemonProcess|spawnSync\(process\.execPath|gitRepo\(\)|readReport\(\)|readFileSync\(|existsSync\(|writeFileSync\(/));
}

console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
