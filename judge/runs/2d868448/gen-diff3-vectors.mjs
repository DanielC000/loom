// Generates crates/loom-skills/src/diff3/vectors.json: what node-diff3 3.2.1 itself answers, for the Rust port to match.
// Usage: node judge/runs/2d868448/gen-diff3-vectors.mjs <path to node-diff3's dist/diff3.mjs> <out.json>
// `mergeSkillContent` below is a line-for-line copy of the reference's (packages/daemon/src/skills/store.ts 697 to 720, plus its
// normalizeForCompare at 289); everything it calls into is the library, so the vectors pin the port to the library and not to this copy.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const [libPath, outPath] = process.argv.slice(2);
if (!libPath || !outPath) { console.error("usage: gen-diff3-vectors.mjs <diff3.mjs> <out.json>"); process.exit(2); }
const { diff3Merge } = await import(pathToFileURL(libPath).href);

const normalizeForCompare = (s) => s.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "");
const toLf = (s) => s.replace(/\r\n?/g, "\n");
function mergeSkillContent(base, mine, shipped) {
  if (normalizeForCompare(mine) === normalizeForCompare(base)) return { clean: true, merged: shipped };
  const regions = diff3Merge(toLf(mine).split("\n"), toLf(base).split("\n"), toLf(shipped).split("\n"), { excludeFalseConflicts: true });
  const out = [];
  const conflicts = [];
  for (const r of regions) {
    if (r.ok) { out.push(...r.ok); continue; }
    if (!r.conflict) continue;
    const c = r.conflict;
    conflicts.push({ mine: c.a.join("\n"), base: c.o.join("\n"), shipped: c.b.join("\n") });
    out.push("<<<<<<< mine", ...c.a, "||||||| base", ...c.o, "=======", ...c.b, ">>>>>>> shipped");
  }
  const merged = out.join("\n");
  return conflicts.length ? { clean: false, merged, conflicts } : { clean: true, merged };
}

let seed = 0x5eed1234;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (n) => Math.floor(rnd() * n);
const alphabet = ["a", "b", "c", "d", "e", "f", ""];
const line = () => alphabet[pick(alphabet.length)];
const lines = (n) => Array.from({ length: n }, line);
function edit(src) {
  const out = src.slice();
  for (let k = pick(4); k > 0; k--) {
    const at = pick(out.length + 1);
    const kind = pick(3);
    if (kind === 0 && out.length) out.splice(Math.min(at, out.length - 1), 1 + pick(2));
    else if (kind === 1) out.splice(at, 0, ...lines(1 + pick(2)));
    else if (out.length) out.splice(Math.min(at, out.length - 1), 1, ...lines(1 + pick(2)));
  }
  return out;
}

const cases = [
  [[], [], []],
  [["x"], [], []],
  [[], ["x"], []],
  [[], [], ["x"]],
  [["a", "b", "c"], ["a", "b", "c"], ["a", "b", "c"]],
  [["a", "B", "c"], ["a", "b", "c"], ["a", "b", "C"]],
  [["a", "X", "c"], ["a", "b", "c"], ["a", "Y", "c"]],
  [["a", "X", "c"], ["a", "b", "c"], ["a", "X", "c"]],
  [["a", "b", "c", "d"], ["a", "b", "c", "d"], ["a", "d"]],
  [["a", "q", "b"], ["a", "b"], ["a", "r", "b"]],
  [["1", "2"], ["2", "3"], ["3", "4"]],
  [["__proto__", "constructor"], ["constructor"], ["__proto__"]],
];
for (let i = 0; i < 400; i++) {
  const o = lines(pick(9));
  cases.push([edit(o), o, edit(o)]);
}
const regions = cases.map(([a, o, b]) => ({ a, o, b, out: diff3Merge(a, o, b, { excludeFalseConflicts: true }) }));

