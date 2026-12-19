#!/usr/bin/env node
// Self-test of check-mutant-finds.mjs, the pre-run check of a whole judge run: it runs on a scratch copy of the judge beside a stand-in dist and a planted mutant list,
// never the real tree, and must refuse a stale find (0 matches) and a doubled one, platform-tagged or not, and pass a unique one.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preRunTools } from "../lib/pre-run.mjs";

const judgeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const t = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` :: ${detail}`}`); if (!ok) failures++; };

t("a full unfiltered run checks the mutant finds, after its own selftest", (() => { const full = preRunTools({}); return full.indexOf("check-mutant-finds-selftest.mjs") >= 0 && full.indexOf("check-mutant-finds.mjs") > full.indexOf("check-mutant-finds-selftest.mjs"); })());
t("a filtered run, a scenario-id run and a shard child do not", ![{ filter: "x" }, { scenarioId: "x" }, { shard: "1/2" }].some((o) => preRunTools(o).includes("check-mutant-finds.mjs")));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cmfst-"));
try {
  const sj = path.join(scratch, "judge");
  fs.mkdirSync(path.join(sj, "mutants"), { recursive: true });
  fs.mkdirSync(path.join(sj, "fixtures"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "package.json"), path.join(sj, "package.json"));
  fs.cpSync(path.join(judgeDir, "lib"), path.join(sj, "lib"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "tools"), path.join(sj, "tools"), { recursive: true });
  fs.cpSync(path.join(judgeDir, "fixtures", "mutant-verdict"), path.join(sj, "fixtures", "mutant-verdict"), { recursive: true });
  for (const f of ["cli.mjs", "run-mutants.mjs", "verdict.mjs", "classify.mjs", "confirm.mjs"]) fs.cpSync(path.join(judgeDir, "mutants", f), path.join(sj, "mutants", f));
  const dist = path.join(scratch, "packages", "daemon", "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "a.js"), "function one() { guard(); }\nfunction two() { guard(); }\n");
  const useMutants = (list) => fs.writeFileSync(path.join(sj, "mutants", "mutants.mjs"), `export default ${JSON.stringify(list)};\n`);
  const check = () => spawnSync(process.execPath, [path.join(sj, "tools", "check-mutant-finds.mjs")], { encoding: "utf8" });

  useMutants([{ id: "m1", file: "a.js", find: "function two() { guard();", replace: "" }]);
  const noDist = check();
  t("with no built dist the check exits 0 but says SKIPPED loudly on stderr, naming that no find was checked and the expected dist path", noDist.status === 0 && /!!! check-mutant-finds: SKIPPED !!!/.test(noDist.stderr) && /NO MUTANT FIND WAS CHECKED/.test(noDist.stderr) && noDist.stderr.includes("packages/daemon/dist/index.js"), `${noDist.status} ${noDist.stderr}`);

  fs.writeFileSync(path.join(dist, "index.js"), "");
  const ok = check();
  t("a unique find passes with exit 0", ok.status === 0 && /every find matches exactly once/.test(ok.stdout), `${ok.status} ${ok.stderr}`);

  useMutants([{ id: "m2-stale", file: "a.js", find: "function gone() { guard();", replace: "" }]);
  const stale = check();
  t("a planted stale find (0 matches) exits 2 naming the mutant", stale.status === 2 && /NON-UNIQUE FIND m2-stale: 0 match\(es\) in a\.js/.test(stale.stderr), `${stale.status} ${stale.stderr}`);

  useMutants([{ id: "m3-doubled", file: "a.js", find: "{ guard(); }", replace: "" }]);
  const doubled = check();
  t("a planted doubled find (2 matches) exits 2 naming the mutant", doubled.status === 2 && /NON-UNIQUE FIND m3-doubled: 2 match\(es\) in a\.js/.test(doubled.stderr), `${doubled.status} ${doubled.stderr}`);

  useMutants([{ id: "m4-win", file: "a.js", platforms: ["win32"], find: "function gone() { guard();", replace: "" }, { id: "m5-linux", file: "a.js", platforms: ["linux"], find: "function gone() { guard();", replace: "" }]);
  const tagged = check();
  t("a stale find is refused whatever its platform tag, so a Linux host still checks a win32-only mutant", tagged.status === 2 && /NON-UNIQUE FIND m4-win/.test(tagged.stderr) && /NON-UNIQUE FIND m5-linux/.test(tagged.stderr), `${tagged.status} ${tagged.stderr}`);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

process.exit(failures ? 1 : 0);
