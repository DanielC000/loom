// Card e06fa256: a child's output loses credentials before it is shown, logged or stored. One section per site,
// each driven through the real function with INVENTED credentials; gate output without one is unchanged.
// Not covered here: the remote-host tail (hosts-remote-run.mjs), the ungated landing check
// (ungated-landing-check.mjs), the batch nudge (merge-batch-fallback-owner-recycle.mjs) and the dist-importer
// build reason (dist-importer-check-glue.mjs).
//
// Run: 1) build (turbo builds shared first), 2) node test/child-output-mask.mjs
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import { waitUntil } from "./_wait.mjs";

useOwnLoomHome("loom-mask-");
delete process.env.LOOM_PYTHON_NO_PROVISION;
delete process.env.LOOM_MARKITDOWN_BIN;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { maskCredentials, scrubLines, dropCutLine, quoteLines, growCutStart, maskCut, createMaskedTail } = await import("../dist/security/mask-credentials.js");
const { runGateSequential, runGateStep, createFailingTestTracker, createFailureBlockTracker, createFirstFailureWindowTracker } = await import("../dist/orchestration/gate-runner.js");
const { runBuildStep } = await import("../dist/orchestration/restart.js");
const npmPinned = await import("../dist/capabilities/npm-pinned.js");
const venv = await import("../dist/python/venv.js");
const { GitWriter } = await import("../dist/git/writer.js");
const { prewarmMarkitdown, __setMarkitdownProvisionerForTest } = await import("../dist/pty/host.js");
const { repoTreeReferencesInertPrefix } = await import("../dist/git/worktrees.js");
const stt = await import("../dist/companion/stt.js");
const tts = await import("../dist/companion/tts.js");

