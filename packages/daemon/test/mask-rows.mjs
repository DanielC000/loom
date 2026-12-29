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

const ESC = "\u001b";
const green = `${ESC}[32m`;
const sgr = (t) => t.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");

// The rows run in families, side by side: this file runs the rules; `mask-time-*.mjs` set MASK_FAMILY and import it
// for one of the others. The blocks below are not indented for it.
const family = globalThis.MASK_FAMILY ?? "rules";

if (family === "rules") {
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
// A listing counts as whole only when it ends with the marker it was asked with, as real git lists it.
const listingEnd = (args) => `${args.find((a) => a.startsWith("loom.listingend")).replace(/=1$/, "")}\n1\0`;
const listed = (name) => ({ raw: async (args) => `merge.${name}.driver\ntrue\0${listingEnd(args)}` });
{
  const message = await assertNoLiveMergeDrivers({ raw: async () => "merge.x.driver\ntrue\0" }, [], ["merge"]).then(() => "", (e) => e.message);
  check("a listing without its end marker is no answer", message.includes("git gave no answer"), message);
}
for (const [label, name] of [["carries =", "https://bob:INVENTEDSECRET@r.invalid/x?a=b"], ["is still live", "https://bob:INVENTEDSECRET@r.invalid/x"]]) {
  const git = listed(name);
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
const driverRefusal = async (name) => assertNoLiveMergeDrivers(listed(name), [], ["merge"]).then(() => "", (e) => e.message);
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
const same =(label, fn, given) => check(`unchanged, ${label}: ${JSON.stringify(given)}`, mask[fn](given) === given, mask[fn](given));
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

// A mark must not stand in for a code whose ESC ended something, or whose `=` the strip takes away. A title without an
// end does not take that ESC along, so the code behind it goes whole and none of it is left to stand for a value.
for (const [label, given, shown] of [
  ["a code that ends a title, then a key", `${ESC}]0;x=${ESC}[32m "a" _authToken=${ESC}[32mPLUM77`, ' "a" _authToken=***'],
  ["...a quoted key and a BEL", `${ESC}]0;x=${ESC}[m "_authToken=\u0007PLUM77`, ' "_authToken=***'],
  ["...a URL", `${ESC}]0;x=${ESC}[32m "a" https://bot:${ESC}[1mPLUM77@host.example/x`, ' "a" https://***@host.example/x'],
  ["an `=` inside an unfinished sequence", `_authToken${ESC}[=${ESC}[m =PLUM77`, "_authToken =***"],
  ["a harmless line behind a title is not lost", `${ESC}]0;x=${ESC}[32m "a" https://bot:PLUM77@host.example/x`, ' "a" https://***@host.example/x'],
  ["a key in a title without an end", `\\${ESC}]a_auth${ESC}[38:5:1mToken=PLUM77`, "\\Token=***"],
]) for (const fn of ["scrubLines", "scrub", "scrubLastWritten"]) turns(label, fn, given, shown);
// The title does not take the ESC of the designation, so nothing of that stands for the value.
turns("a title without an end, then a designation for a value", "scrub", `_authToken=${ESC}]${ESC}(B\rPLUM77`, "_authToken=***");

// A key can be split INSIDE a code, where only a view reads it, and a secret can sit in a code behind a split key
// outside it. The functions that keep codes must mask it all the same: a cut or an eviction behind them takes the
// code's introducer off, and what it held is then plain text.
{
  const { shownRunner, shownOutput } = await import("../dist/git/shown-text.js");
  const { neutraliseOneLineText } = await import("../dist/sessions/neutralise-frames.js");
  const HOLDERS = {
    "a title": [`${ESC}]0;`, "\u0007"], "a title ended by ESC backslash": [`${ESC}]0;`, `${ESC}\\`], "a link": [`${ESC}]8;;`, "\u0007"],
    "an 8-bit title": ["\u009d0;", "\u009c"], "a device string": [`${ESC}P`, `${ESC}\\`], "an application string": [`${ESC}_`, `${ESC}\\`],
    "an 8-bit device string": ["\u0090", "\u009c"],
  };
  const INVISIBLE = { "nothing": "", "a zero-width space": "\u200b", "a soft hyphen": "\u00ad", "a word joiner": "\u2060" };
  const KEYS = [["_auth", "Token=PLUM77"], ["_pass", "word=PLUM77"], ["?to", "ken=PLUM77"], ["https:/", "/bot:PLUM77@h.invalid/"]];
  const evicted = (t, run) => { const cut = t.indexOf("PLUM"); return run(mask.growCutStart("", t.slice(0, cut)), t.slice(cut)); };
  const ENTRIES = {
    maskCredentials: (t) => mask.maskCredentials(t), maskCut: (t) => mask.maskCut("", t),
    createMaskedTail: (t) => { const tail = mask.createMaskedTail(4096); tail.push(t); return tail.read(); },
  };
  const bad = {};
  const judge = (entry, out, what) => { if (out.includes("PLUM")) (bad[entry] ??= []).push(what); };
  for (const [holder, [open, close]] of Object.entries(HOLDERS)) {
    for (const [name, gap] of Object.entries(INVISIBLE)) {
      for (const [first, rest] of KEYS) {
        const text = `${open}${first}${gap}${rest}${close} ok`;
        for (const [entry, run] of Object.entries(ENTRIES)) judge(`${entry}, the key in the code`, run(text), `${holder}, ${name}, ${first}`);
      }
    }
    // The secret in the code, its key in front of it: split by what only a view reads through.
    for (const gap of ["\u200b", "\u0001", "\u007f"]) {
      for (const [first, rest] of [["_auth", "Token="], ["?to", "ken="]]) {
        const text = `${first}${gap}${rest}${open}PLUM77${close} ok`;
        for (const [entry, run] of Object.entries(ENTRIES)) judge(`${entry}, the key outside`, run(text), `${holder}, ${JSON.stringify(gap)}, ${first}`);
      }
    }
  }
  // Behind a key split by a CONTROL, parameters are a named limit: the key reads only once the codes are gone.
  for (const gap of ["\u200b"]) {
    for (const [first, rest] of [["_auth", "Token="], ["?to", "ken="]]) {
      const out = mask.maskCredentials(`${first}${gap}${rest}${ESC}[770770770770Ax`);
      check(`long parameters behind a key split by ${JSON.stringify(gap)}: masked in their code`, !out.includes("770770"), out);
    }
  }
  // Split by a control inside the code, no view that takes the code out whole looks at it: the body is judged alone.
  for (const [holder, [open, close]] of Object.entries(HOLDERS)) {
    for (const gap of ["\u0001", "\u007f", "\u000f"]) {
      for (const [first, rest] of KEYS) {
        const text = `${open}${first}${gap}${rest}${close} ok`;
        for (const [entry, run] of Object.entries(ENTRIES)) judge(`${entry}, the key in the code`, run(text), `${holder}, ${JSON.stringify(gap)}, ${first}`);
      }
    }
  }
  for (const title of ["C:\\Users\\me\\repo", "user@host: ~/src/_auth", "build #12 \u2014 pnpm test", "\u200bvim = token?", "npm\u0001run _authToken", "git@h.invalid:org/repo"]) {
    for (const [open, close] of [[`${ESC}]0;`, "\u0007"], [`${ESC}P`, `${ESC}\\`]]) {
      same("an ordinary title or device string", "maskCredentials", `${open}${title}${close} ok`);
    }
  }
  for (const entry of Object.keys(ENTRIES)) {
    for (const where of ["the key in the code", "the key outside"]) {
      const got = bad[`${entry}, ${where}`];
      check(`${entry}, ${where}: what a code holds is masked`, got === undefined, got?.slice(0, 4));
    }
  }
  // A title may hold a return and U+009B: what a code holds is what the pattern that found the code read, or the
  // rest of it stays. A title or a device string, a key in front of it split by what only a view reads through.
  for (const [held, content] of [["a return", "a\rPLUM77"], ["U+009B", "a\u009bPLUM77"]]) {
    for (const gap of ["\u200b", "\u0001"]) {
      for (const [first, rest] of [["_auth", "Token="], ["?to", "ken="]]) {
        const text = `${first}${gap}${rest}${ESC}]0;${content}\u0007 ok`;
        const run = {
          ...ENTRIES, scrub: mask.scrub, scrubLines: mask.scrubLines, scrubLastWritten: mask.scrubLastWritten, maskName: mask.maskName,
          gitError: (t) => gitError(new Error(t)), "lookFailure's chain": (t) => neutraliseOneLineText(mask.maskCredentials(t)),
          // It does not look through a control character, so a key split by one is none to it (main too).
          ...(gap === "\u0001" ? {} : { maskCutStripped: (t) => mask.maskCutStripped("", t, sgr) }),
          "maskCut of an evicted front, then shownOutput": (t) => shownOutput(evicted(t, mask.maskCut)),
          "createMaskedTail cut at the secret": (t) => { const tail = mask.createMaskedTail(t.length - t.indexOf("PLUM")); tail.push(t); return tail.read(); },
        };
        const shows = Object.entries(run).filter(([, fn]) => fn(text).includes("PLUM")).map(([name]) => name);
        check(`a title that holds ${held}, key split by ${JSON.stringify(gap)}, ${first}: nothing of it is shown`, shows.length === 0, shows);
      }
    }
  }
  // The key needs no splitting for it: `valueStart` ends a title where the other patterns do.
  for (const [held, content] of [["a return", "a\rPLUM77"], ["U+009B", "a\u009bPLUM77"]]) {
    for (const key of ["_authToken=", "?token="]) {
      const run = { ...ENTRIES, "lookFailure's chain": (t) => neutraliseOneLineText(mask.maskCredentials(t)) };
      // With nothing visible behind the title no other reading finds a value there to be replaced by what it holds.
      for (const behind of [" ok", "", "\nnext"]) {
        const text = `${key}${ESC}]0;${content}\u0007${behind}`;
        const shows = Object.entries(run).filter(([, fn]) => fn(text).includes("PLUM")).map(([name]) => name);
        check(`a title that holds ${held}, the key whole, ${key}, then ${JSON.stringify(behind)}: nothing of it is shown`, shows.length === 0, shows);
      }
    }
  }
  // A title that begins with the return or the CSI introducer: what `valueStart` reads alone decides it.
  for (const [held, content] of [["a return first", "\rPLUM77"], ["U+009B first", "\u009bPLUM77"]]) {
    for (const key of ["_authToken=", "?token="]) {
      const text = `${key}${ESC}]${content}\u0007`;
      const run = { ...ENTRIES, "lookFailure's chain": (t) => neutraliseOneLineText(mask.maskCredentials(t)) };
      const shows = Object.entries(run).filter(([, fn]) => /LUM77/.test(fn(text))).map(([name]) => name);
      check(`a title with ${held}, the key whole, ${key}: nothing of it is shown`, shows.length === 0, shows);
    }
  }
  // A key behind a return in a title: only the body's own reading sees one split by a control such as VT.
  for (const [holder, [open, close]] of Object.entries(HOLDERS)) {
    if (holder.includes("device") || holder.includes("application")) continue;
    const out = mask.maskCredentials(`${open}x\r_auth\u000bToken=PLUM77${close} ok`);
    check(`a key behind a return, split by VT, in ${holder}: masked`, !out.includes("PLUM"), out);
  }
  // What only the body's own reading sees, and where it puts the mask: not one character early or late.
  for (const [name, split] of [["VT", "\u000b"], ["FF", "\u000c"], ["U+2028", "\u2028"], ["U+2029", "\u2029"], ["U+009B", "\u009b"]]) {
    const given = `${ESC}]0;_auth${split}Token=PLUM77 x\u0007 ok`;
    const got = mask.maskCredentials(given);
    check(`a key split by ${name} in a title: exactly the value is masked`, got === `${ESC}]0;_auth${split}Token=*** x\u0007 ok`, got);
  }
  // A title without an end: only its introducer is stepped over, so what is masked behind a key does not grow.
  for (const [given, shown] of [
    [`_authToken=${ESC}]\rordinary words stand here`, `_authToken=${ESC}]\rordinary words stand here`],
    [`_authToken=${ESC}]0;ordinary\rmore words`, `_authToken=${ESC}]***\rmore words`],
    ["_authToken=\u009d\rordinary words", "_authToken=\u009d\rordinary words"],
    [`?token=${ESC}]title\r\nnext line`, `?token=${ESC}]***\r\nnext line`],
  ]) same_as_before(given, shown);
  function same_as_before(given, shown) {
    const got = mask.maskCredentials(given);
    check(`a title without an end masks no more than before: ${JSON.stringify(given)}`, got === shown, got);
  }
  // The same through the real gate runner: its ring takes the front off, and with it what says a title stands there.
  {
    const { runGateSequential } = await import("../dist/orchestration/gate-runner.js");
    const dir = mkdtempManaged("loom-mask-title-");
    const gate = shownRunner(runGateSequential);
    for (const [held, content] of [["a return", "a\rPLUM77"], ["U+009B", "a\u009bPLUM77"]]) {
      const text = `_auth\u200bToken=${ESC}]0;${content}\u0007 \n`;
      // filled up so that the ring, of 4096, starts at the secret, or where its mask stands
      const masked = mask.maskCut("", `${text}b`).slice(0, -1);
      const from = masked.indexOf("PLUM");
      fs.writeFileSync(path.join(dir, "emit.js"), `process.stdout.write(${JSON.stringify(text + "b".repeat(4096 - (from < 0 ? masked.length - 12 : masked.length - from)))})`);
      const result = await gate("node emit.js", dir, 120_000);
      check(`a title that holds ${held}, the real gate runner's tail through shownRunner: not shown`, result.passed && !result.outputTail.includes("PLUM"), result.outputTail.slice(0, 40));
    }
  }
  // The chains: each takes the front or the ESC off behind the mask.
  const inTitle = `${ESC}]0;_auth\u200bToken=PLUM77\u0007 ok`;
  const chains = {
    "maskCut of an evicted front, then shownOutput": () => shownOutput(evicted(inTitle, mask.maskCut)),
    "a slice behind the mask, then shownOutput": () => { const out = mask.maskCut("", inTitle); return shownOutput(out.slice(Math.max(0, out.indexOf("PLUM")))); },
    "lookFailure's chain": () => neutraliseOneLineText(mask.maskCredentials(inTitle)),
    "createMaskedTail, a compute host's stored tail": () => ENTRIES.createMaskedTail(inTitle),
  };
  for (const [name, run] of Object.entries(chains)) {
    const out = run();
    check(`${name}: what the title held is not shown`, !out.includes("PLUM"), out);
  }
  const gate = await shownRunner(async () => ({ outputTail: evicted(inTitle, mask.maskCut) }))();
  check("an evicted gate tail through shownRunner: what the title held is not shown", !gate.outputTail.includes("PLUM"), gate.outputTail);
}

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

// --- 4f2: several patterns describe a code. Where each ends, over every character, is held here: a pattern that
// changes moves a row, and each difference between two rows is wanted, or a leak. ---
{
  const invisible = await import("../dist/security/invisible.js");
  const patterns = {
    UNSEEN_AT: invisible.UNSEEN_AT, COMPLETE_CODES: invisible.COMPLETE_CODES, TERMINAL_CODES: invisible.TERMINAL_CODES,
    TERMINAL_SEQUENCES: invisible.TERMINAL_SEQUENCES, CODE_BODIES: invisible.CODE_BODIES, CODE: mask.CODE, SKIPPED: mask.SKIPPED,
  };
  const characters = [...Array.from({ length: 0xa1 }, (_, i) => i), 0x200b, 0x2028, 0xfeff];
  const hex = (c) => c.toString(16).padStart(2, "0");
  const ranges = (list) => {
    const parts = [];
    for (let i = 0; i < list.length; i++) {
      const from = i;
      while (list[i + 1] === list[i] + 1) i++;
      parts.push(i > from ? `${hex(list[from])}-${hex(list[i])}` : hex(list[from]));
    }
    return parts.join(" ");
  };
  /** The characters behind `head` that the pattern does not go past, or null when it goes past none. */
  const stops = (pattern, head, behind) => {
    const at = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}y`);
    const held = characters.filter((c) => {
      at.lastIndex = 0;
      const found = at.exec(`${head}${String.fromCharCode(c)}${behind}`);
      return !found || found[0].length <= head.length + 1;
    });
    return held.length === characters.length ? null : ranges(held);
  };
  // A CSI ends at its final character, a control and anything behind `~`. CODE, and SKIPPED with it, has no
  // intermediates (20-2f): they are the codes the gate's runner strips and a colour or charset switch writes.
  const CSI = "00-1f 40-a0 200b 2028 feff";
  const CSI_PLAIN = "00-2f 40-a0 200b 2028 feff";
  // A title ends at a BEL (07), a line feed (0a), an ESC and U+009C. Beyond that:
  // - U+009D: a title holds no introducer of its own where a failed one would be read again from the next.
  // - the DCS-like introducers (90 98 9e 9f): CODE_BODIES takes each string's body by itself.
  // A return (0d) and U+009B end no title: what one pattern holds, each does, or what follows would show.
  const TITLE = "07 0a 1b 9c";
  const COMPLETE_TITLE = "07 0a 1b 9c-9d";
  // A DCS-like string holds no line break, ESC or introducer of one. CODE_BODIES reads titles too: a BEL (07) ends a
  // body there, and a return does not, so a key behind one is judged.
  const STRING = "0a 0d 1b 90 98 9c 9e-9f";
  const BODY = "07 0a 1b 90 98 9c-9f";
  const CODES = { CODE: CSI_PLAIN, SKIPPED: CSI_PLAIN };
  const title = { UNSEEN_AT: COMPLETE_TITLE, COMPLETE_CODES: COMPLETE_TITLE, TERMINAL_CODES: TITLE, TERMINAL_SEQUENCES: TITLE, CODE_BODIES: BODY };
  const csi = { UNSEEN_AT: CSI, COMPLETE_CODES: CSI, TERMINAL_CODES: CSI, TERMINAL_SEQUENCES: CSI, ...CODES };
  const string = { UNSEEN_AT: STRING, COMPLETE_CODES: STRING, TERMINAL_CODES: STRING, CODE_BODIES: BODY };
  for (const [name, head, behind, expected] of [
    ["CSI", `${ESC}[1`, "m", csi], ["8-bit CSI", "\u009b1", "m", csi],
    ["title", `${ESC}]a`, "b\u0007", title], ["8-bit title", "\u009da", "b\u009c", title],
    ["device string", `${ESC}Pa`, `b${ESC}\\`, string], ["8-bit device string", "\u0090a", "b\u009c", string],
  ]) {
    const got = Object.fromEntries(Object.entries(patterns).map(([pattern, at]) => [pattern, stops(at, head, behind)]).filter(([, held]) => held !== null));
    const moved = Object.keys({ ...got, ...expected }).filter((pattern) => got[pattern] !== expected[pattern]);
    check(`code patterns, ${name}: each ends where the table says`, moved.length === 0, moved.map((p) => [p, got[p] ?? "goes past none"]));
  }
}

// --- 4f3: a text too long to mask whole: the line its window cuts goes whole, wherever the cut falls in it. A cut
// line may have lost the `@`, and what a code took of its `//` or a device string's `/` then reads as the end. ---
{
  const { shownHead, shownLine, maskableEnds } = await import("../dist/git/shown-text.js");
  const WINDOW = 64 * 1024;
  const SECRET = "PLUM77QUAD88";
  const pieces = Array.from({ length: SECRET.length - 2 }, (_, i) => SECRET.slice(i, i + 3));
  const run = {
    shownHead: (t) => shownHead(t, Number.POSITIVE_INFINITY),
    shownLine: (t) => shownLine(t, Number.POSITIVE_INFINITY),
    maskableEnds: (t) => mask.scrubKeepingReturns(maskableEnds(t)),
    gitError: (t) => gitError(new Error(t)),
  };
  const shows = {};
  for (const address of [`https:\u009b//${SECRET}@h.invalid/x`, `https://bot:${SECRET}${ESC}Pa/b${ESC}\\@h.invalid/x`]) {
    for (let cut = 1; cut <= address.length; cut++) {
      // on the first line, and on a line behind others
      for (const front of ["", "ok\n".repeat(20)]) {
        const text = `${front}${"y ".repeat(WINDOW).slice(0, WINDOW - cut - front.length)}${address} ${"z".repeat(200)}`;
        for (const [name, read] of Object.entries(run)) {
          const out = read(text);
          if (pieces.some((piece) => out.includes(piece))) (shows[name] ??= []).push([cut, front.length, address.slice(0, 12)]);
        }
      }
    }
  }
  for (const name of Object.keys(run)) check(`${name}: no piece of a secret on the window's edge, at every cut`, shows[name] === undefined, shows[name]?.slice(0, 3));
  // One note about the length, not two, for a text whose start is blank and the rest one line too long to mask.
  const long = `\n${"y".repeat(3 * WINDOW)}`;
  const said = gitError(new Error(long));
  check("a git text of one long line: one note about its length", said.match(/withheld/g)?.length === 1 && !said.includes("git printed"), said);
  // A long first line is withheld, and what git said behind it is still read.
  const behind = gitError(new Error(`${"y".repeat(3 * WINDOW)}\nerror: failed to push some refs`));
  check("a git text with a long first line: the line behind it is read", behind.startsWith("error: failed to push some refs ("), behind);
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
}

if (family === "runs") {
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
}

if (family === "throws") {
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
    check(`16 MiB of ${label} after ${key}: no throw`, !shown.startsWith("threw") &&shown.includes("INVENTEDSECRET") !== hidden, `${ms} ms ${shown.slice(0, 40)}`);
  }
}
}

if (family === "rules") {
// --- 6: a character nobody sees hides no credential (card 9a7fe016). TypeScript only, so far ---
const ZWSP = "\u200b";
const BOM = "\ufeff";
const TAG = "\u{e0041}";
for (const [how, given, shown] of [
  ["maskCredentials", `_auth${ZWSP}Token=PLUM77`, `_auth${ZWSP}Token=***`],
  ["maskCredentials", `_authToken${ZWSP}=PLUM77`, `_authToken${ZWSP}=***`],
  ["maskCredentials", `https:/${ZWSP}/bot:PLUM77@h.invalid/`, `https:/${ZWSP}/***@h.invalid/`],
  ["maskCredentials", `?to${BOM}ken=PLUM77&a=1`, `?to${BOM}ken=***&a=1`],
  ["maskCredentials", `_au${TAG}th=PLUM77`, `_au${TAG}th=***`],
  // what else the text holds that nobody sees stays: only the credential goes
  ["maskCredentials", `\u26a0\ufe0f _auth${ZWSP}Token=PLUM77 \u{1f469}\u200d\u{1f4bb}`, `\u26a0\ufe0f _auth${ZWSP}Token=*** \u{1f469}\u200d\u{1f4bb}`],
  ["scrubLines", `a\n_auth${ZWSP}Token=PLUM77`, `a\n_auth${ZWSP}Token=***`],
  ["scrub", `_auth${ZWSP}Token=PLUM77`, `_auth${ZWSP}Token=***`],
  ["scrubLastWritten", `_auth\u00adToken=PLUM77`, `_auth\u00adToken=***`],
  ["maskName", `dir/_auth${ZWSP}Token=PLUM77`, `dir/_auth${ZWSP}Token=***`],
]) {
  const got = mask[how](given);
  check(`invisible, ${how}: ${JSON.stringify(given)}`, got === shown, got);
}
// a colour code in front of a key that is itself split: stripping joins the word before it to the key
for (const given of [`x${ESC}[0m_a${ZWSP}uth=PLUM77`, `x${ESC}[0m_au${BOM}t${ZWSP}h=PLUM77`]) {
  const got = mask.scrubLines(given);
  check(`invisible and a colour code: ${JSON.stringify(given)}`, !got.includes("PLUM") && got.endsWith("h=***"), got);
}
{
  const got = mask.maskCut(`_auth${ZWSP}To`, "ken=PLUM77 x");
  // the whole masked line comes back, the cut-off start with it
  check("invisible: a key split by the cut", got === `_auth${ZWSP}Token=*** x`, got);
}
{
  // every character the neutraliser takes out, inside a key: none lets the secret through to a reader
  const shows = [];
  let tried = 0;
  for (let cp = 0; cp <= 0xe0fff; cp++) {
    const c = String.fromCodePoint(cp);
    if (!/[\p{Default_Ignorable_Code_Point}\p{Cf}\u007f]/u.test(c)) continue;
    tried++;
    if (mask.scrubLines(`_auth${c}Token=PLUM77`).includes("PLUM")) shows.push(cp.toString(16));
  }
  check(`invisible: none of ${tried} characters hides a key`, tried > 4000 && shows.length === 0, shows.slice(0, 20));
}
// a control character or a colour code that a later step removes, in text the masker is given as written
for (const [how, given, shown] of [
  ["maskCredentials", "_auth\u0001Token=PLUM77 x", "_auth\u0001Token=*** x"],
  ["maskCredentials", "_auth\u0008Token=PLUM77 x", "_auth\u0008Token=*** x"],
  ["maskCredentials", `_auth${ESC}[0mToken=PLUM77 x`, `_auth${ESC}[0mToken=*** x`],
  ["scrubLines", `x${ESC}[0m_a${ESC}[0muth=PLUM77`, "x_auth=***"],
  ["scrubLines", `x${ESC}[0m_a\u0001uth=PLUM77`, "x_auth=***"],
]) {
  const got = mask[how](given);
  check(`removed later, ${how}: ${JSON.stringify(given)}`, got === shown, got);
}
for (const text of [
  `\u26a0\ufe0f done \u{1f469}\u200d\u{1f4bb} ${ZWSP}${BOM}\u00ad\u200e`,
  `my_au${ZWSP}th=1 and MY_AUTH${ZWSP}=on`,
  `see https:/${ZWSP}/h.invalid:8080/a?x=1`,
  `access_${ZWSP}token=x`,
]) check(`invisible, no credential: byte-identical ${JSON.stringify(text)}`, mask.maskCredentials(text) === text && mask.scrubLines(text) === text, mask.maskCredentials(text));
for (const [label, unit] of [["a character between every two", `a${ZWSP}`], ["split keys", `_au${ZWSP}th=x `], ["split URLs", `/${ZWSP}/u:p@h `]]) {
  const big = unit.repeat(Math.floor((1 << 20) / unit.length));
  const started = performance.now();
  mask.scrubLines(big);
  const ms = Math.round(performance.now() - started);
  check(`1 MiB of ${label} stays linear`, ms < 20_000, `${ms} ms`);
}

}

// A hook or a gate's output chooses what stands behind a `_`: looking for a key there is linear. Each text in a child
// of its own, which the limit ends, so that a text that holds the thread is a red row and not a stuck file.
if (family === "child") {
  const masker = new URL("../dist/security/mask-credentials.js", import.meta.url).href;
  const CHILD = `const [, url, spec, how = "maskCredentials"] = process.argv; const mask = await import(url);
const text = JSON.parse(spec).map(([unit, times]) => unit.repeat(times)).join("");
const sgr = (line) => line.replace(/\\x1b\\[[0-9;]*[a-zA-Z]/g, "");
const run = how === "maskCutStripped" ? () => mask.maskCutStripped("", text, sgr) : how === "maskCut" ? () => mask.maskCut("", text) : () => mask[how](text);
const cpu = process.cpuUsage(); const from = performance.now(); run();
const wall = performance.now() - from; const { user, system } = process.cpuUsage(cpu);
process.stdout.write(String(Math.round(Math.min(wall, (user + system) / 1000))));`;
  // The LOWER of wall and processor time is held to a limit: a full PC adds waiting to the first, the collector's
  // threads add to the second, and a masker that walks the square of a text spends both.
  const timed = (spec, how) => {
    try {
      return Number(execFileSync(process.execPath, ["--input-type=module", "-e", CHILD, masker, JSON.stringify(spec), how], { timeout: 8000, encoding: "utf8" }));
    } catch (e) {
      return e.code === "ETIMEDOUT" ? "ended after 8 s" : String(e.message).slice(0, 200);
    }
  };
  // A terminal title ends at a BEL or at `ESC \`, and each is a control character too: one text through every entry.
  const shownText = new URL("../dist/git/shown-text.js", import.meta.url).href;
  const ALL = `const [, maskUrl, shownUrl, spec] = process.argv; const mask = await import(maskUrl); const shown = await import(shownUrl);
const text = JSON.parse(spec).map(([unit, times]) => unit.repeat(times)).join("");
const sgr = (line) => line.replace(/\\x1b\\[[0-9;]*[a-zA-Z]/g, "");
const entries = {
  scrub: () => mask.scrub(text), scrubKeepingReturns: () => mask.scrubKeepingReturns(text), scrubLastWritten: () => mask.scrubLastWritten(text),
  maskName: () => mask.maskName(text), maskCut: () => mask.maskCut("", text), maskCutStripped: () => mask.maskCutStripped("", text, sgr),
  shownHead: () => shown.shownHead(text, 4000), shownLine: () => shown.shownLine(text, 400), shownTail: () => shown.shownTail(text, 1500),
};
for (const [name, run] of Object.entries(entries)) { const from = performance.now(); run(); process.stdout.write(name + " " + Math.round(performance.now() - from) + "\\n"); }`;
  for (const [name, unit] of [["ended by BEL", `${ESC}]0;t\u0007`], ["ended by ESC backslash", `${ESC}]0;t${ESC}\\`]]) {
    for (const [times, limit] of [[23, 250], [65_536, 3000]]) {
      let out;
      try {
        out = execFileSync(process.execPath, ["--input-type=module", "-e", ALL, masker, shownText, JSON.stringify([["_", 1], [unit, times]])], { timeout: 30_000, encoding: "utf8" });
      } catch (e) {
        out = String(e.stdout ?? "");
      }
      const took = out.trim().split("\n").filter(Boolean).map((l) => l.split(" "));
      const slow = took.filter(([, ms]) => !(Number(ms) < limit));
      check(`every entry: _, ${times} title codes ${name}: under ${limit} ms each`, took.length === 9 && slow.length === 0, { answered: took.length, slow });
    }
  }
  // Unfinished sequences, a key in front of each: a walk from every `_` over all that stands behind it costs the
  // square of the text. 32 KiB of them.
  for (const how of ["maskCut", "scrubLines", "maskCredentials", "maskCutStripped"]) {
    for (const [name, unit] of [["_ESC[0", `_${ESC}[0`], ["_ESC]a", `_${ESC}]a`]]) {
      const took = timed([[unit, (32 * 1024) / unit.length]], how);
      check(`${how}: ${name} repeated to 32 KiB: under 700 ms`, typeof took === "number" && took < 700, took);
    }
  }
  // Where a value starts is walked by each key: a code with no end behind each must not be read to the far end again,
  // and a chain of codes that end in `=` not from each `=`.
  for (const how of ["maskCredentials", "scrub", "scrubLines", "maskCut", "maskCutStripped"]) {
    for (const [name, spec, limit] of [
      ["_auth=ESC] repeated to 64 KiB", [[`_auth=${ESC}]`, 8192]], 2000],
      ["_auth=U+009D repeated to 64 KiB", [["_auth=\u009d", 9362]], 2000],
      ["_auth=ESC] repeated to 1 MiB", [[`_auth=${ESC}]`, 131_072]], 7000],
      ["_auth=U+009D repeated to 1 MiB", [["_auth=\u009d", 149_796]], 7000],
      ["= and ESC(= to 64 KiB", [["=", 1], [`${ESC}(=`, 21_845]], 2000],
      ["_auth=U+0090 repeated to 64 KiB", [["_auth=\u0090", 9362]], 2000],
      ["_auth=ESC P repeated to 64 KiB", [[`_auth=${ESC}P`, 8192]], 2000],
      ["_auth=ESC and blanks repeated to 64 KiB", [[`_auth=${ESC}${" ".repeat(250)}`, 256]], 2000],
    ]) {
      const took = timed(spec, how);
      check(`${how}: ${name}: under ${limit} ms`, typeof took === "number" && took < limit, took);
    }
  }
  // A key inside a title or a device string, repeated: each key steps over all that stands behind it, and finds no
  // value there. A key inside what an earlier key has stepped over is passed over. (`mask-linear.mjs` generates more.)
  for (const [box, open, close] of [["a title", `${ESC}]`, "\u0007"], ["an 8-bit title", "\u009d", "\u009c"], ["a device string", `${ESC}P`, `${ESC}\\`]]) {
    for (const [name, key] of [["_auth=", "_auth="], ["?token=", "?token="], ["_auth= split by U+0001", "_au\u0001th="], ["?token= split by a ZWSP", "?to\u200bken="]]) {
      const unit = `${open}${key}${close}`;
      const took = timed([[unit, Math.ceil(65_536 / unit.length)]], "scrubLines");
      check(`scrubLines: ${name} in ${box}, 64 KiB: under 2 s`, typeof took === "number" && took < 2000, took);
    }
  }
  // And the spans stay as few as the keys: one walk for each key, each listing every code behind it, took gigabytes.
  // Counted, not measured: 8 KiB of the shape, where the square is a few hundred thousand.
  for (const [open, close] of [[`${ESC}]`, "\u0007"], ["\u009d", "\u009c"], [`${ESC}P`, `${ESC}\\`]]) {
    for (const key of ["_auth=", "?token=", "_au\u0001th=", "?to\u200bken="]) {
      for (const unit of [`${open}${key}${close}`, key]) {
        const units = Math.ceil(8192 / unit.length);
        const spans = mask.secrets(unit.repeat(units)).length;
        check(`spans grow with the keys, not their square: ${JSON.stringify(unit)}`, spans <= 3 * units, { units, spans });
      }
    }
  }
  // Through every function that looks for a key: short gaps, where each character more doubles a pattern that
  // backtracks (the limit is far below what that takes and far above what a walk takes), and long ones.
  for (const how of ["maskCredentials", "scrubLines", "maskCutStripped"]) {
    for (const [name, unit, times] of [["U+009B", "\u009b", 28], ["U+009D", "\u009d", 22], ["U+009B U+009D", "\u009b\u009d", 12]]) {
      for (const [count, limit] of [[times, 250], [65_536, 3000]]) {
        const took = timed([["x_", 1], [unit, count], ["!", 1]], how);
        check(`${how}: x_, ${count} times ${name}: under ${limit} ms`, typeof took === "number" && took < limit, took);
      }
    }
  }
  const UNITS = [
    ["U+009D", "\u009d"], ["U+009B", "\u009b"], ["ESC", ESC], ["ESC ]", `${ESC}]`], ["ESC [", `${ESC}[`], ["U+0001", "\u0001"],
    ["U+009D U+009B", "\u009d\u009b"], ["all of them", `\u009d\u009b${ESC}${ESC}]${ESC}[\u0001`],
  ];
  const texts = [["65536 times _ and U+009D", [["_\u009d", 65_536], ["x", 1]]], ["65536 _ in front of 65536 U+009D", [["_", 65_536], ["\u009d", 65_536], ["x", 1]]]];
  for (const [name, unit] of UNITS) {
    for (const times of [30, 65_536]) {
      texts.push([`_, ${times} times ${name}`, [["_", 1], [unit, times], ["x", 1]]]);
      texts.push([`_auth, ${times} times ${name} between its letters`, [["_a", 1], [unit, times], ["u", 1], [unit, times], ["t", 1], [unit, times], ["h=x", 1]]]);
    }
  }
  for (const [label, spec] of texts) {
    const took = timed(spec, "maskCredentials");
    check(`a key behind a gap, ${label}: under 3 s`, typeof took === "number" && took < 3000, took);
  }
}

console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
finishAndExit(failures ? 1 : 0);
