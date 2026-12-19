#!/usr/bin/env node
// Negative controls for red-diff.mjs: a scenario red only on the tip is NEW-RED (with an [init] mark when its error is the init throw, and then never also INIT-RED), an init failure
// red on the baseline too is INIT-RED, PASS to PARTIAL is NEW-PARTIAL, a header count that differs from its listed ids is incomplete, one red on both runs is neither, one red only on the baseline is FIXED; and a killed chunk log (RUN-TIMEOUT, RUN-INTERRUPTED, SIGNAL=), one without its CHUNK EXIT line, a scenario its
// header declares with no verdict, or a scenario judged on one run only, makes the comparison incomplete (exit 1).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tool = path.join(import.meta.dirname, "red-diff.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "red-diff-"));
const idOf = (block) => /^(?:PASS|PARTIAL|FAIL)  (\S+)/.exec(block)[1];
/** A chunk log of the real shape: daemon line, chunk header declaring `declared` (default: the verdict ids), the verdicts, the CHUNK EXIT line, the gated-run EXIT line. */
const partial = (id) => `PARTIAL  ${id}  title  (3 checks, 1 SKIPPED, 10ms)`;
const log = (verdicts, { declared = verdicts.map(idOf), count = declared.length, chunkExit = "CHUNK 0/1 EXIT=1", before = [], exit = "EXIT=1" } = {}) =>
  [...before, "judge: target=rust elements=1 daemon=/r/target/debug/loom", `chunk 0/1: ${count} of 9 scenarios`, ...declared, "", ...verdicts, chunkExit, exit].filter((l) => l !== null).join("\n") + "\n";
const ok = (id) => `PASS  ${id}  title  (3 checks, 10ms)`;
const red = (id, detail = "        x a check -- wrong") => `FAIL  ${id}  title  (3 checks, 10ms)\n${detail}`;
const initRed = (id) => red(id, "        ! MCP initialize on /mcp-orch/abc failed: status 404, no result.serverInfo.name");
const FILE = "judge-linux-chunk-0-of-1/linux-chunk-0-of-1.txt";
const run = (name, files) => {
  const dir = path.join(root, name);
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); }
  return dir;
};
const diff = (tip, base) => spawnSync(process.execPath, [tool, tip, base], { encoding: "utf8" });
const whole = run("whole", { [FILE]: log([ok("a-ok")], { chunkExit: "CHUNK 0/1 EXIT=0", exit: "EXIT=0" }) });
/** A tip run that is broken one way, compared with a whole baseline: it must be INCOMPLETE and say why. */
const incompleteTip = (name, text, why) => {
  const r = diff(run(name, { [FILE]: text }), whole);
  assert.equal(r.status, 1, `${name}: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, why, `${name}: ${r.stdout}`);
};

try {
  const tip = run("tip", { [FILE]: log([ok("a-ok"), red("b-new"), initRed("c-init"), red("d-both"), ok("e-fixed"), initRed("f-newinit"), partial("g-part"), partial("h-was-partial")]) });
  const base = run("base", { [FILE]: log([ok("a-ok"), ok("b-new"), red("c-init"), red("d-both"), red("e-fixed"), ok("f-newinit"), ok("g-part"), partial("h-was-partial")]) });
  const r = diff(tip, base);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^NEW-RED linux b-new :: x a check -- wrong$/m, "a plain new red carries no [init] mark");
  assert.match(r.stdout, /^NEW-RED linux f-newinit \[init\] :: ! MCP initialize on \/mcp-orch\/abc failed/m);
  assert.doesNotMatch(r.stdout, /INIT-RED linux f-newinit/m, "an init failure that is already a NEW-RED is not listed a second time as INIT-RED");
  assert.match(r.stdout, /^NEW-PARTIAL linux g-part$/m);
  assert.doesNotMatch(r.stdout, /NEW-PARTIAL linux h-was-partial/m, "partial on both runs is not new");
  assert.doesNotMatch(r.stdout, /NEW-PARTIAL linux b-new/m, "a new red is not a new partial");
  assert.doesNotMatch(r.stdout, /NEW-RED linux c-init/m, "c-init is red on the baseline too, so it is not newly red");
  assert.match(r.stdout, /^INIT-RED linux c-init :: ! MCP initialize on \/mcp-orch\/abc failed/m);
  assert.doesNotMatch(r.stdout, /d-both/, "red on both runs without the init error is reported by neither list");
  assert.match(r.stdout, /^FIXED linux e-fixed$/m);
  assert.match(r.stdout, /^linux: 8 scenarios on the tip \(4 red\), 8 on the baseline \(3 red\)$/m);

  const retried = run("retried", { [FILE]: log([red("a-ok"), ok("a-ok")], { declared: ["a-ok"], chunkExit: "CHUNK 0/1 EXIT=0", exit: "EXIT=0" }) });
  const retriedVs = diff(retried, whole);
  assert.equal(retriedVs.status, 0, retriedVs.stdout);
  assert.match(retriedVs.stdout, /linux: 1 scenarios on the tip \(0 red\)/, "the last verdict of a scenario wins (a teardown retry)");

  const finished = { chunkExit: "CHUNK 0/1 EXIT=0", exit: "EXIT=0" };
  incompleteTip("timeout", log([ok("a-ok")], { ...finished, before: ["RUN-TIMEOUT the run was killed at its cap"] }), /INCOMPLETE linux: tip: chunk log linux-chunk-0-of-1\.txt was killed \(RUN-TIMEOUT/);
  incompleteTip("interrupted", log([ok("a-ok")], { ...finished, before: ["RUN-INTERRUPTED"] }), /was killed \(RUN-INTERRUPTED/);
  incompleteTip("signal", log([ok("a-ok")], { ...finished, exit: "EXIT=137 SIGNAL=SIGKILL" }), /was killed \(EXIT=137 SIGNAL=SIGKILL/);
  incompleteTip("no-chunk-exit", log([ok("a-ok")], { ...finished, chunkExit: null }), /has no CHUNK EXIT= line/);
  incompleteTip("undeclared-verdict", log([ok("a-ok")], { ...finished, declared: ["a-ok", "never-ran"] }), /never-ran is declared by the header of linux-chunk-0-of-1\.txt but has no verdict/);
  incompleteTip("tip-only", log([ok("a-ok"), ok("only-tip")], finished), /only-tip judged on the tip only/);
  incompleteTip("header-count", log([ok("a-ok")], { ...finished, count: 5 }), /declares 5 scenarios in its header but lists 1/);
  incompleteTip("no-header", "judge: x\n" + ok("a-ok") + "\nCHUNK 0/1 EXIT=0\nEXIT=0\n", /has no chunk header/);

  const none = diff(run("empty-a", { "x.txt": "x" }), run("empty-b", { "x.txt": "x" }));
  assert.equal(none.status, 1);
  assert.match(none.stdout, /INCOMPLETE no chunk log/);
  assert.equal(spawnSync(process.execPath, [tool, "only-one"], { encoding: "utf8" }).status, 2);
  console.log("red-diff-selftest OK");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