let failures = 0;
const check = (label, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? ` :: ${JSON.stringify(detail).slice(0, 300)}` : ""}`);
  if (!cond) failures++;
};

const dir = mkdtempManaged("loom-mask-work-");
let n = 0;
/** A command printing exactly `text` and exiting `code`, run by the real shell. */
function printing(text, code) {
  const data = path.join(dir, `out-${++n}.txt`);
  const script = path.join(dir, `print-${n}.cjs`);
  fs.writeFileSync(data, text);
  fs.writeFileSync(script, `process.stdout.write(require("fs").readFileSync(${JSON.stringify(data)}), () => { process.exitCode = ${code}; });\n`);
  return { script, command: `node "${script}"`, spill: path.join(dir, `spill-${n}.log`) };
}
const gate = async (text, code) => {
  const p = printing(text, code);
  const r = await runGateSequential(p.command, dir, 60_000, undefined, undefined, false, undefined, undefined, p.spill);
  return { ...r, spill: fs.readFileSync(p.spill, "utf8") };
};

// --- 1: what the masker leaves readable, and the neighbours it does not ---
for (const text of [
  "//@ts-expect-error bad", "a //@ts-ignore\n//@jsx h", "ssh://git@github.com/o/r", "git+ssh://git@host.example/x.git",
  "https://host.example/@scope/pkg", "a@b.example // see c@d.example",
]) check(`unchanged: ${JSON.stringify(text)}`, maskCredentials(text) === text && scrubLines(text) === text, maskCredentials(text));
for (const [given, shown] of [
  ["ssh://git:pw@host/x", "ssh://***@host/x"], ["https://gitx@host/x", "https://***@host/x"],
  ["https://Git@host/x", "https://***@host/x"], ["https://ghp_token@host/x", "https://***@host/x"],
  ["https://:pw@host/x", "https://***@host/x"], ["https://git@a@host/x", "https://***@host/x"],
  ["//@x@host/y", "//***@host/y"], ["_password=undefined, got x", "_password=*** got x"],
]) check(`masked: ${JSON.stringify(given)}`, maskCredentials(given) === shown, maskCredentials(given));
check("maskCredentials keeps sequences and carriage returns", maskCredentials("\u001b[31ma\r\nb\t") === "\u001b[31ma\r\nb\t");
check("quoteLines starts no line at column one", quoteLines("a\n[gate x] b") === "  | a\n  | [gate x] b");

// --- 2: a cut first line ---
check("an uncut capture is kept whole", dropCutLine("bob:pw@h\nnext", false) === "bob:pw@h\nnext");
check("an evicted capture loses its first line", dropCutLine("bob:pw@h\nnext", true) === "next");
check("...and says so when nothing else is left", dropCutLine("bob:pw@h", true) === "(a cut line was withheld)");
check("...but says nothing over blanks", dropCutLine("  ", true) === "");

// --- 2b: key names, and the word boundary before them ---
for (const text of [
  "needs_auth=true", "needs_auth=false", "my_auth = await login()", 'YARN1_HOST_AUTH = ["_authToken"]',
  "MY_AUTH=on", "export NPM_TOKEN=x", "access_token=x", "?myaccess_token=x", "&notauth_token=x",
  '{"url":"https://a.example","m":"x@y.z"}', "['https://a.example'] x@y.z", '{"u":"https://a.example"}x@y.z',
]) check(`unchanged: ${JSON.stringify(text)}`, maskCredentials(text) === text, maskCredentials(text));
for (const [given, shown] of [
  ["//r.invalid/:_auth=S3CRET", "//r.invalid/:_auth=***"], ["_auth=S3CRET", "_auth=***"],
  ["npm_config__auth=S3CRET", "npm_config__auth=***"], ["db_password=S3CRET", "db_password=***"],
  ["x/:_authToken=S3CRET", "x/:_authToken=***"], ["x_authToken=S3CRET", "x_authToken=***"], ["/r?access_token=S3CRET&page=2", "/r?access_token=***&page=2"],
  ["/r?page=2&private_token=S3CRET", "/r?page=2&private_token=***"], ["/r?auth_token=S3CRET", "/r?auth_token=***"],
  ['https://bob:pa"ss@r.invalid/x', "https://***@r.invalid/x"],
]) check(`masked: ${JSON.stringify(given)}`, maskCredentials(given) === shown, maskCredentials(given));

// --- 2c: a line a bounded capture cut ---
check("growCutStart keeps the line the cut falls in, its returns with it", growCutStart("", "one\ntwo\rthree") === "two\rthree" && growCutStart("ab", "cd") === "abcd");
check("growCutStart starts a line too long to keep behind its last return", growCutStart("", `${"z".repeat(5000)}\rab`) === "ab" && growCutStart(null, "z\rab") === "ab" && growCutStart("", "z".repeat(5000) + "\r") === "");
check("growCutStart finds the last return in what it kept before", growCutStart(`${"a".repeat(4000)}\r${"b".repeat(50)}`, "c".repeat(100)) === "b".repeat(50) + "c".repeat(100));
check("growCutStart gives up on a long start, until the next line", growCutStart("", "z".repeat(5000)) === null && growCutStart(null, "z") === null && growCutStart(null, "z\nab") === "ab");
check("maskCut judges the fragment with its start", maskCut("https://", "bob:S3CRET@r.invalid/x\nnext") === "https://***@r.invalid/x\nnext", maskCut("https://", "bob:S3CRET@r.invalid/x\nnext"));
check("maskCut judges a key cut from its value", !maskCut("_authToken=", "S3CRET rest").includes("S3CRET"));
check("maskCut leaves a clean fragment byte-identical", maskCut("https://ho", "st.example/x\r\nmy_auth=1") === "st.example/x\r\nmy_auth=1");
check("maskCut reads the word boundary through the cut", maskCut("needs", "_auth=true") === "_auth=true");
check("maskCut withholds a fragment whose start is lost", maskCut(null, "S3CRET@r.invalid/ rest") === "*** rest");
for (const [kept, shown] of [
  [" = S3CRET rest", " *** rest"], [' "S3CRET" rest', " *** rest"], ['= "S3CRET" rest', "*** rest"],
  ["Token = S3CRET rest", "*** rest"], ["Token= S3CRET rest", "*** rest"], ["Token =S3CRET rest", "*** rest"],
  ["word = S3CRET\nnext = line", "***\nnext = line"], ["\nFAIL = the next line", "\nFAIL = the next line"],
]) check(`lost start: ${JSON.stringify(kept)}`, maskCut(null, kept) === shown, maskCut(null, kept));
{
  const t = createMaskedTail(1000);
  t.push("GET https://bob:SPL");
  t.push("ITSECRET@r.invalid/x\nnext\n");
  check("masked tail: a credential split over two chunks", t.read() === "GET https://***@r.invalid/x\nnext\n", t.read());
  const cut = createMaskedTail(40);
  cut.push("p\nhttps://");
  cut.push(`bob:RINGSECRET@r.invalid/\n${"y".repeat(8)}`);
  check("masked tail: a credential whose start the cap evicted", !cut.read().includes("RINGSECRET") && cut.read().endsWith(`@r.invalid/\n${"y".repeat(8)}`), cut.read());
}

// --- 2d: gate trackers: an unterminated line past the 8192 carry cap ---
{
  const cutLine = (tracker, lead, body) => {
    if (lead) tracker.feed(Buffer.from(lead));
    tracker.feed(Buffer.from("https://"));
    tracker.feed(Buffer.from(body + "y".repeat(8192 - body.length)));
    tracker.feed(Buffer.from("\n"));
    return tracker.result() ?? "";
  };
  for (const [label, tracker, lead, body] of [
    ["failing test", createFailingTestTracker(), "", "bob:CARRYSECRET@r.invalid/ AssertionError "],
    ["FAILURES block", createFailureBlockTracker(), "FAILURES:\n", "bob:CARRYSECRET@r.invalid/ "],
    ["first-failure window", createFirstFailureWindowTracker(), "", "bob:CARRYSECRET@r.invalid/ panicked at src/x.rs:1:1 "],
  ]) {
    const shown = cutLine(tracker, lead, body);
    check(`${label}: the carry cut leaks nothing`, shown.includes("***@r.invalid/") && !shown.includes("CARRYSECRET"), shown.slice(0, 80));
  }
  const window = createFirstFailureWindowTracker();
  window.feed(Buffer.from("test p::_auth= ... FAILED\n"));
  check("first-failure window: selects on the printed line, stores the masked one", window.result() === "test p::_auth= *** FAILED", window.result());
}

// --- 2e: gate: a line the 4096 ring cut, on a passing gate ---
{
  /** Prints `head`, then `rest` in a later chunk, so the ring can drop the first. */
  const inTwoChunks = async (head, rest) => {
    const p = printing(rest, 0);
    const script = path.join(dir, `two-${n}.cjs`);
    fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(head)}, () => setTimeout(() => require(${JSON.stringify(p.script)}), 500));\n`);
    return runGateSequential(`node "${script}"`, dir, 60_000);
  };
  const head = `${"p\n".repeat(600)}https://`;
  const tailOf = (first) => `${first}\n${"y".repeat(4000)}`;
  const leaky = await inTwoChunks(head, tailOf("bob:RINGSECRET@r.invalid/"));
  check("gate tail: a cut credential is masked", leaky.passed === true && leaky.outputTail === tailOf("https://***@r.invalid/"), leaky.outputTail?.slice(0, 80));
  const clean = await inTwoChunks(head, tailOf("host.invalid/path"));
  check("gate tail: a clean cut line is the printed bytes", clean.outputTail === tailOf("host.invalid/path"), clean.outputTail?.slice(0, 80));
}

