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
const { createFailingTestTracker, createFailureBlockTracker, createFirstFailureWindowTracker, extractFailingTest, runGateStep } = await import("../dist/orchestration/gate-runner.js");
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
  // any CSI in front of a quote is passed over (card b992a91a)
  [`_authToken=${ESC}[2K"INVENTEDSECRET"`, `_authToken=${ESC}[2K"***"`],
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

// --- 4f: a credential that a return or a terminal code cut off (card b992a91a). TypeScript only, so far ---
const sgr = (t) => t.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
const same = (label, fn, given) => check(`unchanged, ${label}: ${JSON.stringify(given)}`, mask[fn](given) === given, mask[fn](given));
const turns = (label, fn, given, shown) => check(`${label}: ${fn} ${JSON.stringify(given)}`, mask[fn](given) === shown, mask[fn](given));
const CR_URL = "https://bot:PLUM77";
const PADDED = "        \rremote: ";
// the `@` behind the return
turns("a password in front of a return", "maskCredentials", `${CR_URL}\r@host.example/x`, "https://***\r@host.example/x");
turns("...before the returns become line feeds", "scrubLines", `${CR_URL}\r@host.example/x`, "https://***\n@host.example/x");
turns("a token in front of a return", "maskCredentials", "https://PLUM77\r@host.example/x", "https://***\r@host.example/x");
// git's padding, `remote: ` and clear-line code between
turns("behind git's blanks and remote:", "maskCredentials", `remote: ${CR_URL}${PADDED}@host.example/x`, `remote: https://***${PADDED}@host.example/x`);
turns("behind a clear-line code after the return", "maskCredentials", `${CR_URL}${ESC}[K\rremote: ${ESC}[K@host.example/x`, `https://***\rremote: ${ESC}[K@host.example/x`);
turns("behind blanks and a clear-line code", "maskCredentials", `${CR_URL}  ${ESC}[K\r@host.example/x`, `https://***  ${ESC}[K\r@host.example/x`);
check("gitError: the line a remote hook's push gives", gitError(new Error(`remote: error: cannot reach ${CR_URL}${PADDED}@host.example/x        \nTo ../remote.git`)) === "remote: error: cannot reach https://***", gitError(new Error(`remote: error: cannot reach ${CR_URL}${PADDED}@host.example/x`)));
// a user name from a CRLF file: the password stands behind the return
turns("a return behind the user name", "maskCredentials", "https://bot\r:PLUM77@host.example/x", "https://bot\r:***@host.example/x");
turns("...through git's remote:", "scrubLines", `https://bot${PADDED}:PLUM77@host.example/x`, "https://bot        \nremote: :***@host.example/x");
turns("a return behind both", "maskCredentials", "https://bot\r:PLUM77\r@host.example/x", "https://bot\r:***\r@host.example/x");
// nothing behind the return: the text was cut, or its stream closed
for (const tail of ["\r", "  \r  ", `${PADDED}`, "\r\r"]) {
  turns("nothing behind the return", "maskCredentials", `${CR_URL}${tail}`, `https://***${tail}`);
}
// a code in front of the return is part of the authority, and goes with it
turns("nothing behind a clear-line code and the return", "maskCredentials", `${CR_URL}${ESC}[K\r`, "https://***\r");
check("a cut start in front of an ordinary return is not shown again", mask.maskCut("a", "b\r_auth=S3CRET") === "b\r_auth=***", mask.maskCut("a", "b\r_auth=S3CRET"));
check("a cut line that ends at its return is judged with its start", mask.maskCut("https://bo", "t:PLUM77\r") === "https://***\r", mask.maskCut("https://bo", "t:PLUM77\r"));
turns("nothing behind the return, a cut line", "maskCredentials", `GET ${CR_URL}\r`, "GET https://***\r");
for (const kept of [
  "http://127.0.0.1:8080\r", "at http://localhost:443.\r", '"http://a.example:80"\r', "http://[::1]\r", "http://[::1]:8080\r",
  "https://host.example\r", "https://host.example:\r", "http://127.0.0.1:${port}\r\n", "http://127.0.0.1:${port}\r\nnext", "//TODO: ratio\r",
  `${CR_URL}\r\n`, `${CR_URL}`,
]) same("nothing behind, or a CRLF", "maskCredentials", kept);
check("unchanged: a CRLF line judged with its cut start", mask.maskCut("http://127.0.0.1:", "${port}\r\nnext") === "${port}\r\nnext", mask.maskCut("http://127.0.0.1:", "${port}\r\nnext"));
check("a password cut off, judged with its cut start", mask.maskCut("https://bo", "t:PLUM77\r@host.example/x") === "https://***\r@host.example/x", mask.maskCut("https://bo", "t:PLUM77\r@host.example/x"));
// what must stay readable in front of a return
for (const kept of [
  "see https://host.example:8080\rdone", "remote: https://host.example:8080        \rremote: ok", "Receiving https://host.example\r 45% (9/20)\r100% done",
  "at https://host.example 12:30:05\r@ 12:31", "//ratio 3:2\r: ok", "cannot open //server/share\r\nC:\\Users\\x\\a.txt:12:3", "git@host.example:owner/repo.git\r@next",
  "ssh://git@host.example/o/r\r@next", "//git\r@host.example", "+url = https://a.example\r\n@@ -3 +3 @@", "// see https://a.example\r\n@Component()",
  "a;token = next(); b#access_token = x",
]) same("harmless", "maskCredentials", kept);
turns("the price: a port in front of a return and an @", "maskCredentials", "https://host.example:8080\r@scope/pkg", "https://***\r@scope/pkg");
// a password that holds an `@` in front of the return: with an `@` behind it, all in front is userinfo
for (const [label, given, shown] of [
  ["a password with an @", "https://bot:PL@UM77\r@host.example/x", "https://***\r@host.example/x"],
  ["...in git's wire form", `https://bot:PL@UM77${PADDED}@host.example/x`, `https://***${PADDED}@host.example/x`],
  ["...behind a split user name", "https://bot\r:PL@UM77\r@host.example/x", "https://bot\r:***\r@host.example/x"],
  ["...a split user name, its @ on the same line", "https://bot\r:PL@UM77@host.example/x", "https://bot\r:***@host.example/x"],
  ["the price: a userinfo loses its host in front of a return and an @", "https://bot:x@host.example\r@scope/pkg", "https://***\r@scope/pkg"],
]) turns(label, "maskCredentials", given, shown);
same("a userinfo in front of a return and no @", "maskCredentials", "ssh://git@host.example\rdone");
// a user name that is an e-mail address, from a CRLF file: the `@` in front does not say where the password stands
const MAIL = "https://me@corp.example";
for (const [label, given, shown] of [
  ["an e-mail user name", `${MAIL}\r:PLUM77@host.example/x`, "https://***\r:***@host.example/x"],
  ["...in git's wire form", `remote: ${MAIL}${PADDED}:PLUM77@host.example/x`, `remote: https://***${PADDED}:***@host.example/x`],
  ["...and a return behind the password", `${MAIL}\r:PL@UM77\r@host.example/x`, "https://***\r:***\r@host.example/x"],
]) turns(label, "maskCredentials", given, shown);
turns("a userinfo keeps a port behind the return", "maskCredentials", "https://bot:x@host.example\r:80 retry", "https://***@host.example\r:80 retry");
// a zone name holds letters
for (const kept of ["http://[fe80::1%eth0]:80\r", "http://[fe80::1%25en-0.1]\r"]) same("an address with a zone", "maskCredentials", kept);
// a port has five digits at most, and a code behind it is no part of it
turns("six digits are a password", "maskCredentials", "https://bot:123456\r", "https://***\r");
same("a port with a code behind it", "maskCredentials", `http://localhost:8080${ESC}[0m\r`);
turns("remote: with no blank behind it", "maskCredentials", `${CR_URL}\rremote:@host.example/x`, "https://***\rremote:@host.example/x");
turns("another ESC designation than G0", "maskCredentials", `_auth=${ESC})0"PLUM77"`, `_auth=${ESC})0"***"`);
// codes in front of a value
turns("two blanks behind a code after ;", "maskCredentials", `a;refresh_token=${ESC}[4m  PLUM77`, `a;refresh_token=${ESC}[4m  ***`);
for (const fn of ["scrubLines", "scrub", "scrubLastWritten"]) {
  turns("a code that is stripped still counts", fn, `a;refresh_token=${ESC}[4m PLUM77`, "a;refresh_token= ***");
  turns("...after # too", fn, `#access_token=${ESC}[4m  PLUM77`, "#access_token=  ***");
  turns("tput sgr0 before a quoted value", fn, `_auth=${ESC}(B${ESC}[m"PLUM77"`, '_auth="***"');
}
turns("an ESC( designation", "maskCredentials", `_authToken=${ESC}(B "PLUM77"`, `_authToken=${ESC}(B "***"`);
turns("tput sgr0 with SI", "maskCredentials", `_auth=${ESC}[m\u000f"PLUM77"`, `_auth=${ESC}[m\u000f"***"`);
turns("another CSI than a colour", "maskCredentials", `_auth=${ESC}[2K"PLUM77"`, `_auth=${ESC}[2K"***"`);
check("a code is kept through a gate line's own stripping", mask.maskCutStripped("", `a;token=${green} PLUM77`, sgr) === "a;token= ***", mask.maskCutStripped("", `a;token=${green} PLUM77`, sgr));
check("...one split by a cut", mask.maskCutStripped("a;token=", `${green}  PLUM77`, sgr) === "a;token=  ***", mask.maskCutStripped("a;token=", `${green}  PLUM77`, sgr));
// a code whose final character is an `@`, which the gate's own stripping leaves in: a mark would take the sign
for (const [label, given] of [
  ["a code that is the sign of a userinfo", `https://bot:PLUM77=${ESC}[@ x`],
  ["...and a real sign behind a code", `https://bot:PLUM77=${ESC}[m"@ x`],
]) check(label, mask.maskCutStripped("", given, sgr) === "https://***@ x", mask.maskCutStripped("", given, sgr));
same("a code with no quote or blank behind it", "maskCredentials", `x=${ESC}[32m ok${ESC}[0m;y`);
// the marks that stand for a code take no character of the text with them
const marks = ["\ufffe", ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(0xfdd0 + i))];
turns("a text's own noncharacter stays, and the value is still hidden", "scrubLines", `\ufffe \ufdd0 a;token=${ESC}[4m  PLUM77`, "\ufffe \ufdd0 a;token=  ***");
same("noncharacters and no secret", "scrubLines", `x=${marks[0]} y ${marks[1]}= "z"`);
check("a text that holds every mark keeps them all", mask.scrubLines(`${marks.join("")} _auth=${ESC}[m"PLUM77"`) === `${marks.join("")} _auth="***"`, mask.scrubLines(`${marks.join("")} x`));
// a cut that took the key and left a code, or a piece of one
for (const code of [`${ESC}[36m`, "[36m", "36m", "6m", "m", "\u009b36m", `${ESC}(B${ESC}[m`]) {
  check(`lost start, code first: ${JSON.stringify(code)}`, mask.maskCut(null, `${code} "PLUM77" end`) === "*** end", mask.maskCut(null, `${code} "PLUM77" end`));
}
check("lost start: a blank is enough", mask.maskCut(null, "36m PLUM77 end") === "*** end", mask.maskCut(null, "36m PLUM77 end"));
check("lost start: a word that is no code takes no second word", mask.maskCut(null, 'item "kept" end') === '*** "kept" end', mask.maskCut(null, 'item "kept" end'));

