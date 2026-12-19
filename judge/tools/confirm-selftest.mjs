#!/usr/bin/env node
// Self-test of mutants/confirm.mjs (rule 3) with injected alone-runs, and of run.mjs's exact `--scenario-id` selector against the real scenario list.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubGitEnv } from "../lib/git-env.mjs";
import { classify } from "../mutants/classify.mjs";
import { judgeLabels, tooLong } from "./check-label-length.mjs";
import { confirmKill, confirmMode, decide, decideFromRuns, label } from "../mutants/confirm.mjs";

const judge = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "run.mjs");
let failures = 0;
const t = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) failures++; };

const first = { scenario: "s", check: "the engine is alive -- got 1" };
const red = (check = "the engine is alive -- got 2") => ({ class: "assertion", check, error: null });
const green = { class: "survived", check: null, error: null };
const grade = (mutated, clean) => {
  const m = [...mutated], c = [...clean];
  return confirmKill({ first, runMutated: () => m.shift(), runClean: () => c.shift() });
};

t("a genuine kill (red 2/2 on the same label, green 2/2 unmutated) is confirmed", grade([red(), red()], [green, green]).status === "confirmed");
t("a flaky kill (passes alone against the mutant) is NOT confirmed: order-dependent, never survived", grade([green, green], [green, green]).status === "order-dependent");
t("a kill that reproduces 1 of 2 is unconfirmed", grade([red(), green], [green, green]).status === "unconfirmed");
t("a label mismatch is unconfirmed", grade([red("some other check"), red("some other check")], [green, green]).status === "unconfirmed");
t("the label ignores the ` -- ` detail, so a changed value does not mismatch", label("a b -- expected 1 got 2") === "a b" && grade([red("the engine is alive -- got 7"), red()], [green, green]).status === "confirmed");
t("a non-assertion red alone (boot failure) is unconfirmed", grade([{ class: "boot-failure", check: null }, { class: "boot-failure", check: null }], [green, green]).status === "unconfirmed");
t("an unmutated red is unmutated-red even when the mutated runs reproduce", grade([red(), red()], [red(), green]).status === "unmutated-red");
t("an unmutated red wins over order-dependent", grade([green, green], [red(), red()]).status === "unmutated-red");
t("all four runs always happen, serially, and are recorded", (() => { const g = grade([red(), red()], [green, green]); return g.runs.map((r) => `${r.kind}${r.run}`).join() === "mutated1,mutated2,unmutated1,unmutated2"; })());
t("decide with missing runs is unconfirmed, not confirmed", decide(first, [red()], []) === "unconfirmed");

// A 202-character label killed by the same check in every run, with a changing detail, must confirm (the label was cut at 200 characters with its detail attached).
const longLabel = `${"word ".repeat(40)}ab`;
const stdoutFor = (detail) => `FAIL  s  title  (3 checks, 10ms)\n  x ${longLabel} -- ${detail}\n0/1 scenarios green\n`;
const longRun = (detail) => classify(stdoutFor(detail));
t("the long label is 202 characters", longLabel.length === 202);
t("classify keeps a 202-char label whole and cuts only its detail", label(longRun("got 1").check) === longLabel && longRun("x".repeat(500)).check.length < longLabel.length + 210);
t("a 202-char label killed by the same check every run confirms", (() => {
  const f = { scenario: "s", check: `${longLabel} -- got 1` }, m = [longRun("got 2"), longRun("got 3")];
  return decide(f, m, [green, green]) === "confirmed";
})());

const row = { id: "i99-x", scenario: "s", check: first.check };
const run = (kind, r, host) => ({ kind, mutant: kind === "mutated" ? "i99" : null, scenario: "s", ...r, ...(host ? { host } : {}) });
const sameHost = (host) => [run("mutated", red(), host), run("mutated", red(), host), run("unmutated", green, host), run("unmutated", green, host)];
t("decideFromRuns confirms a linux-wsl red with linux-wsl controls", decideFromRuns(row, sameHost("linux-wsl")) === "confirmed");
t("decideFromRuns confirms runs with no host field (win32)", decideFromRuns(row, sameHost()) === "confirmed");
t("a win32 green never validates a linux-wsl red", decideFromRuns(row, [run("mutated", red(), "linux-wsl"), run("mutated", red(), "linux-wsl"), run("unmutated", green), run("unmutated", green)]) === "unconfirmed");
t("a win32 control that is red does not condemn a linux-wsl kill", decideFromRuns(row, [...sameHost("linux-wsl"), run("unmutated", red()), run("unmutated", red())]) === "confirmed");

