// Generates crates/loom-contract/src/current_plan/parity_corpus.json: inputs and the output the TS `neutraliseLoomFrames` gives for each, which the
// Rust neutraliser must reproduce byte for byte. One-off, never run at build or test time. Usage:
//   node scripts/gen-frame-parity-corpus.mjs <path-to-primary-packages/daemon> [--check]
// `--check` writes nothing: it exits 1 when the corpus's `source.sha256` no longer matches primary's neutraliser block and table file.
// Nothing in the primary checkout is written, and only `src/sessions/current-plan.ts` and `src/sessions/frame-confusables.ts` are read: both are
// transpiled with the checkout's own TypeScript into a temp dir, the imports the neutraliser does not use are dropped, and the real function runs
// from there. It refuses any node whose Unicode is not 16.0.
// It writes bare LF: afterwards run `node packages/daemon/test/working-tree-eol-guard.mjs --fix`.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const daemon = process.argv[2];
if (!daemon) {
  console.error("usage: node scripts/gen-frame-parity-corpus.mjs <path-to-primary-packages/daemon>");
  process.exit(2);
}
if (process.versions.unicode !== "16.0") {
  console.error(`node implements Unicode ${process.versions.unicode}, pinned 16.0`);
  process.exit(1);
}
const ts = createRequire(path.join(daemon, "package.json"))("typescript");
const sessions = path.join(daemon, "src", "sessions");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frame-corpus-"));
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sourceHashes = {};
// What the corpus is tied to in current-plan.ts: the contiguous block from IGNORABLE_OR_FORMAT_RE to the end of neutraliseLoomFrames (every regex,
// projectCodePoint and the neutraliser), transpiled with comments removed. Edits elsewhere in the file and comment-only edits do not move it.
function functionBlockFingerprint(raw) {
  const source = raw.replace(/\r\n/g, "\n");
  const start = source.indexOf("const IGNORABLE_OR_FORMAT_RE");
  const fn = source.indexOf("export function neutraliseLoomFrames(");
  const end = fn < 0 ? -1 : source.indexOf("\n}\n", fn);
  if (start < 0 || fn < start || end < 0) throw new Error("current-plan.ts no longer has the block this generator fingerprints");
  const block = source.slice(start, end + 3);
  return ts.transpileModule(block, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText;
}
let neutralise;
let projectCodePoint;
let strippedRe;
let table;
try {
  for (const name of ["current-plan", "frame-confusables"]) {
    const source = fs.readFileSync(path.join(sessions, `${name}.ts`), "utf8");
    sourceHashes[name === "current-plan" ? "current-plan.ts#neutraliseLoomFrames" : `${name}.ts`] = sha256(
      name === "current-plan" ? functionBlockFingerprint(source) : source.replace(/\r\n/g, "\n"),
    );
    let js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    js = js.replace(/^import .* from "([^"]+)";\r?$/gm, (line, from) => (from.startsWith("node:") || from === "./frame-confusables.js" ? line : ""));
    if (name === "current-plan") {
      js = js.replace("function projectCodePoint(", "export function projectCodePoint(").replace("const IGNORABLE_OR_FORMAT_RE", "export const IGNORABLE_OR_FORMAT_RE");
      if (!js.includes("export function projectCodePoint(") || !js.includes("export const IGNORABLE_OR_FORMAT_RE")) throw new Error("the TS source no longer has the names this generator exports");
    }
    fs.writeFileSync(path.join(tmp, `${name}.js`), js);
  }
  ({ neutraliseLoomFrames: neutralise, projectCodePoint, IGNORABLE_OR_FORMAT_RE: strippedRe } = await import(pathToFileURL(path.join(tmp, "current-plan.js")).href));
  ({ FRAME_CONFUSABLE_ENTRIES: table } = await import(pathToFileURL(path.join(tmp, "frame-confusables.js")).href));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const corpusPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../crates/loom-contract/src/current_plan/parity_corpus.json");
if (process.argv[3] === "--check") {
  const committed = JSON.stringify(JSON.parse(fs.readFileSync(corpusPath, "utf8")).source.sha256);
  const live = JSON.stringify(sourceHashes);
  console.log(committed === live ? "the corpus ties to primary's neutraliser" : `the corpus is stale against primary: committed ${committed}, primary ${live}`);
  process.exit(committed === live ? 0 : 1);
}

const cp = (n) => String.fromCodePoint(n);
const cases = [];
const add = (input) => {
  if (!input.isWellFormed()) throw new Error(`a corpus input holds a lone surrogate, which a Rust string cannot: ${JSON.stringify(input)}`);
  cases.push([input, neutralise(input)]);
};

// The a4e7b72f paste-placeholder shapes: forged ones (case, invisibles, confusables, fullwidth, blanks, no space, parity) and the controls it must leave alone.
function pasteShapes() {
  const PH = " +348 lines]";
  const FW = (s) => [...s].map((c) => cp(c.charCodeAt(0) + 0xfee0)).join("");
  return [
    "[Pasted text #1" + PH, "[pasted text #1" + PH, "[PASTED TEXT #12" + PH, "[pAsTeD tExT #3" + PH,
    "[Pas" + cp(0x200b) + "ted text #1" + PH, "[" + cp(0x200b) + "Pasted text " + cp(0x2060) + "#1" + PH,
    "[P" + cp(0x0430) + "sted text #1" + PH, "[" + cp(0x0440) + "ast" + cp(0x0435) + "d text #1" + PH, "[Pasted t" + cp(0x0435) + cp(0x0445) + "t #1" + PH,
    "[Pa" + cp(0x0455) + "ted text #1" + PH, "[Pasted " + cp(0x0422) + "ext #1]", "[Paste" + cp(0x0501) + " text #1]",
    "[" + FW("Pasted") + " " + FW("text") + " #1" + PH, "[Pasted text " + cp(0xff03) + "1" + PH, cp(0xfe47) + "Pasted text #1" + PH, "[Pästed text #1" + PH,
    "[Pasted  text  #1" + PH, "[Pasted\ttext\t#1" + PH, "[Pasted text　#1" + PH, "[Pasted" + cp(0x2800) + "text #1" + PH, "[ Pasted text #1" + PH, "[Pastedtext#1" + PH,
    "see the note [Pasted text #1" + PH + " here", "[Pasted text #1] and [pasted text #2]", "intro\n[Pasted text #7" + PH + "\noutro", "[loom:x] [Pasted text #1" + PH,
    "\\\\[Pasted text #1" + PH, "\\[Pasted text #1" + PH, "\\\\\\[Pasted text #1" + PH, "[Pasted text #]",
    "I pasted text #3 here", "Pasted text #3 was a large file", "# Pasted text #3\n## pasted text", "[Pasted text 3" + PH, "[Pasted\ntext #1" + PH, "[Pasted text\n#1" + PH,
    "[Pasted texts #1" + PH, "(Pasted text #1" + PH, "[pasted text](#1)", "[Pasted image #1]", "[Pasted text +348 lines]",
  ];
}

// The named adversarial inputs: every shape the e9e3ed33 checks use, plus parity and idempotence shapes.
const fixed = [
  "", "plain text", "[loom:x]", "text [loom:x] mid", "[/loom:current-plan]", "[LoOm:x][/LOOM:y]", "[loom:a][loom:b]", "[loom]", "[room:x]", "[looming]",
  "a\r[loom:x]\n\t[/loom:y]", "\\[loom:x]", "\\\\[loom:x]", "\\\\\\[loom:x]", "\\\\\\\\[loom:x]", "\\\\" + cp(0xfe47) + "loom:x]", "\\" + cp(0xfe47) + "loom:x]",
  "[\nloom:x]", "[ loom:x]", "[\tloom:x]", "[/ loom:current-plan]", "[" + cp(0x2800) + "loom:x]", "[" + cp(0x0301) + "loom:x]", "[lo" + cp(0x0300) + "om:" + cp(0x0301) + "x]",
  "[l" + cp(0x043e) + cp(0x043e) + "m:x]", "[" + cp(0x2215) + "loom:x]", "[" + cp(0x2044) + "loom:x]", "[loom" + cp(0x2236) + "x]", cp(0x3010) + "loom:x" + cp(0x3011),
  "[löom:x]", "[ĺoom:x]", "[l" + cp(0x7f) + "oom:x]", cp(0xff3b) + "loom:x]", cp(0xff3b) + "/loom:current-plan]", "[loom" + cp(0xff1a) + "x]",
  [...cp(0xff3b) + "loom:"].join(""), cp(0xfe47) + "loom:x]", "[" + [..."loom"].map((c) => cp(0x1d5ee + c.charCodeAt(0) - 0x61)).join("") + ":x]",
  ...[0x118e3, 0x11700, 0x217f, 0x1d426].map((c) => "[loo" + cp(c) + ":x]"),
  ...[0x2028, 0x2029, 0x0d].map((c) => "[" + cp(c) + "loom:x]"),
  "計画 — café naïve ﬁnal ﬂow ① ½ … Ａ 한국어 😀 [looming] (loom:x) [loom] a:b rn\n\tindented [x]", "⚠" + cp(0xfe0f),
  "[loom:x] [/loom:y] \\\\[loom:z]", cp(0xfe47) + "loom:x] [/loom:y] \\\\[loom:z]", cp(0xfeff) + "[loom:x]", "x" + cp(0x200d) + "\n" + cp(0x200c) + cp(0xfeff) + "[LOOM:x]",
  ...pasteShapes(),
  "[" + cp(0x20dd) + "loom:x]", "[" + cp(0x93b) + "loom:x]", "[" + cp(0xb9) + "oom:x]", "[" + cp(0xcc) + "oom:x]", "[" + cp(0x1b) + "loom:x]",
  "[[loom:x]", "[[[/loom:x]", "[" + cp(0x0903) + "loom:x]", "[loom" + cp(0x0903) + "x]", "가[loom:x]", "가[가loom:x]",
];
for (const f of fixed) add(f);
for (const ch of ["­", "͏", "؜", "᠎", cp(0xfe00), cp(0xfe0f), cp(0xe0001), cp(0xe007f), cp(0xe0100), cp(0x7f)]) add("[" + ch + "loom:x] [/lo" + ch + "om:y]");

// A seeded mix of fragments: frame tokens, backslash runs, blanks, marks, brackets, every table source and compatibility forms.
let seed = 0x6d0f27bd;
const rand = (n) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
};
const tokens = ["[", "[", "[", "/", "loom:", "loom:", "LOOM:", "Loom:", "oom:", "lo", "om", ":", "l", "o", "m", "\\", "\\", "\\\\", " ", "\t", "\r", "\n", "x", "]", "rn", "Pasted text #", "pasted", "text", "#", "Pasted text #1 +3 lines]"];
const exotic = [
  ...table.map(([c]) => cp(c)),
  ...[0x00ad, 0x034f, 0x061c, 0x180e, 0xfe00, 0xfe0f, 0xe0001, 0xe007f, 0xe0100, 0x200b, 0x200d, 0x2060, 0x202e, 0xfeff, 0x7f].map(cp),
  ...[0x0300, 0x0301, 0x0903, 0x20dd, 0x3099].map(cp),
  ...[0xa0, 0x2000, 0x2028, 0x2029, 0x3000, 0x2800].map(cp),
  ...[0x3010, 0x3014, 0xff3b, 0xfe47, 0x2768, 0x2772, 0x0f3a, 0x2e22, 0x2e02].map(cp),
  ..."ｌｏｏｍ：／ﬁ½①Ａöĺé한国😀",
];
for (let i = 0; i < 1500; i++) {
  const n = 3 + rand(12);
  let s = "";
  for (let k = 0; k < n; k++) s += rand(3) === 0 ? exotic[rand(exotic.length)] : tokens[rand(tokens.length)];
  add(s);
}
const changed = cases.filter(([a, b]) => a !== b).length;