// --- 2f: retry names stay raw ---
{
  const t = createFailingTestTracker();
  t.feed(Buffer.from("FAIL  a_password=RAWNAME.mjs  (exit 1)\n"));
  check("failTierAll: raw, so the retry still names the file", (t.failTierAllResults()[0] ?? "").includes("RAWNAME") && !(t.result() ?? "").includes("RAWNAME"), [t.failTierAllResults(), t.result()]);
}

// --- 2g: reading a tracker changes nothing ---
{
  const t = createFailingTestTracker();
  t.feed(Buffer.from("PASS  the label says "));
  check("tier: a read sees the pending line as complete", t.result() === undefined && t.matchCount() === 0);
  t.feed(Buffer.from("AssertionError is thrown\n"));
  check("tier: feed() after a read continues the same line", t.result() === undefined && t.matchCount() === 0, t.result());
  t.feed(Buffer.from("FAIL  a.mjs  (exit 1)"));
  const read = () => JSON.stringify([t.failTierAllResults(), t.failTierResult(), t.failTierMatchCount(), t.matchCount(), t.result(), t.harnessNotExecutedDetected()]);
  const first = read();
  check("tier: a pending line counts once, however often and in whatever order it is read", first === read() && t.matchCount() === 1 && t.failTierMatchCount() === 1 && t.failTierAllResults().length === 1, first);
  t.feed(Buffer.from("\n"));
  check("tier: ...and still once when it is completed", t.matchCount() === 1 && t.failTierMatchCount() === 1 && first === read(), read());

  const block = createFailureBlockTracker();
  block.feed(Buffer.from("FAILURES:\none\ntw"));
  check("block: result() twice gives the same answer", block.result() === "FAILURES:\none\ntw" && block.result() === "FAILURES:\none\ntw", block.result());
  block.feed(Buffer.from("o\n"));
  check("block: feed() after result() continues the same line", block.result() === "FAILURES:\none\ntwo\n", block.result());

  const window = createFirstFailureWindowTracker();
  window.feed(Buffer.from("before\ntest a::b ... FAIL"));
  check("window: a pending line that is not yet a failure shows nothing", window.result() === undefined && window.result() === undefined);
  window.feed(Buffer.from("ED\nafter"));
  const shown = "before\ntest a::b ... FAILED\nafter";
  check("window: feed() after result() continues the same line, read twice", window.result() === shown && window.result() === shown, window.result());
}

