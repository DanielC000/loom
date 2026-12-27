// Card 9a7fe016: the masker joins the walks that stand at the same place, so that repeated keys stay linear. Every
// key's answer must still be the one its own walk gives: the masker is compared with a copy of itself, made here, in
// which each walk goes the whole way, over generated texts that nest keys densely. The generator builds from pieces
// (keys, codes, containers), since single random characters do not nest a key inside a code behind another key.
//
// Run: 1) build, 2) node test/mask-walks.mjs [url of another build's mask-credentials.js, compared instead]
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { finishAndExit, mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-mask-walks-");

const masker = process.argv[2] ?? new URL("../dist/security/mask-credentials.js", import.meta.url).href;
const mask = await import("../dist/security/mask-credentials.js");
const S = await import("../dist/git/shown-text.js");
const { gitError } = await import("../dist/git/writer.js");

let failures = 0;
const check = (label, ok, extra) => {
  if (ok) console.log(`PASS  ${label}`);
  else { failures++; console.log(`FAIL  ${label}${extra === undefined ? "" : `  — ${JSON.stringify(extra).slice(0, 700)}`}`); }
};

const ESC = "\u001b";
const BEL = "\u0007";

// --- 1: the texts of review 7, each shown by the skip that stood in for the walk ---
const SHOWN_ONCE = [
  `?token=${ESC}[?token= PLUM77 ok`,
  `?token=\u009b?token="PLUM77" ok`,
  `https://h.invalid/x?token=${ESC}[&token= PLUM77 ok`,
  `?token=${ESC}[#access_token="PLUM77" ok`,
  `;token=${ESC}]0;;token=\u000e${BEL} PLUM77 ok`,
  `;token=${ESC}]0;;token=\u009bm${BEL} PLUM77 ok`,
  `;token=${ESC}P;token=\u000f${ESC}\\ PLUM77 ok`,
  `#id_token=${ESC}]0;#id_token=\u000e${BEL} PLUM77 ok`,
];
const gate = S.shownRunner(async (text) => ({ outputTail: text, failingTest: text }));
const SHOWN_BY = {
  maskCredentials: (t) => mask.maskCredentials(t), scrub: (t) => mask.scrub(t), scrubLines: (t) => mask.scrubLines(t),
  scrubLastWritten: (t) => mask.scrubLastWritten(t), maskName: (t) => mask.maskName(t),
  shownLine: (t) => S.shownLine(t, 400), shownHead: (t) => S.shownHead(t, 4000), shownTail: (t) => S.shownTail(t, 1500),
  shownOutputLine: (t) => S.shownOutputLine(t), gitError: (t) => gitError(new Error(t)),
  "a gate's outputTail": async (t) => (await gate(t)).outputTail, "a gate's failingTest": async (t) => (await gate(t)).failingTest,
};
for (const text of SHOWN_ONCE) {
  const bad = [];
  for (const [name, read] of Object.entries(SHOWN_BY)) {
    const out = await read(text);
    if (typeof out !== "string" || out.includes("PLUM")) bad.push(name);
  }
  check(`no function shows the value of ${JSON.stringify(text)}`, bad.length === 0, bad);
}

// --- 2: the masker against itself without any joining ---
/** `valueStart` and `values` as they were before anything was passed over or joined: every key walks the whole way. */
const WHOLE_WAY = {
  valueStart: String.raw`function valueStart(text, at, blanks, into) {
  const hidden = Array.isArray(into) ? into : into.hidden;
  let from = at;
  for (let next = at, coded = false;;) {
    UNSEEN_AT.lastIndex = next;
    const code = UNSEEN_AT.exec(text);
    if (code) {
      const { csi, params, final, osc, title, end, str, body, stop } = code.groups;
      const intro = csi ?? osc ?? str;
      coded ||= csi ? final !== undefined : after(SKIPPED, text, next) >= 0;
      if (intro && (csi ? final : end ?? stop) === undefined) {
        next += intro.length;
        from = next;
        continue;
      }
      const inner = heldBy(params, title, body);
      if (inner) hidden.push([next + intro.length, next + intro.length + inner.length]);
      next += code[0].length;
      if (osc || str || (csi && inner.length > PARAMETERS)) from = next;
      continue;
    }
    const mark = after(SKIPPED, text, next);
    if (mark >= 0) {
      coded = true;
      next = mark;
      continue;
    }
    const found = text[next];
    if (found === '"' || found === "'" || ((found === " " || found === "\t") && (blanks || coded))) {
      from = next += 1;
      continue;
    }
    return found === undefined || AT_SPACE.test(found) || IN_A_CODE.test(text.slice(from, next)) ? next : from;
  }
}`,
  values: String.raw`function values(text, starts, find, ends, held) {
  const found = [];
  let copied = 0;
  for (const { index } of text.matchAll(starts)) {
    const start = find(text, index, [0, 0]);
    if (start < 0 || start < copied) continue;
    const end = endOfValue(text, start, ends, held);
    if (end > start) {
      found.push([start, end, index]);
      copied = end;
    }
  }
  return found;
}`,
};

const copies = mkdtempManaged("loom-mask-walks-copy-");
const builtIn = path.dirname(fileURLToPath(masker));
fs.writeFileSync(path.join(copies, "package.json"), '{"type":"module"}');
fs.copyFileSync(path.join(builtIn, "invisible.js"), path.join(copies, "invisible.js"));
const built = fs.readFileSync(fileURLToPath(masker), "utf8").replace(/\r\n/g, "\n");
let whole = built;
for (const [name, source] of Object.entries(WHOLE_WAY)) {
  const declared = new RegExp(`^function ${name}\\([^]*?^\\}$`, "m");
  if (!declared.test(whole)) throw new Error(`the built masker declares no ${name}`);
  whole = whole.replace(declared, () => source);
}
const load = async (file, source) => {
  fs.writeFileSync(path.join(copies, file), `${source}\nexport { secretsAsWritten };\n`);
  return import(pathToFileURL(path.join(copies, file)).href);
};
const joined = await load("joined.js", built);
const walked = await load("walked.js", whole);
// The masker remembers a walk only at every JOIN_EVERY-th place, so short texts would hardly join at all: a second
// copy remembers every place.
const often = built.replace(/^const JOIN_EVERY = \d+;$/m, "const JOIN_EVERY = 1;");
check("the built masker remembers walks in steps this test can shorten", often !== built);
const eager = await load("eager.js", often);

/** The places a masker finds, as written and through every view, and what a cut line loses. Not the order, nor how
 *  often one place was found: only the union is masked. */
const places = (spans) => [...new Set(spans.map((span) => span.join(",")))].sort().join(" ");
const spansOf = [(m, text) => places(m.secretsAsWritten(text)), (m, text) => places(m.secrets(text))];
const lostStartOf = [(m, text) => m.maskCut(null, text)];
/** A red run stops here. */
const ENOUGH = 40;

let seed = 7;
const below = (n) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
const one = (list) => list[below(list.length)];
// every key kind: assignments, parameters that skip blanks, strict ones, and names and signs apart from each other
const KEYS = [
  "_auth=", "_authToken=", "_password =", "?token=", "&token =", "&amp;sig=", ";token=", ";token=", "#id_token=",
  "?token=", "#access_token=", "?token", ";token", "=",
  // split by what nobody sees and by a colour code: only a view reads these
  "_au\u200bth=", `?to${ESC}[mken=`,
];
const BITS = [
  "", "", "", "", "", " ", " ", "\t", '"', "'", "=", "\u000e", "\u000f", `${ESC}[0m`, "\u009bm", `${ESC}[`, "\u009b", `${ESC}(B`,
  `${ESC}(=`, `${ESC}[=m`, `${ESC}[ q`, BEL, `${ESC}\\`, "\u009c", "\u200b", "\u0001", "m", "PLUM77", "\n", "\r", "@", "//", "ok",
];
/** A code that holds the text inside it, and the last: inside the parameters of a CSI, whose final letter the text
 *  then gives. */
const CONTAINERS = [
  [`${ESC}]0;`, BEL], [`${ESC}]`, `${ESC}\\`], ["\u009d", "\u009c"], [`${ESC}P`, `${ESC}\\`], ["\u0090", "\u009c"],
  [`${ESC}[`, "m"], ["\u009b", "m"], [`${ESC}[`, ""], ["\u009b", ""], ['"', '"'], ["\u000e", "\u000f"], ["", ""],
];
const bits = () => (below(2) ? one(BITS) : one(BITS) + one(BITS));
const nested = (depth) => {
  let text = one(KEYS) + bits();
  if (depth > 0 && below(3)) {
    const [open, close] = one(CONTAINERS);
    text += open + nested(depth - 1) + (below(4) ? close : "") + bits();
  }
  return below(4) ? text : text + nested(0);
};
const TAILS = [" PLUM77 ok", '"PLUM77" ok', "PLUM77", " x", ""];
const generated = () => nested(2 + below(2)) + one(TAILS);

const differs = [];
const started = performance.now();
const compare = (texts, answers) => {
  for (const text of texts) {
    if (differs.length >= ENOUGH) return;
    if (answers.some((answer) => [eager, joined].some((m) => answer(m, text) !== answer(walked, text)))) differs.push(text);
  }
};
const shortTexts = Array.from({ length: 40_000 }, generated);
// long ones, where many walks join one another
const longTexts = Array.from({ length: 300 }, () => Array.from({ length: 2 + below(40) }, generated).join(one(["", " ", ";", "\n", `${ESC}]`])));
compare(shortTexts, spansOf);
const short = differs.length;
compare(longTexts, spansOf);
// What a cut line loses is asked only where every place agrees: a masker that takes another walk's start can go back
// and forth there, for good.
if (!differs.length) compare([...shortTexts, ...longTexts], lostStartOf);
console.log(`40000 short and 300 long generated texts compared in ${Math.round((performance.now() - started) / 1000)} s; ${differs.length} differ (${short} short)`);
// which way of being wrong: a key that starts inside a CSI's parameters, or any other
const inParameters = differs.filter((text) => /(\u001b\[|\u009b)[?;&#]/.test(text));
const others = differs.filter((text) => !/(\u001b\[|\u009b)[?;&#]/.test(text));
const shortest = (list) => JSON.stringify(list.reduce((a, b) => (b.length < a.length ? b : a), list[0] ?? ""));
if (differs.length) {
  console.log(`  a key starting inside a CSI's parameters: ${inParameters.length}, e.g. ${shortest(inParameters)}`);
  console.log(`  none such: ${others.length}, e.g. ${shortest(others)}`);
}
check("every key's answer is that of its own walk, gone the whole way", differs.length === 0, differs.slice(0, 3));

console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
await finishAndExit(failures ? 1 : 0);
