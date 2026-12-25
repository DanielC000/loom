// The masking table shared with the Rust port, then what only TypeScript has: the gate runner's own colour
// stripping, the readers of a masked text, the merge-driver refusal and linear time. Every credential is invented.
// `fixtures/mask-rows.json` is a byte-for-byte copy of `crates/loom-contract/tests/mask_rows.json` at rust-port
// commit 02dfcda8a (git blob aac31cdc9d47e7695d840c8e2682f9ce81c965ff). Change it only by copying it again.
//
// Run: 1) build (turbo builds shared first), 2) node test/mask-rows.mjs
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { finishAndExit, mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-mask-rows-");

const mask = await import("../dist/security/mask-credentials.js");
const { createFailingTestTracker, createFailureBlockTracker, createFirstFailureWindowTracker, extractFailingTest } = await import("../dist/orchestration/gate-runner.js");
const { gitError, GitWriter } = await import("../dist/git/writer.js");
const { formatDistImporterBuildFailureReason } = await import("../dist/orchestration/dist-importer-check.js");
const { assertNoLiveMergeDrivers, canonicalRaw } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, ok, extra) => {
  if (ok) console.log(`PASS  ${label}`);
  else { failures++; console.log(`FAIL  ${label}${extra === undefined ? "" : `  — ${JSON.stringify(extra)}`}`); }
};