// --- 2h: a real gate timeout reads the trackers BEFORE the kill; output that arrives during it continues the line ---
// Windows only: there the tree kill (taskkill) is asynchronous, so output is still read after the trackers were.
// On POSIX the group kill and the resolve happen before the next read. 2g covers the tracker rule everywhere.
if (process.platform !== "win32") {
  console.log("WARN  SKIP  child-output-mask.mjs (2h) — no output is read after a timeout's tracker read on POSIX");
} else {
  /** Prints over 4 KB and a partial line, then `rest` once told to. The read is ordered, not timed: with the
   *  partial line received, this thread blocks until `rest` is in the pipe AND the deadline has passed, so the
   *  timeout callback runs first and the event loop reads `rest` only afterwards. */
  const acrossTimeout = async (partial, rest) => {
    const id = ++n;
    const go = path.join(dir, `go-${id}`), sent = path.join(dir, `sent-${id}`), spill = path.join(dir, `spill-${id}.log`);
    const script = path.join(dir, `late-${id}.cjs`);
    const head = `${"x\n".repeat(2500)}${partial}`;
    fs.writeFileSync(script, `const fs = require("fs");
process.stdout.write(${JSON.stringify(head)});
const poll = setInterval(() => { if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(poll); process.stdout.write(${JSON.stringify(rest)}, () => fs.writeFileSync(${JSON.stringify(sent)}, "")); }, 20);
setInterval(() => {}, 1000);
`);
    const timeoutMs = 15_000;
    const started = Date.now();
    let blocked = false;
    const block = () => {
      if (blocked || !fs.existsSync(spill) || fs.statSync(spill).size < head.length) return;
      blocked = true;
      fs.writeFileSync(go, "");
      const nap = new Int32Array(new SharedArrayBuffer(4));
      while ((!fs.existsSync(sent) || Date.now() - started <= timeoutMs + 200) && Date.now() - started < 60_000) Atomics.wait(nap, 0, 0, 20);
    };
    const r = await runGateStep(`node "${script}"`, dir, timeoutMs, undefined, false, undefined, { onOutput: () => setImmediate(block) }, spill);
    return { ...r, ordered: blocked && fs.existsSync(sent) && fs.readFileSync(spill, "utf8").includes(rest.trim()) };
  };
  const pass = await acrossTimeout("PASS  the label says ", "AssertionError is thrown\n");
  check("timeout: the rest of a PASS line is not a failure line", pass.ordered && pass.timedOut === true && pass.outputTail === "no failure line matched", pass);
  const split = await acrossTimeout("note https://bob:S3", "CRETVALUE@h.invalid/ AssertionError\n");
  check("timeout: a credential split by the read is masked", split.ordered && split.timedOut === true && split.outputTail === "note https://***@h.invalid/ AssertionError", split);
}