t("--confirm defaults on, =off turns it off, anything else is an error", confirmMode([]).on === true && confirmMode(["--confirm=off"]).on === false && confirmMode(["--confirm", "on"]).on === true && !!confirmMode(["--confirm=of"]).error);

const list = (...a) => spawnSync(process.execPath, [judge, "--list", ...a], { encoding: "utf8" });
const ids = (r) => r.stdout.split("\n").filter(Boolean).map((l) => l.split("\t")[0]);
const all = ids(list());
const prefix = all.find((a) => all.some((b) => b !== a && b.includes(a)));
t("the corpus has an id that is a substring of another (so the substring filter can over-select)", !!prefix);
const sub = ids(list("--filter", prefix));
const exact = ids(list("--scenario-id", prefix));
t("negative control: --filter over-selects on that id", sub.length > 1);
t("--scenario-id selects exactly that scenario", exact.length === 1 && exact[0] === prefix);
t("--scenario-id with an unknown id exits 2", list("--scenario-id", `${prefix}-no-such`).status === 2);
t("--scenario-id and --filter together exit 2", list("--scenario-id", prefix, "--filter", prefix).status === 2);

t("a trailing --scenario-id with no value exits 2 (never selects everything)", list("--scenario-id").status === 2 && list("--scenario-id", "--filter", prefix).status === 2);

const mutDir = path.join(path.dirname(judge), "mutants");
const indep = (...a) => spawnSync(process.execPath, [path.join(mutDir, "run-independent.mjs"), ...a, "--only", "zz-no-such-mutant"], { encoding: "utf8" });
t("run-independent: --scenario-groups with --scenario-id exits 2", indep("--scenario-groups", "no-such.json", "--scenario-id", prefix).status === 2 && /mutually exclusive/.test(indep("--scenario-groups", "no-such.json", "--scenario-id", prefix).stderr));
t("run-independent: --scenario-id with --scenarios exits 2, and a trailing --scenario-id exits 2", indep("--scenario-id", prefix, "--scenarios", prefix).status === 2 && indep("--scenario-id").status === 2);

// the unmutated baseline copy is removed before its first use (a paused-then-rebuilt run must not reuse a stale dist), and git ignores it
const staleGuard = (src) => { const rm = src.indexOf("rmSync(cleanDir"); const cp = src.indexOf("cpSync(srcDist, cleanDir"); return rm >= 0 && cp > rm; };
for (const f of ["run-mutants.mjs", "run-independent.mjs"]) {
  const src = fs.readFileSync(path.join(mutDir, f), "utf8");
  t(`${f}: the baseline copy is removed at start, before it is first copied`, staleGuard(src));
  t(`${f}: negative control: the same scan fails once the start-up removal is gone`, !staleGuard(src.replace("rmSync(cleanDir, { recursive: true, force: true }); //", "// ")));
}
// A throwaway repo holding only the real .gitignore: a packed tree has no .git (`git check-ignore` exits 128 there), and the caller's global/system/XDG ignore must not decide the answer.
const repoRoot = path.join(path.dirname(judge), "..");
const baselinePath = "packages/daemon/.judge-mutant-confirm-clean/index.js";
const checkIgnoreStatus = (gitignore) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-ign-"));
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), gitignore);
    const emptyConfig = path.join(dir, "empty-gitconfig");
    fs.writeFileSync(emptyConfig, "");
    const env = { ...scrubGitEnv(process.env), GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: dir };
    const git = (...a) => spawnSync("git", a, { cwd: dir, env, encoding: "utf8" });
    if (git("init", "-q").status !== 0) return { status: null, dir };
    return { status: git("check-ignore", "-q", baselinePath).status, dir };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const ignored = checkIgnoreStatus(fs.readFileSync(path.join(repoRoot, ".gitignore")));
const unignored = checkIgnoreStatus("");
console.log(`INFO  temp repo under the run folder: ${ignored.dir.startsWith(path.resolve(repoRoot))}`);
t("git ignores the baseline copy path", ignored.status === 0);
t("negative control: an empty .gitignore does not ignore it (exit 1, so no ambient ignore or missing repo can pass)", unignored.status === 1);

console.log(failures ? `\n${failures} FAILED` : "\nconfirm selftest green");
process.exit(failures ? 1 : 0);