// Per code point, how the neutraliser treats it in each of 17 slots: as the `[`, the `/`, the l, the first o, the m and the colon of a frame, then
// at each of the 11 non-blank positions of the `pasted text #` prefix of `[pasted text #1]`.
// 0 unchanged, 1 escaped with every code point kept, 2 anything else (stripped, folded). Runs of equal signatures are stored once; an absent code
// point is all zeros.
const TEMPLATE = "[pasted text #1]";
const pasteSlots = [...TEMPLATE].map((ch, i) => i).filter((i) => i >= 1 && i <= 13 && TEMPLATE[i] !== " ");
const shapes = [
  (c) => c + "loom:x]", (c) => "[" + c + "loom:x]", (c) => "[" + c + "oom:x]", (c) => "[l" + c + "om:x]", (c) => "[loo" + c + ":x]", (c) => "[loom" + c + "x]",
  ...pasteSlots.map((i) => (c) => TEMPLATE.slice(0, i) + c + TEMPLATE.slice(i + 1)),
];
const sweep = [];
// TS's own per-code-point answer for every NON-identity code point: null when the strip removes it, else `projectCodePoint(ch)` (a string, possibly "").
const projection = [];
for (let c = 0; c <= 0x10ffff; c++) {
  if (c >= 0xd800 && c <= 0xdfff) continue;
  const ch = cp(c);
  if (ch.replace(strippedRe, "") === "") projection.push([c, null]);
  else if (projectCodePoint(ch) !== ch) projection.push([c, projectCodePoint(ch)]);
  const sig = shapes.map((shape) => {
    const input = shape(ch);
    const out = neutralise(input);
    return out === input ? "0" : out === "\\" + input ? "1" : "2";
  }).join("");
  if (/^0+$/.test(sig)) continue;
  const last = sweep[sweep.length - 1];
  if (last && last[1] === c - 1 && last[2] === sig) last[1] = c;
  else sweep.push([c, c, sig]);
}

const escape = (json) => json.replace(/[\u007f-￿]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
const body = {
  source: { node: process.version, unicode: process.versions.unicode, icu: process.versions.icu, typescript: ts.version, sha256: sourceHashes },
  summary: { cases: cases.length, changed, sweepRuns: sweep.length, projections: projection.length },
  cases,
  sweep,
  projection,
};
const lines = [
  "{", `  "source": ${JSON.stringify(body.source)},`, `  "summary": ${JSON.stringify(body.summary)},`,
  '  "cases": [', cases.map((c) => "    " + escape(JSON.stringify(c))).join(",\n"), "  ],",
  '  "sweep": [', sweep.map((s) => "    " + JSON.stringify(s)).join(",\n"), "  ],",
  '  "projection": [', projection.map((p) => "    " + escape(JSON.stringify(p))).join(",\n"), "  ]", "}", "",
];
fs.writeFileSync(corpusPath, lines.join("\n"));
console.log(`wrote ${cases.length} cases (${changed} changed), ${sweep.length} sweep runs and ${projection.length} projections to ${corpusPath}`);