// --- 2i: the line splitter, the cut start and the pending line, rule by rule ---
{
  const trackers = [
    ["failing test", createFailingTestTracker, "", "AssertionError "],
    ["FAILURES block", createFailureBlockTracker, "FAILURES:\n", ""],
    ["first-failure window", createFirstFailureWindowTracker, "", "panicked at src/x.rs:1:1 "],
  ];
  for (const [label, create, lead, marked] of trackers) {
    // an 8192-character line with "https://" in front of it: the carry cap takes exactly those 8 off
    const body = `bob:CARRYSECRET@r.invalid/ ${marked}`;
    const long = (text = body) => {
      const t = create();
      if (lead) t.feed(Buffer.from(lead));
      t.feed(Buffer.from("https://"));
      t.feed(Buffer.from(text + "y".repeat(8192 - text.length)));
      return t;
    };
    const pending = long().result() ?? "";
    check(`${label}: a last line without a newline keeps its cut start`, pending.includes("***@r.invalid/") && !pending.includes("CARRYSECRET"), pending.slice(0, 80));
    const next = long(create === createFirstFailureWindowTracker ? "bob:CARRYSECRET@r.invalid/ " : body);
    const windowed = create === createFirstFailureWindowTracker; // its long line must not be the failure line
    next.feed(Buffer.from(windowed ? "\nmail@host.invalid end\nf1\nf2\npanicked at src/y.rs:2:2\n" : `\nmail@host.invalid ${marked}end\n`)); // the window drops the long line after 3 more
    const after = next.result() ?? "";
    check(`${label}: the cut start ends with its line`, after.split("\n").includes(`mail@host.invalid ${windowed ? "" : marked}end`), after.slice(-80));

    const split = create();
    const bytes = Buffer.from(`${lead}${marked}caf\u00e9 end\n`);
    const at = bytes.indexOf(0xc3) + 1;
    split.feed(bytes.subarray(0, at));
    split.feed(bytes.subarray(at));
    check(`${label}: a character split over two chunks stays one`, (split.result() ?? "").includes("caf\u00e9 end"), split.result());
  }
  const trigger = createFailureBlockTracker();
  trigger.feed(Buffer.from("noise\nFAILURES:"));
  check("block: a pending FAILURES: line is the trigger", trigger.result() === "FAILURES:", trigger.result());
  const window = createFirstFailureWindowTracker();
  window.feed(Buffer.from("before\ntest a::b ... FAILED"));
  check("window: a pending failure line opens the window", window.result() === "before\ntest a::b ... FAILED", window.result());

  check("growCutStart keeps 4096 characters and no more", growCutStart("", "z".repeat(4096))?.length === 4096 && growCutStart("", "z".repeat(4097)) === null);
  const lost = maskCut(null, "word http://bob:S3CRET@r.invalid/x\nGET http://bob:S3CRET@r.invalid/y");
  check("maskCut masks the rest of the text after a lost start", lost === "*** http://***@r.invalid/x\nGET http://***@r.invalid/y", lost);
  const later = maskCut("https://", "host.invalid/a\nGET http://bob:S3CRET@r.invalid/y");
  check("maskCut masks the lines after the cut one", later === "host.invalid/a\nGET http://***@r.invalid/y", later);
  const capped = createMaskedTail(20);
  capped.push(`https://bob:pw@h/${"y".repeat(11)}`);
  check("masked tail: a joined line is cut to the cap", capped.read().length === 20 && capped.read().endsWith(`***@h/${"y".repeat(11)}`), capped.read());
}

