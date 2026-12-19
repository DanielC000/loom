#!/usr/bin/env node
// Self-test of mutants/verdict.mjs on REAL judge output captured under fixtures/mutant-verdict (exit 1 in each):
//   notes-stale-anchor.txt        run.mjs without --mutant-run, a stale strict row-notes anchor (FAIL [STRICT] header)
//   notes-selftest-failure.txt    run.mjs with the row-notes selftest failing (FAIL  <label> lines)
//   boot-crash.txt                a mutant daemon that exits at start (FAIL scenario line with a `!` line only)
//   assertion-kill-m335.txt       a real golden kill
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mutantVerdict } from "../mutants/verdict.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "mutant-verdict");
const real = (name) => fs.readFileSync(path.join(dir, name), "utf8");
let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };
const v = (status, stdout, mutant = {}) => mutantVerdict({ status, stdout, mutant });

const stale = real("notes-stale-anchor.txt");
const selftestRed = real("notes-selftest-failure.txt");
const boot = real("boot-crash.txt");
const kill = real("assertion-kill-m335.txt");
const green = "reference TS contract: x\nPASS  s  S  (3 checks, 10ms)\n\n1/1 scenarios green, 3 checks, 0 skipped\n";

t("fixtures are real shapes: the stale-anchor output has a FAIL [STRICT] header and no scenario line", /^FAIL \[STRICT\]/m.test(stale) && !/scenarios green/.test(stale));
t("fixtures are real shapes: the boot crash has a scenario FAIL line and a ! line only", /^FAIL {2}\S+ {2}/m.test(boot) && /^\s+! /m.test(boot) && !/^\s+x /m.test(boot));
t("a real assertion kill (m335) is killed and ok", v(1, kill).killed && v(1, kill).ok && v(1, kill).class === "killed");
t("a real assertion kill keeps its golden reason", /^x golden /.test(v(1, kill).why));
t("viaGolden: the real m335 kill counts", v(1, kill, { viaGolden: true }).ok);
t("viaGolden: a kill whose first failing check is not a golden is killed but not counted", (() => { const r = v(1, kill.replace("x golden idle-report", "x some other check"), { viaGolden: true }); return r.killed && r.notGolden && !r.ok; })());
t("a real stale-anchor notes failure is NOT killed", !v(1, stale).killed && v(1, stale).class === "no-scenario-result");
t("a real notes-selftest failure is NOT killed", !v(1, selftestRed).killed && v(1, selftestRed).class === "no-scenario-result");
t("a real boot crash is NOT killed and is its own class", !v(1, boot).killed && !v(1, boot).ok && v(1, boot).class === "crash-or-error-only");
t("a real boot crash with a shard prefix is NOT killed", !v(1, boot.split("\n").map((l) => `[shard 0] ${l}`).join("\n")).killed);
t("a boot-crash x line (daemon exited early) is NOT a kill", v(1, boot.replace(/^(\s+)! /m, "$1x ")).class === "crash-or-error-only");
t("a kill needs run.mjs's summary line", !v(1, kill.replace(/^\d+\/\d+ scenarios green.*$/m, "")).killed);
t("exit 1 with empty output is NOT killed", !v(1, "").killed);
t("exit 2 (harness error) is NOT killed", !v(2, kill).killed);
const redOnly = (...lines) => `reference TS contract: x\nFAIL  s  S  (3 checks, 10ms)\n${lines.join("\n")}\n\n0/1 scenarios green, 3 checks, 0 skipped\n`;
for (const e of ["teardown: daemon still reports 1 stopped session(s) after 20000ms", "scenario left 2 fake engine process(es) alive after teardown: 1,2 []"]) {
  t(`a red only by teardown (${e.slice(0, 20)}) is inconclusive: not killed, not ok`, v(1, redOnly(`        ! ${e}`)).class === "inconclusive-teardown" && !v(1, redOnly(`        ! ${e}`)).killed && !v(1, redOnly(`        ! ${e}`)).ok);
}
t("a teardown line beside a failed check is still a kill", v(1, redOnly("        x a check -- bad", "        ! teardown: daemon still reports 1 stopped session(s) after 20000ms")).killed);
t("a thrown scenario error that also failed its teardown is NOT inconclusive", v(1, redOnly("        ! Error: boom | teardown: daemon still reports 1 stopped session(s) after 20000ms")).class === "crash-or-error-only");
t("a teardown-time daemon crash (fetch failed) is crash-or-error-only, never inconclusive", v(1, redOnly("        ! teardown: fetch failed | the daemon exited (code 1, signal null); stderr tail: x")).class === "crash-or-error-only");
t("a teardown line beside another error is NOT inconclusive", v(1, redOnly("        ! Error: boom", "        ! teardown: x")).class === "crash-or-error-only");
t("exit 0 survives", v(0, green).class === "survived" && !v(0, green).ok);
t("a control at exit 0 is ok, at exit 1 is not", v(0, green, { control: true }).ok && !v(1, kill, { control: true }).ok);
t("a noop at exit 0 is ok, at exit 1 with only a notes failure is not", v(0, green, { noop: true }).ok && !v(1, stale, { noop: true }).ok);

console.log(failures ? `\n${failures} FAILED` : "\nmutant verdict selftest green");
process.exit(failures ? 1 : 0);