// --- 1: the shared table ---
const raw = fs.readFileSync(new URL("./fixtures/mask-rows.json", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(raw)}\0${raw}`).digest("hex");
check("the table is the copy of the named commit", blob === "aac31cdc9d47e7695d840c8e2682f9ce81c965ff", blob);
const apply = {
  lines: (row) => mask.scrubLines(row.in),
  line: (row) => mask.scrub(row.in),
  last: (row) => mask.scrubLastWritten(row.in),
  mask: (row) => mask.maskCredentials(row.in),
  cut: (row) => mask.maskCut(row.start, row.in),
  lost: (row) => mask.maskCut(null, row.in),
};
const { rows } = JSON.parse(raw);
check("the table has rows", rows.length >= 138, rows.length);
for (const [at, row] of rows.entries()) {
  let shown;
  try { shown = apply[row.how](row); } catch (e) { shown = `threw: ${e.message}`; }
  check(`row ${at} (${row.how}) ${JSON.stringify(row.in)}`, shown === (row.out ?? row.in), shown);
}

// --- 2: the gate runner strips colour codes itself, before it masks ---
const ESC = "\u001b";
const coloured = `shell${ESC}[32m_auth=INVENTEDSECRET`;
const trackers = [
  ["failing test", createFailingTestTracker, "", `AssertionError ${coloured}`],
  ["FAILURES block", createFailureBlockTracker, "FAILURES:\n", coloured],
  ["first-failure window", createFirstFailureWindowTracker, "test a::b ... FAILED\n", coloured],
];
for (const [label, create, lead, line] of trackers) {
  const tracker = create();
  tracker.feed(Buffer.from(`${lead}${line}\n`));
  const shown = tracker.result() ?? "";
  check(`${label}: a colour code before _auth hides nothing`, shown.includes("_auth=***") && !shown.includes("INVENTEDSECRET"), shown);
  const clean = create();
  clean.feed(Buffer.from(`${lead}${line.replace("shell", "needs").replace(`${ESC}[32m`, "")}\n`));
  check(`${label}: needs_auth= stays readable`, (clean.result() ?? "").includes("needs_auth=INVENTEDSECRET"), clean.result());
}
for (const [label, create, lead, tail] of [
  ["failing test", createFailingTestTracker, "", " AssertionError"],
  ["FAILURES block", createFailureBlockTracker, "FAILURES:\n", ""],
]) {
  // the 8192 carry cap cuts inside the line: the key is judged with what was dropped before it
  const tracker = create();
  tracker.feed(Buffer.from(`${lead}needs`));
  tracker.feed(Buffer.from(`_auth=kept${tail} ${"y".repeat(8192 - 11 - tail.length)}`));
  tracker.feed(Buffer.from("\n"));
  check(`${label}: the word boundary is read through the carry cut`, (tracker.result() ?? "").includes("needs_auth=kept") || !(tracker.result() ?? "").includes("***"), (tracker.result() ?? "").slice(0, 60));
}
check("maskCutStripped reads the word boundary through a cut", mask.maskCutStripped("needs", "_auth=true", (t) => t) === "_auth=true", mask.maskCutStripped("needs", "_auth=true", (t) => t));
check("maskCutStripped judges a key split by the cut", mask.maskCutStripped("_au", "th=INVENTED x", (t) => t) === "_auth=*** x", mask.maskCutStripped("_au", "th=INVENTED x", (t) => t));
check("maskCutStripped judges a key split by its own noncharacter", mask.maskCutStripped("", "_au\uffffth=INVENTED", (t) => t) === "_auth=***");

// --- 3: who reads a masked text still finds what it looks for ---
const gateText = [
  `AssertionError [ERR_ASSERTION]: GET https://bob:INVENTEDSECRET@r.invalid/x?token=INVENTEDSECRET`,
  "FAILURES:",
  "  - mask-rows.mjs (exit timeout after 60000ms) _auth=INVENTEDSECRET",
].join("\n");
const tracker = createFailureBlockTracker();
tracker.feed(Buffer.from(`${gateText}\n`));
const tail = mask.maskCut("", gateText);
check("extractFailingTest still finds its line in a masked tail", extractFailingTest(tail)?.startsWith("AssertionError [ERR_ASSERTION]: GET https://***@r.invalid/x?token=***") === true, extractFailingTest(tail));
// isTimeoutKillEntry's own shape (it is not exported)
const timeoutEntry = /(?:^|\n)\s*-\s+mask-rows\.mjs\s+\(exit timeout\b/;
check("the timeout-kill entry is still found in a masked tail", timeoutEntry.test(tail) && timeoutEntry.test(tracker.result() ?? ""), tail);
const unresolved = formatDistImporterBuildFailureReason(1, mask.scrubLines("Error: Cannot find module '/w/x'\n  code: 'MODULE_NOT_FOUND' _auth=INVENTEDSECRET"));
check("the dist-importer hint is still read from a masked build output", unresolved.includes("[unresolved module") && !unresolved.includes("INVENTEDSECRET"), unresolved);
for (const [label, text] of [
  ["work tree", "fatal: this operation must be run in a work tree"],
  ["upstream", "fatal: The current branch x has no upstream branch."],
  ["not a working tree", "fatal: 'x' is not a working tree"],
]) check(`gitError keeps git's sentence: ${label}`, gitError(new Error(text)) === text, gitError(new Error(text)));
check("gitError picks what a progress line wrote last", gitError(new Error("Updating files: 50%\rfatal: real reason\r\n")) === "fatal: real reason", gitError(new Error("Updating files: 50%\rfatal: real reason")));

// one row for each reading `maskName` takes of a name that no other reading covers
for (const [label, name, shown] of [
  ["without its sequences, where removing the controls would read as a comparison", "x&to\u001b[0mken=\u0001=INVENTEDSECRET", "x&to\u001b[0mken=***"],
  ["as written, where both removals lose the key", "\u001b[&token=\u0001=INVENTEDSECRET", "\u001b[&token=***"],
  ["without a noncharacter of its own", "_au\uffffth=INVENTEDSECRET", "_au\uffffth=***"],
  ["with the keys marked before the controls go", "shell\u0001_auth\u0001=INVENTEDSECRET", "shell\u0001_auth\u0001=***"],
]) check(`maskName reads a name ${label}`, mask.maskName(name) === shown, mask.maskName(name));

// --- 4: a merge driver's name is the repository's text ---
for (const [label, name] of [["carries =", "https://bob:INVENTEDSECRET@r.invalid/x?a=b"], ["is still live", "https://bob:INVENTEDSECRET@r.invalid/x"]]) {
  const git = { raw: async () => `merge.${name}.driver\ntrue\0` };
  const message = await assertNoLiveMergeDrivers(git, [], ["merge"]).then(() => "", (e) => e.message);
  check(`refusal, a driver name that ${label}: masked and still named`, message.includes("merge.https://***@r.invalid/x") && !message.includes("INVENTEDSECRET"), message);
}

{
  // the other refusal, made while the blanking prefix is built: it takes a real repository to reach
  const repo = mkdtempManaged("loom-mask-driver-");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "merge.https://bob:INVENTEDSECRET@r.invalid/x?a=b.driver", "true"], { cwd: repo });
  const git = { raw: async (args) => execFileSync("git", args, { cwd: repo }).toString() };
  const message = await canonicalRaw(git, ["merge-tree", "--write-tree", "a", "b"], repo).then(() => "", (e) => e.message);
  check("refusal while building the prefix: masked and still named", message.includes("defines merge driver key \"merge.https://***@r.invalid/x") && !message.includes("INVENTEDSECRET"), message);
}