// --- 3: gate output without a credential is what the child printed ---
{
  const clean = "PASS  //@ts-ignore stays\nssh://git@github.com/o/r\n\u001b[31mred\u001b[0m\r\nFAIL  plain failure";
  const red = await gate(`${clean}\n`, 1);
  check("a clean red tail is the printed bytes", red.outputTail === clean && red.failingTest === "FAIL  plain failure", red);
  const pass = await gate(`${clean}\n`, 0);
  check("a clean pass tail is the printed bytes", pass.passed === true && pass.outputTail === clean, pass);
}

// --- 4: gate: the plain tail, its slice, the spill file and failingTest ---
{
  const r = await gate("FAIL  fetch https://bob:TAILSECRET@r.invalid/x?token=QUERYSECRET\n", 1);
  check("gate tail: masked", r.outputTail === "FAIL  fetch https://***@r.invalid/x?token=***", r.outputTail);
  check("gate failingTest: masked", r.failingTest === "FAIL  fetch https://***@r.invalid/x?token=***", r.failingTest);
  check("gate spill file: raw (recorded residual)", r.spill.includes("TAILSECRET"));
  // the 4096 slice falls 8 characters into the URL, which would leave `bob:CUTSECRET@` with no `//` before it
  const url = "https://bob:CUTSECRET@r.invalid/";
  const long = await gate(`${"x\n".repeat(50)}${url}${"y".repeat(4096 + 8 - url.length)}`, 0);
  check("gate tail: masked before the slice", !long.outputTail.includes("CUTSECRET") && long.outputTail.length > 3000, long.outputTail.slice(0, 80));
}

// --- 5: gate: the FAILURES block and its cap ---
{
  const head = "FAILURES:\n";
  const r = await gate(`${head}GET https://bob:BLOCKSECRET@r.invalid/x\n${"filler line\n".repeat(600)}`, 1);
  check("FAILURES block: masked", r.outputTail.startsWith("FAILURES:\nGET https://***@r.invalid/x"), r.outputTail.slice(0, 80));
  const before = "https://bob:CAPSE";
  const pad = "p".repeat(16_384 - head.length - 1 - before.length);
  const cut = await gate(`${head}${pad}\nhttps://bob:CAPSECRET@r.invalid/x\n`, 1);
  check("FAILURES block: masked before its cap cuts", !cut.outputTail.includes("CAPSE") && cut.outputTail.startsWith("FAILURES:\nppp"), cut.outputTail.slice(-60));
}

// --- 6: gate: the first-failure window ---
{
  const r = await gate(`thread panicked at src/x.rs:1:1 http://bob:WINSECRET@r.invalid/\n${"later line\n".repeat(600)}`, 1);
  check("first-failure window: masked", r.outputTail.startsWith("thread panicked at src/x.rs:1:1 http://***@r.invalid/"), r.outputTail.slice(0, 80));
}

// --- 7: the deploy/dist-importer build step ---
const step = (script) => runBuildStep({ label: "build", command: process.execPath, args: [script], shell: false, timeoutMs: 60_000 }, dir);
{
  const r = await step(printing("GET https://bob:BUILDSECRET@r.invalid/x\nERR 404\n", 1).script);
  check("build step: masked, lines kept", r.code === 1 && r.out === "GET https://***@r.invalid/x\nERR 404\n", r.out);
  const url = "https://bob:BUILDCUT@r.invalid/";
  const cut = await step(printing(`${url}${"y".repeat(8000 + 8 - url.length - "\nlast line".length)}\nlast line`, 1).script);
  check("build step: the line the ring cut is not shown", cut.out === "last line", cut.out.slice(0, 80));
}