// A mark must not stand in for a code whose ESC ended something, or whose `=` the strip takes away
for (const [label, given, shown] of [
  ["a code that ends a title, then a key", `${ESC}]0;x=${ESC}[32m "a" _authToken=${ESC}[32mPLUM77`, '[32m "a" _authToken=***'],
  ["...a quoted key and a BEL", `${ESC}]0;x=${ESC}[m "_authToken=\u0007PLUM77`, '[m "_authToken=***'],
  ["...a URL", `${ESC}]0;x=${ESC}[32m "a" https://bot:${ESC}[1mPLUM77@host.example/x`, '[32m "a" https://***@host.example/x'],
  ["an `=` inside an unfinished sequence", `_authToken${ESC}[=${ESC}[m =PLUM77`, "_authToken =***"],
  ["a harmless line behind a title is not lost", `${ESC}]0;x=${ESC}[32m "a" https://bot:PLUM77@host.example/x`, '[32m "a" https://***@host.example/x'],
]) for (const fn of ["scrubLines", "scrub", "scrubLastWritten"]) turns(label, fn, given, shown);

// The rule itself, on generated text: what is hidden when no code is marked stays hidden when codes are marked. A
// text that already holds every mark gets none, so the same text behind all of them is the reference.
{
  const atoms = [`${ESC}]0;`, `${ESC}]`, "\u009d", `${ESC}[`, "\u009b", `${ESC}[32m`, `${ESC}[m`, `${ESC}(B`, `${ESC}(`, "\u000f", "\u0007", `${ESC}\\`,
    "\r", "\n", " ", " ", " ", "  ", '"', '"', "'", "=", "=", "=", ";", "#", "?", "&", "token", "_auth", "Token", "_authToken=", "_auth=", ";token=",
    "?token=", "#id_token=", "https://", "//", "bot", ":", "@host", "x", "m", "[", "/",
    // the shapes that need several pieces in a row: an `=` with a code behind it, and what a code can end or finish
    `=${ESC}[32m `, `=${ESC}[m "`, `=${ESC}(B "`, `=${ESC}[m `, `${ESC}]0;x`, `${ESC}[=`, "_authToken", "https://bot:", `${ESC}[1m`];
  let seed = 0x992a91a;
  const random = (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const readers = {
    scrubLines: mask.scrubLines,
    scrub: mask.scrub,
    scrubLastWritten: mask.scrubLastWritten,
    maskCutStripped: (t) => mask.maskCutStripped("", t, sgr),
  };
  const leaks = [];
  let hidden = 0;
  const started = performance.now();
  for (let run = 0; run < 6000; run++) {
    let secrets = 0;
    let text = Array.from({ length: 3 + random(16) }, () => (random(6) ? atoms[random(atoms.length)] : `PLUM${secrets++}Z`)).join("");
    if (!random(4)) text = text.slice(random(6), text.length - random(6));
    for (const [name, read] of Object.entries(readers)) {
      const reference = read(`${marks.join("")}\n${text}`);
      const shown = read(text);
      for (let i = 0; i < secrets; i++) {
        const secret = `PLUM${i}Z`;
        if (!text.includes(secret) || reference.includes(secret)) continue;
        hidden++;
        if (shown.includes(secret)) leaks.push([name, text, reference.replaceAll(marks.join(""), ""), shown]);
      }
    }
  }
  const ms = Math.round(performance.now() - started);
  check("generated text: the corpus hides secrets to lose", hidden > 500, hidden);
  check("generated text: no mark shows what was hidden without it", leaks.length === 0, [leaks.length, ...leaks.sort((a, b) => a[1].length - b[1].length).slice(0, 3)]);
  check("generated text: in time", ms < 30_000, ms);
}

// --- 4g: the same through the real gate runner: its ring, its splitter and its trackers ---
{
  const dir = mkdtempManaged("loom-mask-gate-");
  fs.writeFileSync(path.join(dir, "emit.js"), `const {parts,code,delay}=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8"));let i=0;
(function next(){if(i>=parts.length){process.exitCode=code;return;}process.stdout.write(Buffer.from(parts[i++],"base64"),()=>setTimeout(next,delay));})();`);
  let runs = 0;
  const gate = async (parts, code, delay = 60) => {
    const file = `parts${runs++}.json`;
    fs.writeFileSync(path.join(dir, file), JSON.stringify({ code, delay, parts: parts.map((part) => Buffer.from(part).toString("base64")) }));
    let chunks = 0;
    const result = await runGateStep(`node emit.js ${file}`, dir, 120_000, undefined, false, undefined, { onOutput: () => chunks++ });
    return { ...result, chunks };
  };

  // the FAILURES: block of a long run, each password cut off by a return and the two halves cut at every offset
  const line = `error: cannot reach ${CR_URL}${PADDED}@host.example/x\n`;
  const cuts = Array.from({ length: line.length - 1 }, (_, at) => [line.slice(0, at + 1), line.slice(at + 1)]).flat();
  const block = await gate(["ok\n".repeat(1500), "FAILURES:\n", ...cuts], 1);
  check("the pieces arrived apart", block.chunks > line.length, block.chunks);
  const shown = block.outputTail.split("\n").filter((part) => part.includes("cannot reach"));
  check("gate block: every cut of the line is there", shown.length === line.length - 1, shown.length);
  check("gate block: no cut shows the password", !block.outputTail.includes("PLUM77"), shown.find((part) => part.includes("PLUM77")));

  const window = await gate(["ok\n".repeat(1500), "thread 't' panicked at src/a.rs:1:1:\n", `${CR_URL}\r`, "@host.example/x\n"], 1);
  check("gate window: the password is hidden", window.outputTail.includes("panicked") && window.outputTail.includes("https://***") && !window.outputTail.includes("PLUM77"), window.outputTail);
  const named = await gate([`FAIL ${CR_URL}\r`, "@host.example/x\n"], 1);
  check("gate failing test: the password is hidden", named.failingTest?.startsWith("FAIL https://***") === true && !named.failingTest.includes("PLUM77"), named.failingTest);
  const closed = await gate(["ok\n".repeat(1500), "FAILURES:\n", `error: cannot reach ${CR_URL}\r`], 1);
  check("gate block: the stream closed behind the return", closed.outputTail === "FAILURES:\nerror: cannot reach https://***", closed.outputTail);
  const marker = await gate([`FAIL lone-return.mjs\r`], 1);
  check("a marker the stream left behind a return is read without it", marker.failingTest === "FAIL lone-return.mjs", marker.failingTest);

  // the splitter keeps a return in its line in front of ":" and of a code, however the chunks fall
  for (const [label, printed] of [
    ["a split user name", "https://bot\r:PLUM77@host.example/x"],
    ["a clear-line code behind remote:", `${CR_URL}\rremote: ${ESC}[K@host.example/x`],
  ]) {
    const whole = `error: cannot reach ${printed}\n`;
    const leaked = [];
    for (let at = 1; at <= whole.length; at++) {
      const tracker = createFailureBlockTracker();
      for (const part of ["FAILURES:\n", whole.slice(0, at), whole.slice(at)]) tracker.feed(Buffer.from(part));
      const out = tracker.result() ?? "";
      if (!out.includes("cannot reach") || out.includes("PLUM77")) leaked.push(at);
    }
    check(`gate splitter, ${label}: hidden at every cut`, leaked.length === 0, leaked);
  }

  // a character of three or four bytes, cut behind its second or third at the seam
  for (const [character, at] of [["\u20ac", 2], ["\u{1f600}", 3]]) {
    const bytes = Buffer.from(character);
    const split = await gate([Buffer.concat([Buffer.from("head "), bytes.subarray(0, at)]), Buffer.concat([bytes.subarray(at), Buffer.from(" tail")]), `\n${"z".repeat(4084)}\n`], 0);
    check(`gate ring: a character of ${bytes.length} bytes stays whole at the seam`, split.outputTail.startsWith(`${character} tail`), split.outputTail.slice(0, 20));
  }
  // many chunks that end inside a character: the ring must still count what it holds. A value of 3000 characters
  // then masks to three, so what is shown says how much the ring kept
  const euro = Buffer.from("\u20ac");
  const piece = Buffer.concat([euro.subarray(2), Buffer.from(`${"x".repeat(32)}\n`), euro.subarray(0, 2)]);
  const grown = await gate([...Array(150).fill(piece), Buffer.concat([euro.subarray(2), Buffer.from(`\n_auth=${"s".repeat(3000)}\n`)])], 0, 30);
  check("gate ring: stays at its cap when chunks end inside a character", grown.outputTail.endsWith("_auth=***") && grown.outputTail.length <= 1099, grown.outputTail.length);

  // the ring: keep it just over 4096 bytes, so that exactly the first chunk goes, half a U+009B with it
  const halves = [Buffer.concat([Buffer.from("_auth="), Buffer.from([0xc2])]), Buffer.concat([Buffer.from([0x9b]), Buffer.from('36m "PLUM77" end')])];
  const seam = await gate([...halves, `\n${"z".repeat(4074)}\n`], 0);
  check("gate ring: the pieces arrived apart", seam.chunks >= 3, seam.chunks);
  check("gate ring: a character split at the seam hides no code", seam.outputTail.includes('"***" end') && !seam.outputTail.includes("PLUM77"), seam.outputTail.slice(0, 40));
  const lost = await gate([`${"q".repeat(5000)} _auth=`, `${green} "PLUM77" end`, `\n${"z".repeat(4040)}\n`], 0);
  check("gate ring: a lost start before a code", lost.outputTail.includes("*** end") && !lost.outputTail.includes("PLUM77"), lost.outputTail.slice(0, 40));
}

// --- 4h: the returns and codes above stay linear. A quadratic pass over 1 MiB takes minutes. ---
for (const [label, head, unit] of [
  ["//u and a return", "", "//u\r"], ["//u, a return and a colon", "", "//u\r:"], ["blanks and returns", "//u", " \r"], ["codes and blanks after =", "_auth=", `${ESC}[m `],
  ["= inside codes", "", `=${ESC}[=`], ["code after code", "", `;token=${ESC}(B`], ["returns and remote:", "//u:p", "\rremote: "],
]) {
  const text = head + unit.repeat(Math.floor((1 << 20) / unit.length));
  const started = performance.now();
  mask.maskCredentials(text);
  mask.scrubLines(text);
  for (const make of [createFailureBlockTracker, createFirstFailureWindowTracker, createFailingTestTracker]) {
    const tracker = make();
    tracker.feed(Buffer.from(`FAILURES:\n${text.slice(0, 1 << 18)}`));
    tracker.result();
  }
  const ms = performance.now() - started;
  check(`linear on 1 MiB of ${label}`, ms < 10_000, Math.round(ms));
}

// --- 5: 1 MiB in linear time, the gate runner's path included ---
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