const text = (ls, eol) => ls.join(eol);
const mergeCases = [];
const docs = [
  ["---\nname: x\n---\n\none\ntwo\nthree\n", "---\nname: x\n---\n\none\nTWO\nthree\n", "---\nname: x\n---\n\none\ntwo\nthree\nfour\n"],
  ["one\ntwo\nthree", "one\nMINE\nthree", "one\nSHIPPED\nthree"],
  ["one\ntwo\nthree", "one\nSAME\nthree", "one\nSAME\nthree"],
  ["", "mine", "shipped"],
  ["a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n", "a\r\nb\r\nC\r\n"],
  ["a\r\nb\r\nc\r\n", "a\nb \nc\n", "a\nb\nc\nd\n"],
  ["a\nb\nc\n", "a\rB\rc\r", "a\nb\nc\nd\n"],
  ["a\nb\nc", "a\nb\nc\n\n\n", "a\nb\nC"],
];
for (const [base, mine, shipped] of docs) mergeCases.push({ base, mine, shipped, result: mergeSkillContent(base, mine, shipped) });
for (let i = 0; i < 100; i++) {
  const o = lines(pick(8));
  const eol = pick(3) === 0 ? "\r\n" : "\n";
  const base = text(o, eol), mine = text(edit(o), pick(2) ? eol : "\n"), shipped = text(edit(o), eol);
  mergeCases.push({ base, mine, shipped, result: mergeSkillContent(base, mine, shipped) });
}

fs.writeFileSync(outPath, JSON.stringify({ source: "node-diff3 3.2.1 dist/diff3.mjs", regions, merges: mergeCases }));
console.log(`wrote ${regions.length} region cases and ${mergeCases.length} merge cases to ${outPath}`);

// Optional long real-document vectors: node gen-diff3-vectors.mjs <diff3.mjs> <out.json> <assets/skills dir> <out-long.json>
// Each case merges a bundled SKILL.md (base) with two independently edited copies (mine, shipped); the merged text is pinned by its sha256 so the
// file stays small, and the conflict hunks are kept in full. Appended after the short vectors, so the first file above is unchanged by it.
const [skillsDir, longOut] = process.argv.slice(4);
if (skillsDir && longOut) {
  const crypto = await import("node:crypto");
  const edits = (src, hot) => {
    const out = src.slice();
    for (let k = 2 + pick(5); k > 0; k--) {
      const i = Math.min(pick(2) ? hot[pick(hot.length)] : pick(out.length), out.length - 1);
      const kind = pick(4);
      if (kind === 0) out.splice(i, 1 + pick(3));
      else if (kind === 1) out.splice(i, 0, ...Array.from({ length: 1 + pick(3) }, () => `inserted ${pick(1e6)}`));
      else if (kind === 2) out[i] = `${out[i]} (edited ${pick(1e6)})`;
      else out.splice(i, 1, `replaced ${pick(1e6)}`, out[i].toUpperCase());
    }
    return out;
  };
  const plan = [["research", 3], ["ideate", 3], ["platform-audit", 2]];
  const bases = {};
  const longCases = [];
  for (const [name, seeds] of plan) {
    const text = fs.readFileSync(`${skillsDir}/${name}/SKILL.md`, "utf8").replace(/\r\n/g, "\n");
    bases[name] = text;
    const o = text.split("\n");
    for (let s = 0; s < seeds; s++) {
      const hot = Array.from({ length: 6 }, () => pick(o.length));
      const eol = s === 2 ? "\r\n" : "\n";
      const base = o.join(eol);
      const mine = edits(o, hot).join(eol), shipped = edits(o, hot).join("\n");
      const { merged, ...rest } = mergeSkillContent(base, mine, shipped);
      longCases.push({ base: name, eol, mine, shipped, result: { ...rest, mergedSha256: crypto.createHash("sha256").update(merged).digest("hex"), mergedLines: merged.split("\n").length } });
    }
  }
  fs.writeFileSync(longOut, JSON.stringify({ source: "node-diff3 3.2.1 dist/diff3.mjs", bases, cases: longCases }));
  console.log(`wrote ${longCases.length} long merge cases over ${Object.keys(bases).length} documents to ${longOut}`);
}