// --- 7b: the build step's other exits: timeout, cancel, could not start ---
{
  const hanging = () => {
    const marker = path.join(dir, `marker-${++n}`);
    const script = path.join(dir, `hang-${n}.cjs`);
    fs.writeFileSync(script, `process.stdout.write("GET https://bob:EXITSECRET@r.invalid/x\\n", () => require("fs").writeFileSync(${JSON.stringify(marker)}, "")); setInterval(() => {}, 1000);\n`);
    return { script, marker };
  };
  const shown = "GET https://***@r.invalid/x\n";
  const late = await runBuildStep({ label: "build", command: process.execPath, args: [hanging().script], shell: false, timeoutMs: 10_000 }, dir);
  check("build step: a timeout hands out masked output", late.code === 1 && late.out.startsWith(shown) && late.out.includes("exceeded") && !late.out.includes("EXITSECRET"), late.out);
  const h = hanging();
  const abort = new AbortController();
  const running = runBuildStep({ label: "build", command: process.execPath, args: [h.script], shell: false, timeoutMs: 60_000 }, dir, abort.signal);
  await waitUntil(() => fs.existsSync(h.marker), { label: "the hanging step has printed", timeoutMs: 30_000 });
  // the marker proves the write left the child, not that the parent read it: give the pipe's data event a turn
  await new Promise((r) => setTimeout(r, 500));
  abort.abort();
  const cancelled = await running;
  check("build step: a cancel hands out masked output", cancelled.out.startsWith(shown) && cancelled.out.includes("cancelled") && !cancelled.out.includes("EXITSECRET"), cancelled.out);
  const unstartable = await runBuildStep({ label: "build", command: "no-such-tool-http://bob:ERRSECRET@r.invalid", args: [], shell: false, timeoutMs: 60_000 }, dir);
  check("build step: a start failure's message is masked", unstartable.out.includes("could not start") && !unstartable.out.includes("ERRSECRET") && unstartable.out.includes("***@r.invalid"), unstartable.out);
}

/** A fake child that writes `chunks` to stderr and exits `code`. */
function fakeChild(chunks, code) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = undefined;
  child.kill = () => {};
  setImmediate(() => {
    for (const c of chunks) child.stderr.emit("data", Buffer.from(c));
    child.emit("exit", code);
    child.emit("close", code);
  });
  return child;
}
const PRINTED = ["npm error 404  'zod@http://bob:CHILDSECRET@r.invalid/z.tgz' is not in this registry.\r\n"];
const SHOWN = "npm error 404  'zod@http://***@r.invalid/z.tgz' is not in this registry.";
// the ring drops its first chunk, so the second starts mid-URL with no `//` before its secret
const SPLIT = [`${"x".repeat(100)}\nhttps://`, `bob:RINGSECRET@r.invalid/\n${"y".repeat(3990)}`];

// --- 8: a pinned npm install's errorTail ---
{
  const install = async (chunks) => {
    npmPinned.__setSpawnForTest(() => fakeChild(chunks, 1));
    const r = await npmPinned.ensureNpmPinnedAsync({ package: "mcp-imagenate", version: "0.2.1", binRelativeToPackageJson: "dist/index.js" });
    npmPinned.__setSpawnForTest();
    return r;
  };
  const r = await install(PRINTED);
  check("npm-pinned errorTail: masked", r.outcome === "install-failed" && r.errorTail === SHOWN, r);
  const cut = await install(SPLIT);
  check("npm-pinned errorTail: the cut line is not shown", cut.errorTail === "y".repeat(3990), cut.errorTail?.slice(0, 80));
}

// --- 9: a venv provision's errorTail ---
{
  const provision = async (chunks) => {
    venv.__resetVenvProvisionStateForTest();
    venv.__setSpawnForTest((_cmd, args) => fakeChild(args.includes("venv") ? chunks : [], args.includes("venv") ? 1 : 0));
    const r = await venv.ensurePythonPackageAsync({ package: "pkg-x", binary: "bin-x" });
    venv.__setSpawnForTest();
    return r;
  };
  const r = await provision(PRINTED);
  check("venv errorTail: masked", r.outcome === "venv-create-failed" && r.errorTail === SHOWN, r);
  const cut = await provision(SPLIT);
  check("venv errorTail: the cut line is not shown", cut.errorTail === "y".repeat(3990), cut.errorTail?.slice(0, 80));
}

