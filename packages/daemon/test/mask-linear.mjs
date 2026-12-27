// Masking stays linear whatever a worker repeats: every key kind, in every container, split by every splitter, with
// every filler behind its `=`, repeated to 64 KiB. Generated on purpose: a shape was twice missing from a hand-made
// list. Two bounds: a wall clock one that a loaded machine can meet, and the growth of this process's own time, since
// a square with a small factor stays under the first: twice the text costs about twice as much (GROWTH), and four
// times for a square. Growth is only asked of what costs enough to be read off the processor's clock, and a shape that
// grew too much is asked again at four times the length, since a busy PC can double one of two measurements.
//
// Six parts that run side by side; `mask-linear-*.mjs` set MASK_LINEAR and import this file for the other five.
// "assignments" (this file run by itself) and "queries" split the shapes by key kind, through scrubLines; "beside-1"
// to "beside-4" put every kind of thing on both sides of a key, through the other functions.
//
// Run: 1) build, 2) node test/mask-linear.mjs [url of another build's mask-credentials.js, to prove a red]
import "./_guard.mjs";
import { spawn } from "node:child_process";
import { finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-mask-linear-");

const masker = process.argv[2] ?? new URL("../dist/security/mask-credentials.js", import.meta.url).href;
const BOUND_MS = 2500;
/** Twice the text may cost this many times as much, counting the half as no cheaper than FLOOR_MS. */
const GROWTH = 3;
const FLOOR_MS = 40;
/** A child silent this long is inside one shape: it is ended and the shape counted slow. */
const SILENCE_MS = 6000;
/** A red run stops here: each slow shape costs seconds. */
const ENOUGH = 8;

const ESC = "\u001b";
const part = globalThis.MASK_LINEAR ?? "assignments";
const KINDS = { assignments: ["_auth=", "_authToken=", "_password=", "//bot:"], queries: ["?token=", ";token=", "#id_token=", "&amp;sig="] };
const CONTAINERS = [
  ["bare", "", ""], ["title", `${ESC}]`, "\u0007"], ["title, ESC backslash", `${ESC}]0;`, `${ESC}\\`], ["8-bit title", "\u009d", "\u009c"],
  ["device string", `${ESC}P`, `${ESC}\\`], ["8-bit device string", "\u0090", "\u009c"], ["title without end", `${ESC}]`, ""],
  ["behind a colour code", `${ESC}[0m`, ""],
];
const SPLITTERS = [["whole", ""], ["ZWSP", "\u200b"], ["U+0001", "\u0001"], ["colour code", `${ESC}[m`]];
const FILLERS = [["nothing", ""], ["blank", " "], ["quote", '"'], ["word", "PLUM77"], ["U+0001", "\u0001"], ["ampersand", "&"], ["return", "\r"]];

/** A key, or what starts like one, and what a text can hold beside it. */
const STARTS = ["", `${ESC}]0;_au\u0001th=`, `_au\u200bth=${ESC}]0;`, "_auth=", "?token=", ";token=", "//a:b", "//", "@", "=", "_auth"];
const BESIDE = [
  "\u200b", "\u0001=\u0007", "\u009b1234;", "\u0001", ESC, `${ESC}[`, `${ESC}[0m`, "\u009b", "\u009d", `${ESC}]`, `${ESC}]a\u0007`, `${ESC}P`,
  `${ESC}Pa${ESC}\\`, "\u0090", "\u0090a\u009c", `${ESC}(B`, `${ESC}(=`, `${ESC}7`, "\r", "\n", "\r\n", " ", "\uffff", "\ufffe", '"', `${ESC}[0;`, "\ud800",
];

const shapes = [];
if (part in KINDS) {
  for (const key of KINDS[part]) {
    for (const [container, open, close] of CONTAINERS) {
      for (const [splitter, gap] of SPLITTERS) {
        for (const [filler, fill] of FILLERS) {
          shapes.push({ name: `${key} in ${container}, split: ${splitter}, filler: ${filler}`, unit: `${open}${key.slice(0, 3)}${gap}${key.slice(3)}${fill}${close}` });
        }
      }
    }
  }
} else {
  for (const key of STARTS) {
    for (const beside of BESIDE) {
      for (const unit of [key + beside, beside + key]) shapes.push({ name: JSON.stringify(unit), unit });
    }
  }
}
// Keys of several kinds inside one another's codes (review 7 of card 9a7fe016): each joins another's walk.
if (part === "queries") {
  for (const unit of [
    `${ESC}]0;;token=\u0007${ESC}]0;?token=\u0007`, `;token=${ESC}]0;?token=\u0007 `, `?token=${ESC}[?token= `, `_auth=${ESC}[_auth=`,
    `;token=${ESC}]0;_auth=\u000e;token=\u0007 `, `${ESC}[?token=`, `#id_token=${ESC}P#id_token=${ESC}\\`, "\u009d;token=\u0001\u009c",
    `?token=\u200b;token=${ESC}[m `, `${ESC}]_au\u0001th=\u000b\u0007`,
  ]) shapes.push({ name: `mixed ${JSON.stringify(unit)}`, unit });
}
const FUNCTIONS = { "beside-1": ["maskCut", "scrub"], "beside-2": ["maskCutStripped", "shownLine", "shownOutputLine"], "beside-3": ["scrubLastWritten"], "beside-4": ["maskName"] }[part] ?? ["scrubLines"];

const CHILD = `const [, url, from, names, growth, floor] = process.argv; const m = await import(url);
const spent = (read, text) => { const before = process.cpuUsage(); read(text); const used = process.cpuUsage(before); return (used.user + used.system) / 1000; };
const shown = await import(new URL("../git/shown-text.js", url).href);
const sgr = (line) => line.replace(/\\x1b\\[[0-9;]*[a-zA-Z]/g, "");
const all = {
  scrubLines: m.scrubLines, scrub: m.scrub, scrubLastWritten: m.scrubLastWritten, maskName: m.maskName,
  maskCut: (t) => m.maskCut("", t), maskCutStripped: (t) => m.maskCutStripped("", t, sgr),
  shownLine: (t) => shown.shownLine(t, 400), shownOutputLine: shown.shownOutputLine,
};
const run = names.split(",").map((name) => all[name]);
let input = ""; for await (const chunk of process.stdin) input += chunk;
const units = JSON.parse(input);
for (let i = Number(from); i < units.length; i++) {
  process.stdout.write("at " + i + "\\n");
  const text = units[i].repeat(Math.ceil(65536 / units[i].length));
  const half = units[i].repeat(Math.ceil(32768 / units[i].length));
  let slowest = 0;
  for (const [n, read] of run.entries()) {
    const started = performance.now();
    let whole = spent(read, text);
    slowest = Math.max(slowest, performance.now() - started);
    // alive between the functions: the parent's watch is for one of them
    process.stdout.write("at " + i + "\\n");
    if (whole > growth * floor) {
      // the cheapest of three runs each: a pause for the heap, or a slower core, is no growth
      let halved = spent(read, half);
      for (let again = 0; again < 2 && whole > growth * Math.max(halved, floor); again++) {
        whole = Math.min(whole, spent(read, text));
        halved = Math.min(halved, spent(read, half));
        process.stdout.write("at " + i + "\\n");
      }
      if (whole > growth * Math.max(halved, floor)) {
        // a busy PC can make twice the length look like four times, not four times the length like sixteen
        const fourfold = units[i].repeat(Math.ceil(131072 / units[i].length));
        let twice = spent(read, fourfold);
        process.stdout.write("at " + i + "\\n");
        twice = Math.min(twice, spent(read, fourfold));
        process.stdout.write("at " + i + "\\n");
        if (twice > (growth * growth - 1) * Math.max(halved, floor)) process.stdout.write("grew " + i + " " + names.split(",")[n] + " " + Math.round(halved) + " " + Math.round(whole) + " " + Math.round(twice) + "\\n");
      }
    }
  }
  process.stdout.write("took " + i + " " + Math.round(slowest) + "\\n");
}
process.stdout.write("end\\n");`;

const units = JSON.stringify(shapes.map((shape) => shape.unit));
const slow = [];
let measured = 0;
let worst = [0, ""];
let broken;

/** One child from shape `from` on; resolves with the shape to go on from, or the length when none is left. */
const run = (from) => new Promise((resolve) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD, masker, String(from), FUNCTIONS.join(","), String(GROWTH), String(FLOOR_MS)], { stdio: ["pipe", "pipe", "pipe"] });
  let at = from;
  let pending = "";
  let errors = "";
  let ended = false;
  let silent = false;
  let timer;
  const watch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { silent = true; child.kill(); }, SILENCE_MS);
  };
  child.stdout.on("data", (data) => {
    watch();
    const lines = (pending + data).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const [word, index, ms, halved, whole, fourfold] = line.split(" ");
      if (word === "at") at = Number(index);
      else if (word === "end") ended = true;
      else if (word === "grew") {
        // here `ms` is the function's name
        slow.push([shapes[Number(index)].name, `${ms}: ${halved} ms at 32 KiB, ${whole} ms at 64 KiB, ${fourfold} ms at 128 KiB, ${(fourfold / Math.max(halved, FLOOR_MS)).toFixed(1)} times for four times the length`]);
        if (slow.length >= ENOUGH) child.kill();
      }
      else {
        measured++;
        if (Number(ms) > worst[0]) worst = [Number(ms), shapes[Number(index)].name];
        if (Number(ms) >= BOUND_MS) slow.push([shapes[Number(index)].name, `${ms} ms`]);
        if (slow.length >= ENOUGH) child.kill();
      }
    }
  });
  child.stderr.on("data", (data) => { errors += data; });
  child.on("close", () => {
    clearTimeout(timer);
    if (ended) return resolve(shapes.length);
    if (silent) slow.push([shapes[at].name, `ended after ${SILENCE_MS} ms of silence`]);
    else if (slow.length < ENOUGH) { broken = errors.slice(-800) || "the child stopped without a word"; return resolve(shapes.length); }
    resolve(at + 1);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(units);
  watch();
});

const started = performance.now();
for (let from = 0; from < shapes.length && slow.length < ENOUGH;) from = await run(from);

const seconds = Math.round((performance.now() - started) / 1000);
console.log(`${shapes.length} shapes, ${measured} measured in ${seconds} s; slowest measured ${worst[0]} ms: ${JSON.stringify(worst[1])}`);
let failures = 0;
const check = (label, ok, extra) => {
  if (ok) console.log(`PASS  ${label}`);
  else { failures++; console.log(`FAIL  ${label}  — ${JSON.stringify(extra)}`); }
};
check(`generated shapes (${part}), 64 KiB each, ${FUNCTIONS.join(", ")} under ${BOUND_MS} ms and at most ${GROWTH} times the cost of half`,
  !broken && slow.length === 0 && measured === shapes.length, broken ?? { slow, measured });
console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
finishAndExit(failures ? 1 : 0);