// --- 4b: a driver name is shown as written, unless masking had something to hide in it ---
const driverRefusal = async (name) => assertNoLiveMergeDrivers({ raw: async () => `merge.${name}.driver\ntrue\0` }, [], ["merge"]).then(() => "", (e) => e.message);
for (const [label, name] of [["a control character", "a\u0001b"], ["a terminal title", "x\u001b]0;evil"], ["a noncharacter and a control", "a\uffffb\u0001"]]) {
  const message = await driverRefusal(name);
  check(`driver name with ${label}: shown as written`, message.includes(JSON.stringify(`merge.${name}.driver`)), message);
}
for (const [label, name] of [
  ["a key split by a control", "_au\u0001th=INVENTEDSECRET"],
  ["a URL inside a terminal title", "x\u001b]0;https://bob:INVENTEDSECRET@r.invalid/y"],
  ["a password holding a control", "https://bob:INVENTED\u0001SECRET@r.invalid/y"],
]) {
  const message = await driverRefusal(name);
  check(`driver name with ${label}: masked`, message.includes("***") && !message.includes("INVENTED") && !message.includes("SECRET"), message);
}

// --- 4c: a real rejected push: git pads each line of a hook that the hook ended with CRLF ---
{
  const root = mkdtempManaged("loom-mask-push-");
  const sh = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  for (const [label, end] of [["CRLF", "\\r\\n"], ["LF", "\\n"]]) {
    const bare = path.join(root, `${label}.git`);
    const work = path.join(root, `${label}-work`);
    sh(root, "init", "-q", "--bare", bare);
    fs.writeFileSync(path.join(bare, "hooks", "pre-receive"), `#!/bin/sh\nprintf 'error: denied by policy 42${end}' >&2\nprintf 'hint: ask the owner${end}' >&2\nexit 1\n`, { mode: 0o755 });
    sh(root, "init", "-q", work);
    sh(work, "-c", "user.email=a@b.invalid", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    sh(work, "remote", "add", "origin", bare);
    const result = await new GitWriter(work).push();
    check(`a rejected push, hook lines ending ${label}: the reason is shown`, result.ok === false && /^remote: error: denied by policy 42$/.test(result.error), result);
  }
}
for (const [label, text] of [
  ["git's blanks", "remote: error: denied by policy 42        \rremote:         \nerror: failed to push"],
  ["git's erase code", "remote: error: denied by policy 42\u001b[K\rremote: \u001b[K\nerror: failed to push"],
]) check(`gitError skips a padded empty remote part: ${label}`, gitError(new Error(text)) === "remote: error: denied by policy 42", gitError(new Error(text)));
check("gitError skips a bare remote: part behind a reason that names no error", gitError(new Error("remote: denied by policy 42        \rremote:         ")) === "remote: denied by policy 42", gitError(new Error("remote: denied by policy 42        \rremote:         ")));
check("scrubLastWritten still keeps a bare remote: part", mask.scrubLastWritten("a\rremote: ") === "remote: ", mask.scrubLastWritten("a\rremote: "));

// --- 4b2: a secret that only one reading of a name shows, and two at once ---
for (const [label, name] of [
  ["a key split by an 8-bit control", "_au\u009dth=INVENTEDSECRET"],
  ["slashes split by an 8-bit control", "/\u009d/INVENTEDSECRET@r.invalid"],
  ["a control between a key and its sign", "_auth\u009b=INVENTEDSECRET"],
  ["a key split by a sequence and a control", "_au\u001b[0m\u0001th=INVENTEDSECRET"],
  ["two secrets, one behind a broken code", "//u:INVENTEDSECRET@h/\u001b[?token=INVENTEDSECRET"],
]) {
  const message = await driverRefusal(name);
  check(`driver name with ${label}: every one masked`, message.includes("***") && !message.includes("INVENTEDSECRET"), message);
}

// --- 4c2: a reason that ends in a lone CR, which git or the hook writes over ---
{
  const root = mkdtempManaged("loom-mask-push-cr-");
  const sh = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const reason = "error: denied by policy 42";
  for (const [at, [shape, said]] of [
    ["a lone CR", `${reason}\\r`],
    ["CR, hint, CR", `${reason}\\rhint\\r`],
    ["CR, hint, LF", `${reason}\\rhint\\n`],
    ["CR, progress, CRLF", `${reason}\\rcheck 100%%\\r\\n`],
  ].entries()) {
    for (const where of ["server", "local"]) {
      const bare = path.join(root, `${at}${where}.git`);
      const work = path.join(root, `${at}${where}-work`);
      sh(root, "init", "-q", "--bare", bare);
      sh(root, "init", "-q", work);
      const hook = where === "server" ? path.join(bare, "hooks", "pre-receive") : path.join(work, ".git", "hooks", "pre-push");
      fs.writeFileSync(hook, `#!/bin/sh\nprintf '${said}' >&2\nexit 1\n`, { mode: 0o755 });
      sh(work, "-c", "user.email=a@b.invalid", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
      sh(work, "remote", "add", "origin", bare);
      const result = await new GitWriter(work).push();
      check(`a rejected push, ${where} hook, ${shape}: the reason is shown`, result.ok === false && /^(remote: )?error: denied by policy 42$/.test(result.error), result);
    }
  }
}
for (const [text, shown] of [
  ["REMOTE: Fatal: no\rTo x", "REMOTE: Fatal: no"],
  ["Updating files: 50%\rfatal: x", "fatal: x"],
  ["reason\rhint", "hint"],
]) check(`gitError of ${JSON.stringify(text)}`, gitError(new Error(text)) === shown, gitError(new Error(text)));

// --- 4d: colour codes between `=` and a quote or a blank. Ahead of the Rust table, which owes these rows. ---
const green = `${ESC}[32m`;
for (const [given, shown] of [
  [`_authToken=${green}"INVENTEDSECRET"`, `_authToken=${green}"***"`],
  [`_password=${ESC}[1;32m INVENTEDSECRET`, `_password=${ESC}[1;32m ***`],
  [`_auth = ${ESC}[1m${ESC}[38:5:1m 'INVENTEDSECRET'`, `_auth = ${ESC}[1m${ESC}[38:5:1m '***'`],
  [`?token=\u009b32m"INVENTEDSECRET"`, `?token=\u009b32m"***"`],
  [`&amp;sig=${green} INVENTEDSECRET`, `&amp;sig=${green} ***`],
  [`;token=${green}"INVENTEDSECRET"`, `;token=${green}"***"`],
  [`;token=${green} INVENTEDSECRET`, `;token=${green} ***`],
  [`#access_token="${green}"INVENTEDSECRET`, `#access_token="${green}"***`],
]) check(`ahead of the Rust table: ${JSON.stringify(given)}`, mask.maskCredentials(given) === shown, mask.maskCredentials(given));
for (const [given, shown] of [
  // only `m` ends a colour code: another sequence is the value's start
  [`_authToken=${ESC}[2K"kept"`, `_authToken=***"kept"`],
  [`;token=${ESC}[1m${green} INVENTEDSECRET`, `;token=${ESC}[1m${green} ***`],
  [`#access_token=${ESC}[1m${green} INVENTEDSECRET`, `#access_token=${ESC}[1m${green} ***`],
]) check(`colour rule: ${JSON.stringify(given)}`, mask.maskCredentials(given) === shown, mask.maskCredentials(given));
check("...after a lost start too", mask.maskCut(null, `w=1&token=${green} "INVENTEDSECRET" kept`) === "*** kept", mask.maskCut(null, `w=1&token=${green} "INVENTEDSECRET" kept`));
check("a colour code directly before the value goes with it, as before", mask.maskCredentials(`_auth=${green}INVENTEDSECRET`) === "_auth=***");
for (const text of [";token = next()", ";token= next()", `?page=${green}"two"`, `_auth=${ESC}]0;t\u0007"x"`.slice(0, 6)]) {
  check(`unchanged: ${JSON.stringify(text)}`, mask.maskCredentials(text) === text, mask.maskCredentials(text));
}

// --- 4e: rules that no row of the table holds ---
for (const [label, shown, expected] of [
  ["a bidirectional control leaves a name", mask.scrub("a\u202eb\u2066c"), "abc"],
  ["a bidirectional control splits no key", mask.scrubLines("_au\u202eth=INVENTEDSECRET"), "_auth=***"],
  ["a terminal title goes whole", mask.scrubLines(`${ESC}]0;title\u0007rest`), "rest"],
  ["a terminal title splits no key", mask.scrubLines(`_au${ESC}]0;t${ESC}\\th=INVENTEDSECRET`), "_auth=***"],
  ["a no-break space ends a value", mask.maskCredentials("_auth=INVENTEDSECRET\u00a0kept"), "_auth=***\u00a0kept"],
  ["an ideographic space ends a value", mask.maskCredentials("?token=INVENTEDSECRET\u3000kept"), "?token=***\u3000kept"],
  ["a fragment key in capitals", mask.maskCredentials("#ID_TOKEN=INVENTEDSECRET"), "#ID_TOKEN=***"],
  ["a quote before `]` ends an authority", mask.maskCredentials('["//x"]a@b'), '["//x"]a@b'],
]) check(label, shown === expected, shown);

// --- 5: 1 MiB in linear time, the gate runner's path included ---
const sgr = (t) => t.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
for (const key of ["_auth=", "?token=", ";token=", "#id_token="]) {
  for (const unit of [`${ESC}[32m`, `${ESC}[32m `, `"${ESC}[0m`]) {
    const text = key + unit.repeat(Math.floor((1 << 20) / unit.length));
    const started = performance.now();
    mask.maskCredentials(text);
    mask.maskCut(null, `w${text}`);
    const ms = performance.now() - started;
    check(`linear on 1 MiB of ${JSON.stringify(unit)} after ${key}`, ms < 10_000, Math.round(ms));
  }
}
for (const unit of [`_auth=${ESC}[32m`, `?token=${ESC}[32m${ESC}[32m`]) {
  const text = unit.repeat(Math.floor((1 << 20) / unit.length));
  const started = performance.now();
  mask.maskCredentials(text);
  const ms = performance.now() - started;
  check(`linear on 1 MiB of ${JSON.stringify(unit)}`, ms < 10_000, Math.round(ms));
}
for (const unit of [`${ESC}[32m`,`${ESC}[32m_auth=x `, "m_auth=x ", "[0;0;0;0;0;0;0;0m_auth=x ", "0;0;0;0m_", "_auth=", "?token=", "//a@", "?sig=&amp;sig=#id_token=", `${ESC}[`]) {
  const text = unit.repeat(Math.floor((1 << 20) / unit.length));
  const started = performance.now();
  mask.scrubLines(text);
  mask.maskCutStripped("", text, sgr);
  mask.maskCutStripped(null, text, sgr);
  mask.maskCutStripped("x".repeat(4096), text, sgr);
  const ms = performance.now() - started;
  // a quadratic pass over 1 MiB takes minutes; a linear one, under a second for all four
  check(`linear on 1 MiB of ${JSON.stringify(unit)}`, ms < 10_000, Math.round(ms));
}

// --- 5b: every function that takes a caller's text, on the runs a hook can print. A quadratic pass takes minutes. ---
// writeError is not exported: it is gitError, or scrubLines of a work-tree refusal.
const takers = {
  gitError: (t) => gitError(new Error(t)),
  maskName: mask.maskName,
  scrub: mask.scrub,
  scrubLines: mask.scrubLines,
  scrubLastWritten: mask.scrubLastWritten,
  maskCredentials: mask.maskCredentials,
  "maskCut, lost start": (t) => mask.maskCut(null, t),
  "maskCut, cut start": (t) => mask.maskCut("x".repeat(4096), t),
  maskCutStripped: (t) => mask.maskCutStripped("", t, sgr),
  createMaskedTail: (t) => {
    const tail = mask.createMaskedTail(4096);
    tail.push(t);
    tail.read();
  },
};
for (const [label, make] of [
  ["blanks and a letter", (n) => `${" ".repeat(n)}x`],
  ["remote: repeated", (n) => "remote:".repeat(n / 7)],
  ["CR repeated", (n) => `${"\r".repeat(n)}x`],
]) {
  for (const mib of [1, 4]) {
    const text = make(mib << 20);
    for (const [name, run] of Object.entries(takers)) {
      const started = performance.now();
      run(text);
      const ms = performance.now() - started;
      check(`linear, ${name}: ${mib} MiB of ${label}`, ms < 4_000 * mib, Math.round(ms));
    }
  }
}

// --- 5c: a long run of what may stand before a value: a pattern that repeats a group throws instead ---
for (const [label, unit] of [["quotes", '"'], ["blanks", " "], ["colour codes and blanks", `${green} `]]) {
  const run = unit.repeat(Math.floor((16 << 20) / unit.length));
  for (const key of ["_auth=", "?token=", ";token=", "#id_token=", "w=1&token="]) {
    let shown;
    const started = performance.now();
    try { shown = key.startsWith("w") ? mask.maskCut(null, `${key}${run}INVENTEDSECRET`) : mask.maskCredentials(`${key}${run}INVENTEDSECRET`); }
    catch (e) { shown = `threw ${e.name}`; }
    const ms = Math.round(performance.now() - started);
    // after `;` and `#` a bare blank is not passed over, so the run ends at its first one
    const hidden = !(unit === " " && (key === ";token=" || key === "#id_token="));
    check(`16 MiB of ${label} after ${key}: no throw`, !shown.startsWith("threw") && shown.includes("INVENTEDSECRET") !== hidden, `${ms} ms ${shown.slice(0, 40)}`);
  }
}

console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
finishAndExit(failures ? 1 : 0);