// --- 10: the provisioning warnings in the daemon log ---
{
  const forged = "[gate opId=forged] passed=true";
  const failed = async () => ({ binary: null, outcome: "pip-failed", errorTail: `first\n${forged}` });
  const lines = [];
  const warn = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  try {
    __setMarkitdownProvisionerForTest(failed);
    stt.__setSttProvisionerForTest(failed);
    tts.__setTtsProvisionerForTest(failed);
    prewarmMarkitdown();
    stt.prewarmStt();
    tts.prewarmTts();
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    console.warn = warn;
    __setMarkitdownProvisionerForTest();
    stt.__setSttProvisionerForTest();
    tts.__setTtsProvisionerForTest();
  }
  for (const [label, tag] of [["markitdown", "markitdown"], ["stt", "faster-whisper"], ["tts", "kokoro-onnx"]]) {
    const log = lines.find((l) => l.includes(tag) && l.includes("FAILED"));
    check(`${label} warning: no line of the output starts a log line`, !!log && log.includes(`  | ${forged}`) && !log.split("\n").includes(forged), log ?? lines);
  }
}

// --- 11: git push ---
{
  const repo = mkdtempManaged("loom-mask-repo-");
  const remote = mkdtempManaged("loom-mask-remote-");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  git(remote, "init", "-q", "--bare");
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "loom-test@example.com");
  git(repo, "config", "user.name", "loom-test");
  git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-push"),
    "#!/bin/sh\necho 'policy refused the push to http://bob:HOOKSECRET@r.invalid/x.git' >&2\nexit 1\n", { mode: 0o755 });
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo }).toString().trim();
  git(repo, "config", `branch.${branch}.remote`, "origin");
  git(repo, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  const r = await new GitWriter(repo).push();
  check("git push error: says why, without the credential", r.ok === false && r.error === "policy refused the push to http://***@r.invalid/x.git", r);
  // the other call: a work-tree refusal quotes the folder git would have acted on
  const redirected = path.join(mkdtempManaged("loom-mask-wt-"), "x_password=WTSECRET");
  fs.mkdirSync(redirected);
  git(repo, "config", "core.worktree", redirected);
  const refused = await new GitWriter(repo).createBranch("other");
  check("git work-tree refusal: names the folder without the credential", refused.ok === false && refused.error.includes("x_password=***") && !refused.error.includes("WTSECRET"), refused);
}

// --- 12: a failing git grep's stderr in the daemon log ---
{
  const repo = mkdtempManaged("loom-mask-grep-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.js"), "export default 1;\n");
  git("add", "a.js");
  git("-c", "user.email=loom-test@example.com", "-c", "user.name=loom-test", "commit", "-q", "-m", "initial");
  const lines = [];
  const warn = console.warn;
  console.warn = (...a) => lines.push(a.join(" "));
  let referenced;
  try {
    // an unbalanced "(" makes the real git refuse the pattern
    referenced = await repoTreeReferencesInertPrefix(repo, "HEAD", "docs(", 60_000);
  } finally {
    console.warn = warn;
  }
  const log = (lines.find((l) => l.includes("[git:inert-prefix-scan]")) ?? "").split("\n");
  check("inert-prefix scan: a failed git grep's stderr is quoted", referenced === true && log.some((l) => l.startsWith("  | fatal:")) && log.slice(1).every((l) => l.startsWith("  | ")), lines);
}

console.log(failures === 0 ? "\n✅ ALL PASS — child output is masked at each site; clean gate output is unchanged." : `\n❌ ${failures} failure(s)`);
await finishAndExit(failures === 0 ? 0 : 1);
