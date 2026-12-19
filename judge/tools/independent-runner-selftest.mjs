#!/usr/bin/env node
// Self-test of mutants/classify.mjs: scrubText never lets a host path through, and classify() gives the shared verdict.mjs rule's answer on the
// real judge output captured under fixtures/mutant-verdict.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify, scrubText } from "../mutants/classify.mjs";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "mutant-verdict");
const real = (name) => fs.readFileSync(path.join(dir, name), "utf8");
let failures = 0;
const t = (label, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures++; };

const U = "Us" + "ers"; // host-path words are assembled so this file never contains a path-shaped literal
const H = "ho" + "me";
const frames = [
  `at waitFor (file:///C:/${U}/alice/.loom-worktrees/h1/rust-port/h2/judge/lib/client.mjs:30:9)`,
  `at run (C:\\${U}\\alice\\.loom-worktrees\\h1\\rust-port\\h2\\judge\\scenarios\\x.mjs:5:1)`,
  `at start (file:///C:/${U}/alice/.loom-worktrees/h1/rust-port/h2/packages/daemon/.judge-mutant-i27-spill/mcp/x.js:3:4)`,
  `at start (/${H}/bob/work/loom/packages/daemon/.judge-mutant-i27-spill/index.js:9:2)`,
  `ENOENT: no such file C:\\${U}\\alice\\AppData\\Local\\Temp\\scratch\\a.json`,
  `cannot open /${U}/carol/scratch/state.json`,
];
const OLD = /file:\/\/\/[A-Za-z]:\/[^\s|)]*?\/judge\//g;
t("negative control: the old scrub leaks a name on these inputs", frames.some((f) => /alice|bob|carol/.test(f.replace(OLD, "<repo>/judge/"))));
for (const f of frames) t(`scrubbed: ${f.slice(0, 60)}`, !/alice|bob|carol/.test(scrubText(f)) && !scrubText(f).includes(U) && !scrubText(f).includes(`/${H}/`));
t("a repo path keeps its repo-relative tail", scrubText(frames[0]).includes("<repo>/judge/lib/client.mjs:30:9"));
t("a mutant-copy frame keeps the copy dir name", scrubText(frames[2]).includes(".judge-mutant-i27-spill/mcp/x.js:3:4"));
t("a path outside the repo becomes <path>", scrubText(frames[4]).includes("<path>"));
t("null stays null and the result is capped at 200 chars", scrubText(null) === null && scrubText("x".repeat(500)).length === 200);

const kill = real("assertion-kill-m335.txt");
const boot = real("boot-crash.txt");
const leak = "PASS  a  A  (1 checks, 5ms)\nFAIL  s  S  (2 checks, 9ms)\n        ! scenario left 1 fake engine process(es) alive after teardown: 1234\n\n1/2 scenarios green (stopped at first red: --bail), 3 checks, 0 skipped\n";
t("a real kill is an assertion with its scenario and check", (() => { const c = classify(kill); return c.class === "assertion" && !!c.scenario && !!c.check; })());
t("a real boot crash is boot-failure", classify(boot).class === "boot-failure");
t("a teardown leak (! line only) is inconclusive-teardown, not a kill", classify(leak).class === "inconclusive-teardown");
t("a thrown scenario error (! line only, not a teardown one) stays other", classify(leak.replace("scenario left 1 fake engine process(es) alive after teardown: 1234", "Error: boom")).class === "other");
t("a run with no scenario FAIL line is null", classify(real("notes-stale-anchor.txt")) === null);

console.log(failures ? `\n${failures} FAILED` : "\nindependent runner selftest green");
process.exit(failures ? 1 : 0);
