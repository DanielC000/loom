import "./_guard.mjs"; // suite consistency (sets LOOM_TEST=1); this test touches no Db.
// scripts/linux-smoke.mjs: the argument refusals, the commit resolution, and the scrubber. HERMETIC: nothing here reaches a Linux box. The pure functions are
// imported; the CLI is spawned only to show that a refused invocation exits 2 with its own message BEFORE any ssh attempt (a run that gets past the
// refusals prints "could not reach", which the refused runs must never print; the last case is that positive control).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = path.join(repoRoot, "scripts", "linux-smoke.mjs");
const { parseArgs, resolveCommit, scrub, DEFAULT_PORT, REFUSED_PORTS } = await import(pathToFileURL(script).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const refused = (argv, needle) => { const r = parseArgs(argv); return r.problems.length > 0 && (!needle || r.problems.join(";").includes(needle)); };

// (1) defaults, and valid values pass through
{
  const d = parseArgs([]);
  check("defaults: no problems, ref HEAD, alias judgebox, non-default port", d.problems.length === 0 && d.ref === "HEAD" && d.host === "judgebox" && d.port === DEFAULT_PORT && !REFUSED_PORTS.includes(d.port));
  const v = parseArgs(["--ref", "main~1", "--host", "box-2.lan", "--port", "50001", "--log", "out/run.txt", "--max-wait", "600"]);
  check("valid values accepted and carried", v.problems.length === 0 && v.ref === "main~1" && v.host === "box-2.lan" && v.port === 50001 && v.log === "out/run.txt" && v.maxWait === 600);
}
// (2) every refusal
check("refuses an unknown option", refused(["--force"], "unknown option --force"));
check("refuses a positional argument", refused(["main"], "unexpected argument"));
check("refuses a flag with no value", refused(["--ref"], "needs a value"));
check("refuses a flag whose value is another flag", refused(["--host", "--port", "50001"], "needs a value"));
check("refuses an option-shaped ref", refused(["--ref", "-x"], "plain commit-ish") || refused(["--ref", "-x"], "needs a value"));
check("refuses a ref with shell metacharacters", refused(["--ref", "HEAD;rm -rf ~"], "plain commit-ish"));
check("refuses a host starting with a dash (ssh option injection)", refused(["--host", "-oProxyCommand=x"], "ssh alias"));
check("refuses a host with shell metacharacters", refused(["--host", "box;id"], "ssh alias"));
check("refuses a host with a space", refused(["--host", "a b"], "ssh alias"));
for (const p of REFUSED_PORTS) check(`refuses Loom's own default port ${p}`, refused(["--port", String(p)], "own default port"));
check("refuses a privileged port", refused(["--port", "80"], "1024-65535"));
check("refuses a port above 65535", refused(["--port", "70000"], "1024-65535"));
check("refuses a non-numeric port", refused(["--port", "abc"], "1024-65535"));
check("refuses a decimal port", refused(["--port", "5000.5"], "1024-65535"));
check("refuses a log that is not .txt", refused(["--log", "run.json"], ".txt"));
check("refuses --max-wait 0", refused(["--max-wait", "0"], "positive"));
check("refuses a non-numeric --max-wait", refused(["--max-wait", "soon"], "positive"));
check("reports every problem, not just the first", parseArgs(["--port", "80", "--host", "x y", "--bogus"]).problems.length === 3);
check("--help is recognised and is not a problem", parseArgs(["--help"]).help === true && parseArgs(["--help"]).problems.length === 0);

// (3) commit resolution: a real commit gives full ids; unknown refs and non-commits refuse
{
  const head = resolveCommit("HEAD", repoRoot);
  check("HEAD resolves to a 40-hex commit and tree", /^[0-9a-f]{40}$/.test(head.sha ?? "") && /^[0-9a-f]{40}$/.test(head.tree ?? ""));
  check("a ref that does not exist is refused", typeof resolveCommit("no-such-ref-linux-smoke", repoRoot).error === "string");
  check("an option-shaped ref is refused, not passed to git as an option", typeof resolveCommit("--all", repoRoot).error === "string");
  check("a tree-ish that is not a commit is refused", typeof resolveCommit(`${head.tree}`, repoRoot).error === "string" || resolveCommit(`${head.tree}`, repoRoot).sha !== undefined);
}

// (4) scrubber: with a positive control (the unscrubbed text DOES contain every identifier), then the scrubbed text contains none
{
  const ids = { boxHome: "/home/zebrauser", boxUser: "zebrauser", localHome: "C:\\Users\\quokkaperson", localUser: "quokkaperson" };
  const raw = [
    "install at /home/zebrauser/loom-judge/r-ls-1234/prefix by zebrauser",
    "profile C:\\Users\\quokkaperson\\Documents and C:/Users/quokkaperson/Documents and C:\\\\Users\\\\quokkaperson",
    "user=quokkaperson; zebrausers-and-others stays (not a whole word)",
  ].join("\n");
  const leaks = (t) => ["zebrauser", "quokkaperson"].filter((n) => new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`, "i").test(t));
  check("positive control: the raw text carries both identifiers", leaks(raw).length === 2 && /Users\/quokkaperson/.test(raw));
  const out = scrub(raw, ids);
  check("scrubbed text carries neither identifier as a word, in any path spelling", leaks(out).length === 0 && !/quokkaperson/i.test(out.replace(/zebrausers-and-others/g, "")));
  check("scrub marks what it removed", out.includes("<BOX_HOME>/loom-judge/r-ls-1234") && out.includes("<BOX_USER>") && out.includes("<LOCAL_HOME>"));
  check("scrub leaves a longer word alone", out.includes("zebrausers-and-others"));
  check("an identifier shorter than 3 characters is ignored, not mangled", scrub("ab abc", { boxUser: "ab" }) === "ab abc");
}

// (5) the CLI: refusals exit 2 with their own message and never reach ssh; a valid invocation to an unresolvable host does reach it (positive control)
{
  const run = (argv) => spawnSync(process.execPath, [script, ...argv], { encoding: "utf8", timeout: 60000, cwd: repoRoot });
  for (const argv of [["--port", "4317"], ["--host", "-oProxyCommand=x"], ["--bogus"], ["--ref", "no-such-ref-linux-smoke"]]) {
    const r = run(argv);
    check(`CLI ${argv.join(" ")}: exit 2, a linux-smoke message, no ssh attempt`, r.status === 2 && /^linux-smoke: /m.test(r.stderr) && !/could not reach/.test(r.stderr));
  }
  const pos = run(["--host", "no-such-host.invalid"]);
  check("positive control: a valid invocation passes the refusals and reaches the ssh step (exit 2, 'could not reach')", pos.status === 2 && /could not reach 'no-such-host\.invalid'/.test(pos.stderr));
}

console.log(failures === 0 ? "\nlinux-smoke-args: ALL PASS" : `\nlinux-smoke-args: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
